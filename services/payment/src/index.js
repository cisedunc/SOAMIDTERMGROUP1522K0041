/**
 * payment-service — saga orchestrator
 * Owns: payment transactions (= transaction history) and OTPs.
 * DB: payment_db (Postgres) + Redis (OTP with TTL)
 *
 * Public (through gateway):
 *   POST /payments                 start a payment: lock the tuition, hold the money, email an OTP
 *   GET  /payments                 my transaction history (?limit=&offset=)
 *   GET  /payments/:id             one transaction (owner only)
 *   POST /payments/:id/otp/resend  new OTP for the same transaction (30 s cooldown)
 *   POST /payments/:id/confirm     verify the OTP, then capture the money and mark the tuition PAID
 *   POST /payments/:id/cancel      cancel a transaction that is waiting for its OTP
 *
 * Reservation pattern: the tuition fee and the money are reserved as soon as the payment STARTS,
 * not when it is confirmed. A second payer for the same fee, or a payment the available balance
 * cannot cover, is refused immediately, before any OTP is sent.
 *
 *   start   : PENDING_OTP + tuition LOCKED (by this payment) + amount HELD + OTP emailed
 *   confirm : OTP ok -> PROCESSING -> capture hold -> tuition PAID -> SUCCESS -> confirmation email
 *   cancel / 5 wrong OTPs / not confirmed within RESERVATION_SECONDS:
 *             CANCELLED / FAILED / EXPIRED + hold released + tuition released + OTP invalidated
 *
 * Unknown outcomes (timeout / 5xx after retries): a payment never leaves PROCESSING until the money
 * state is known. Confirm answers 202 (still processing) and the recovery sweeper asks
 * account-service what really happened, then finishes or undoes the saga.
 */
const { randomUUID, randomInt } = require('crypto');
const Redis = require('ioredis');
const { z } = require('zod');
const { createApp, start } = require('../../../shared/app');
const { createPool } = require('../../../shared/db');
const { createClient, currentUserId } = require('../../../shared/http');
const { log } = require('../../../shared/logger');
const {
  AppError,
  validate,
  badRequest,
  notFoundError,
  conflict,
  gone,
  unprocessable,
} = require('../../../shared/errors');

const SERVICE = 'payment-service';
const PORT = Number(process.env.PORT || 3003);
const OTP_TTL = Math.min(Number(process.env.OTP_TTL_SECONDS || 300), 300); // brief: at most 5 minutes
const OTP_MAX_ATTEMPTS = Number(process.env.OTP_MAX_ATTEMPTS || 5);
const OTP_RESEND_COOLDOWN = Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 30);
// How long a started payment keeps the tuition locked and the money held while waiting for the OTP
const RESERVATION_SECONDS = Number(process.env.RESERVATION_SECONDS || process.env.TX_TTL_SECONDS || 600);
const LOCK_TTL = Math.min(RESERVATION_SECONDS + 60, 900); // a little longer than the payment itself
// A saga takes a few seconds even with every retry, so a payment still PROCESSING after this long was
// interrupted (crash, restart, unreachable service) and is recovered by the sweeper.
const RECOVERY_AFTER_SECONDS = Number(process.env.RECOVERY_AFTER_SECONDS || 60);
const SWEEP_INTERVAL_MS = Number(process.env.SWEEP_INTERVAL_MS || 30_000);

const pool = createPool(process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/payment_db');
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', { maxRetriesPerRequest: 2 });
redis.on('error', (err) => log(SERVICE, 'error', 'redis error', { error: err.message }));

const account = createClient(process.env.ACCOUNT_URL || 'http://localhost:3001', 'account-service');
const tuition = createClient(process.env.TUITION_URL || 'http://localhost:3002', 'tuition-service');
const notification = createClient(process.env.NOTIFICATION_URL || 'http://localhost:3004', 'notification-service');

const app = createApp(SERVICE);

const vnd = (n) => `${new Intl.NumberFormat('en-US').format(n)} VND`;
const vnTime = (d) => d.toLocaleString('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'medium', timeStyle: 'short' });
const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

const toTx = (t) => ({
  id: t.id,
  mssv: t.mssv,
  studentName: t.student_name,
  tuitionId: t.tuition_id,
  semester: t.semester,
  amount: t.amount,
  status: t.status,
  otpExpiresAt: t.otp_expires_at,
  reservedUntil: new Date(new Date(t.created_at).getTime() + RESERVATION_SECONDS * 1000),
  failureCode: t.failure_code,
  failureMessage: t.failure_message,
  createdAt: t.created_at,
  completedAt: t.completed_at,
});

async function getOwnTx(id, payerId) {
  if (!isUuid(id)) throw notFoundError('TRANSACTION_NOT_FOUND', 'Transaction not found');
  const { rows } = await pool.query('SELECT * FROM payment_transactions WHERE id = $1 AND payer_id = $2', [id, payerId]);
  if (!rows[0]) throw notFoundError('TRANSACTION_NOT_FOUND', 'Transaction not found');
  return rows[0];
}

function requirePending(tx) {
  if (tx.status !== 'PENDING_OTP') {
    throw conflict('TRANSACTION_ALREADY_PROCESSED', `Transaction is already ${tx.status}`, { status: tx.status });
  }
}

/** Conditional status change: only applies if the transaction is still in `from`. */
async function transition(id, from, to, extra = {}) {
  const { rows } = await pool.query(
    `UPDATE payment_transactions
        SET status = $3::varchar, failure_code = $4, failure_message = $5, updated_at = now(),
            completed_at = CASE WHEN $3::varchar IN ('SUCCESS','FAILED','EXPIRED','CANCELLED') THEN now() ELSE completed_at END
      WHERE id = $1 AND status = $2
      RETURNING *`,
    [id, from, to, extra.code ?? null, extra.message ?? null],
  );
  return rows[0] || null;
}

// =====================================================================================
// OTP (Redis)
//   otp:tx:{txId}    HASH { code, attempts }   TTL = OTP_TTL   -> the OTP of one transaction
//   otp:code:{code}  txId                       TTL = OTP_TTL   -> guarantees no two ACTIVE
//                                                                  OTPs share the same code
//   otp:used:{txId}                             TTL = OTP_TTL   -> OTP was consumed (single use)
//   otp:cooldown:{txId}                         TTL = cooldown  -> resend rate limit
// =====================================================================================

async function clearOtp(txId) {
  const code = await redis.hget(`otp:tx:${txId}`, 'code');
  if (code && (await redis.get(`otp:code:${code}`)) === txId) await redis.del(`otp:code:${code}`);
  await redis.del(`otp:tx:${txId}`);
}

async function issueOtp(tx, requestId) {
  await clearOtp(tx.id); // a resend invalidates the previous code

  let code = null;
  for (let i = 0; i < 20 && !code; i++) {
    const candidate = String(randomInt(0, 1_000_000)).padStart(6, '0');
    // SET NX: fails if another transaction currently holds this exact code
    if (await redis.set(`otp:code:${candidate}`, tx.id, 'EX', OTP_TTL, 'NX')) code = candidate;
  }
  if (!code) throw new AppError(503, 'OTP_UNAVAILABLE', 'Could not generate an OTP, please retry');

  await redis.multi().hset(`otp:tx:${tx.id}`, { code, attempts: 0 }).expire(`otp:tx:${tx.id}`, OTP_TTL).exec();
  const expiresAt = new Date(Date.now() + OTP_TTL * 1000);
  const { rows } = await pool.query(
    'UPDATE payment_transactions SET otp_expires_at = $2, updated_at = now() WHERE id = $1 RETURNING *',
    [tx.id, expiresAt],
  );

  await notification('POST', '/internal/notifications/email', {
    requestId,
    body: {
      to: tx.payer_email,
      subject: 'iBanking - Your OTP for a tuition payment',
      text: [
        `OTP code: ${code}`,
        '',
        `Transaction ID: ${tx.id}`,
        `Tuition payment for ${tx.semester}, student ${tx.student_name} (student ID ${tx.mssv})`,
        `Amount: ${vnd(tx.amount)}`,
        `The code is valid until ${vnTime(expiresAt)} (Vietnam time) and works only once.`,
        'Never share this code with anyone.',
      ].join('\n'),
    },
  });
  return rows[0];
}

/**
 * Checks the OTP and consumes it (single use). Throws:
 *   410 OTP_EXPIRED, 400 OTP_INVALID, 422 OTP_ATTEMPTS_EXCEEDED (transaction FAILED),
 *   409 if another request consumed it at the same moment.
 */
async function verifyAndConsumeOtp(tx, otp, requestId) {
  const key = `otp:tx:${tx.id}`;
  const stored = await redis.hgetall(key);
  if (!stored.code) {
    // Missing because a parallel request just used it, or because the TTL ran out
    if (await redis.exists(`otp:used:${tx.id}`)) {
      throw conflict('TRANSACTION_ALREADY_PROCESSED', 'This OTP has already been used');
    }
    const now = (await pool.query('SELECT status FROM payment_transactions WHERE id = $1', [tx.id])).rows[0];
    if (now?.status !== 'PENDING_OTP') requirePending(now);
    throw gone('OTP_EXPIRED', 'OTP has expired, please request a new one');
  }

  if (stored.code !== otp) {
    const attempts = await redis.hincrby(key, 'attempts', 1);
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await endPending(tx, 'FAILED', 'OTP_ATTEMPTS_EXCEEDED', 'Too many wrong OTP attempts', requestId);
      throw unprocessable('OTP_ATTEMPTS_EXCEEDED', 'Too many wrong OTP attempts, the transaction was cancelled');
    }
    throw badRequest('OTP_INVALID', 'OTP is incorrect', { attemptsLeft: OTP_MAX_ATTEMPTS - attempts });
  }

  // Single use: DEL is atomic, only one concurrent request can get 1 back.
  // otp:used marks it in the same step, so parallel requests get 409 (not "expired").
  const [[, deleted]] = await redis.multi().del(key).set(`otp:used:${tx.id}`, '1', 'EX', OTP_TTL).exec();
  if (deleted !== 1) {
    throw conflict('TRANSACTION_ALREADY_PROCESSED', 'This OTP has already been used');
  }
  if ((await redis.get(`otp:code:${otp}`)) === tx.id) await redis.del(`otp:code:${otp}`);
}

// =====================================================================================
// Reservations and compensation
// =====================================================================================

/** Run a compensating step. A failure is logged for manual reconciliation; locks and holds also time out on their own. */
async function compensate(step, fn, txId, requestId) {
  try {
    await fn();
  } catch (err) {
    log(SERVICE, 'error', 'COMPENSATION_FAILED', { requestId, transactionId: txId, step, error: err.message });
  }
}

/** Retry an idempotent call when the outcome is unknown (5xx / timeout). A 4xx is a definite answer: no retry. */
async function withRetry(fn, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err.status < 500 || i >= attempts) throw err;
      await new Promise((r) => setTimeout(r, 200 * i));
    }
  }
}

// Every compensation call is idempotent and a no-op when there is nothing to undo.
const releaseTuition = (tx, requestId) =>
  compensate('release-tuition', () => tuition('POST', `/internal/tuitions/${tx.tuition_id}/release`, { body: { transactionId: tx.id }, requestId }), tx.id, requestId);
const releaseHold = (tx, requestId) =>
  compensate('release-hold', () => account('POST', `/internal/holds/${tx.id}/release`, { requestId }), tx.id, requestId);

/** Refund that must succeed (throws), used when the money has definitely moved. Idempotent. */
const refundStrict = (tx, requestId) =>
  account('POST', `/internal/accounts/${tx.payer_id}/refund`, { body: { transactionId: tx.id }, requestId });

/** End a payment that is still waiting for its OTP, and give back everything it reserved. */
async function endPending(tx, status, code, message, requestId) {
  const ended = await transition(tx.id, 'PENDING_OTP', status, { code, message });
  if (!ended) return null; // someone else (confirm, cancel, the sweeper) got there first
  await releaseHold(tx, requestId);
  await releaseTuition(tx, requestId);
  await clearOtp(tx.id);
  log(SERVICE, 'info', 'payment ended', { requestId, transactionId: tx.id, status, code });
  return ended;
}

// =====================================================================================
// Routes
// =====================================================================================

const createSchema = z.object({
  mssv: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[0-9A-Z]{8,10}$/, 'MSSV format is invalid'),
  acceptTerms: z.literal(true, { error: 'You must accept the terms and conditions' }),
});

app.post('/payments', async (req, res) => {
  const payerId = currentUserId(req);
  const { mssv } = validate(createSchema, req.body);
  const idemKey = req.get('idempotency-key')?.slice(0, 100) || null;
  const findByKey = async () =>
    (await pool.query('SELECT * FROM payment_transactions WHERE payer_id = $1 AND idempotency_key = $2', [payerId, idemKey])).rows[0];

  // Same Idempotency-Key from the same payer -> return the transaction created the first time
  if (idemKey) {
    const prev = await findByKey();
    if (prev) return res.status(200).json({ transaction: toTx(prev), replayed: true });
  }

  // Payer info always comes from the account, never from the request body
  const payer = await account('GET', `/internal/users/${payerId}`, { requestId: req.id });
  const info = await tuition('GET', `/tuitions/${encodeURIComponent(mssv)}`, { requestId: req.id });

  // Early, friendly checks. The real guarantees are the lock and the hold below.
  if (!info.outstanding) throw conflict('NO_OUTSTANDING_TUITION', 'This student has no tuition left to pay');
  if (!info.payable) throw conflict('TUITION_BEING_PROCESSED', 'This tuition fee is being paid in another transaction');
  const fee = info.outstanding;
  if (payer.availableBalance < fee.amount) {
    throw unprocessable('INSUFFICIENT_BALANCE', 'Available balance is not enough for this payment', {
      availableBalance: payer.availableBalance,
      required: fee.amount,
    });
  }

  let tx;
  try {
    tx = (
      await pool.query(
        `INSERT INTO payment_transactions
           (id, payer_id, payer_email, mssv, student_name, tuition_id, semester, amount, status, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING_OTP', $9)
         RETURNING *`,
        [randomUUID(), payerId, payer.email, info.mssv, info.studentName, fee.tuitionId, fee.semester, fee.amount, idemKey],
      )
    ).rows[0];
  } catch (err) {
    // Two requests with the same Idempotency-Key raced; return the winner
    if (err.code === '23505' && idemKey) return res.status(200).json({ transaction: toTx(await findByKey()), replayed: true });
    throw err;
  }

  // 1. Reserve the tuition fee. Scenario 2: of several payers starting at once, only one gets the lock.
  try {
    await tuition('POST', `/internal/tuitions/${tx.tuition_id}/lock`, {
      body: { transactionId: tx.id, ttlSeconds: LOCK_TTL },
      requestId: req.id,
    });
  } catch (err) {
    if (err.status >= 500) await releaseTuition(tx, req.id); // the lock may have been applied before the error
    await transition(tx.id, 'PENDING_OTP', 'FAILED', { code: err.code, message: err.message });
    throw err;
  }

  // 2. Hold the money. Scenario 1: payments that the available balance cannot cover are refused here.
  try {
    await account('POST', `/internal/accounts/${payerId}/holds`, {
      body: { transactionId: tx.id, amount: Number(tx.amount), ttlSeconds: LOCK_TTL },
      requestId: req.id,
    });
  } catch (err) {
    if (err.status >= 500) await releaseHold(tx, req.id);
    await releaseTuition(tx, req.id);
    await transition(tx.id, 'PENDING_OTP', 'FAILED', { code: err.code, message: err.message });
    throw err;
  }

  // 3. Email the OTP
  try {
    tx = await issueOtp(tx, req.id);
  } catch (err) {
    await endPending(tx, 'FAILED', err.code || 'OTP_SEND_FAILED', err.message, req.id);
    throw err;
  }

  res.status(201).json({
    transaction: toTx(tx),
    payer: { fullName: payer.fullName, phone: payer.phone, email: payer.email },
    otpSentTo: payer.email,
  });
});

app.get('/payments', async (req, res) => {
  const payerId = currentUserId(req);
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const { rows } = await pool.query(
    `SELECT * FROM payment_transactions WHERE payer_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [payerId, limit, offset],
  );
  const total = (await pool.query('SELECT count(*)::int AS n FROM payment_transactions WHERE payer_id = $1', [payerId]))
    .rows[0].n;
  res.json({ items: rows.map(toTx), total, limit, offset });
});

app.get('/payments/:id', async (req, res) => {
  res.json(toTx(await getOwnTx(req.params.id, currentUserId(req))));
});

app.post('/payments/:id/otp/resend', async (req, res) => {
  const tx = await getOwnTx(req.params.id, currentUserId(req));
  requirePending(tx);
  const ok = await redis.set(`otp:cooldown:${tx.id}`, '1', 'EX', OTP_RESEND_COOLDOWN, 'NX');
  if (!ok) {
    const ttl = await redis.ttl(`otp:cooldown:${tx.id}`);
    res.set('Retry-After', String(Math.max(ttl, 1)));
    throw new AppError(429, 'OTP_RESEND_TOO_SOON', `Please wait ${Math.max(ttl, 1)} s before requesting a new OTP`);
  }
  const updated = await issueOtp(tx, req.id);
  res.json({ transaction: toTx(updated), otpSentTo: tx.payer_email });
});

app.post('/payments/:id/cancel', async (req, res) => {
  const tx = await getOwnTx(req.params.id, currentUserId(req));
  const cancelled = await endPending(tx, 'CANCELLED', 'CANCELLED_BY_USER', 'Cancelled by user', req.id);
  if (!cancelled) requirePending(await getOwnTx(tx.id, tx.payer_id)); // throws 409 with the current status
  res.json({ transaction: toTx(cancelled) });
});

const confirmSchema = z.object({ otp: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits') });

app.post('/payments/:id/confirm', async (req, res) => {
  const payerId = currentUserId(req);
  const { otp } = validate(confirmSchema, req.body);
  const tx = await getOwnTx(req.params.id, payerId);
  requirePending(tx);

  await verifyAndConsumeOtp(tx, otp, req.id);

  // PENDING_OTP -> PROCESSING exactly once (double-click / replay protection)
  const claimed = await transition(tx.id, 'PENDING_OTP', 'PROCESSING');
  if (!claimed) throw conflict('TRANSACTION_ALREADY_PROCESSED', 'Transaction is already being processed');

  const result = await runPaymentSaga(claimed, req.id);
  if (result.pending) {
    return res.status(202).json({
      transaction: toTx(result.transaction),
      pending: true,
      message: 'The payment is being completed. Its final status will appear in your history shortly.',
    });
  }
  res.json({ transaction: toTx(result.transaction), balanceAfter: result.balanceAfter });
});

// =====================================================================================
// Confirmation saga (orchestration). The reservations made at start become the real thing:
//   1. tuition: re-check that this payment still holds the lock (and extend it)
//   2. account: capture the hold         (the money leaves the account)
//   3. tuition: LOCKED -> PAID
//   4. payment: SUCCESS + confirmation email (best effort)
// Compensation: refund (if captured), release the hold and the tuition lock, then FAILED.
// Unknown outcome (5xx / timeout after retries): stay PROCESSING and answer 202; the recovery
// sweeper (recoverPayment) finishes or undoes it once the services answer again.
// =====================================================================================

/** Hold status from account-service: the hold, null if there is none, undefined if account-service did not answer. */
async function holdStatus(txId, requestId) {
  try {
    return await account('GET', `/internal/holds/${txId}`, { requestId });
  } catch (err) {
    return err.status === 404 ? null : undefined;
  }
}

/** Leave the payment in PROCESSING (outcome unknown); the recovery sweeper will settle it. */
async function pending(tx, step, err, requestId) {
  log(SERVICE, 'error', 'payment outcome unknown, left for recovery', { requestId, transactionId: tx.id, step, error: err.message });
  const { rows } = await pool.query('SELECT * FROM payment_transactions WHERE id = $1', [tx.id]);
  return { transaction: rows[0], pending: true };
}

function sendConfirmation(tx, balanceAfter, requestId) {
  notification('POST', '/internal/notifications/email', {
    requestId,
    body: {
      to: tx.payer_email,
      subject: 'iBanking - Tuition payment successful',
      text: [
        'Your tuition payment was successful.',
        '',
        `Transaction ID: ${tx.id}`,
        `Student: ${tx.student_name} (student ID ${tx.mssv}) - ${tx.semester}`,
        `Amount: ${vnd(tx.amount)}`,
        ...(balanceAfter !== undefined ? [`Balance after payment: ${vnd(balanceAfter)}`] : []),
        `Time: ${vnTime(new Date())} (Vietnam time)`,
      ].join('\n'),
    },
  }).catch((err) => log(SERVICE, 'error', 'confirmation email failed', { requestId, transactionId: tx.id, error: err.message }));
}

async function runPaymentSaga(tx, requestId) {
  const fail = async (err) => {
    await transition(tx.id, 'PROCESSING', 'FAILED', { code: err.code || 'PAYMENT_FAILED', message: err.message });
    log(SERVICE, 'info', 'payment failed', { requestId, transactionId: tx.id, code: err.code });
    throw err;
  };

  // 1. Still ours? (the lock lasts longer than the reservation, so this only fails if something went badly wrong)
  try {
    await tuition('POST', `/internal/tuitions/${tx.tuition_id}/lock`, { body: { transactionId: tx.id, ttlSeconds: 120 }, requestId });
  } catch (err) {
    await releaseHold(tx, requestId);
    return fail(err);
  }

  // 2. Capture the held money (idempotent, so an unknown outcome is retried)
  let captured;
  try {
    captured = await withRetry(() => account('POST', `/internal/holds/${tx.id}/capture`, { requestId }));
  } catch (err) {
    if (err.status >= 500) {
      // Unknown outcome: ask account-service what really happened before deciding
      const hold = await holdStatus(tx.id, requestId);
      if (hold === undefined) return pending(tx, 'capture', err, requestId); // still unknown -> recovery sweeper
      if (hold?.status === 'CAPTURED') captured = { balanceAfter: undefined }; // it went through after all: carry on
    }
    if (!captured) {
      await releaseHold(tx, requestId);
      await releaseTuition(tx, requestId);
      return fail(err);
    }
  }

  // 3. Mark the tuition PAID (idempotent, retried). The money has already moved, so:
  //    - unknown outcome -> stay PROCESSING, the recovery sweeper retries `pay`
  //      (refunding a fee that was in fact marked PAID would give the tuition away)
  //    - definite refusal (the lock was lost) -> refund, which MUST succeed before FAILED
  try {
    await withRetry(() => tuition('POST', `/internal/tuitions/${tx.tuition_id}/pay`, { body: { transactionId: tx.id }, requestId }));
  } catch (err) {
    if (err.status >= 500) return pending(tx, 'pay', err, requestId);
    try {
      await refundStrict(tx, requestId);
    } catch (refundErr) {
      return pending(tx, 'refund', refundErr, requestId);
    }
    await releaseTuition(tx, requestId);
    return fail(err);
  }

  // 4. Done. After the money has moved nothing may undo the payment: the email is best effort.
  const done = await transition(tx.id, 'PROCESSING', 'SUCCESS');
  log(SERVICE, 'info', 'payment succeeded', { requestId, transactionId: tx.id, amount: tx.amount });
  sendConfirmation(tx, captured.balanceAfter, requestId);
  return { transaction: done, balanceAfter: captured.balanceAfter };
}

/**
 * Saga recovery: settle a payment left in PROCESSING (crash, restart or an unreachable service in the
 * middle of the saga). The hold in account-service says how far it got:
 *   CAPTURED       -> the money was taken: mark the fee PAID -> SUCCESS
 *                     (fee lost to another payer -> refund -> FAILED RECOVERY_REFUNDED)
 *   HELD           -> no money moved: release the hold and the fee -> FAILED PAYMENT_INTERRUPTED
 *   RELEASED, none -> release the fee -> FAILED PAYMENT_INTERRUPTED
 * Anything that does not answer -> try again on the next sweep. Every call is idempotent.
 */
async function recoverPayment(tx) {
  const requestId = 'recovery';
  const hold = await holdStatus(tx.id, requestId);
  if (hold === undefined) return; // account-service unreachable: next sweep

  if (hold?.status === 'CAPTURED') {
    try {
      await tuition('POST', `/internal/tuitions/${tx.tuition_id}/pay`, { body: { transactionId: tx.id }, requestId });
    } catch (err) {
      if (err.status >= 500) return; // tuition-service unreachable: next sweep
      await refundStrict(tx, requestId); // throws -> next sweep
      await releaseTuition(tx, requestId);
      await transition(tx.id, 'PROCESSING', 'FAILED', {
        code: 'RECOVERY_REFUNDED',
        message: 'The payment was interrupted and the tuition could not be marked paid; the amount was refunded',
      });
      log(SERVICE, 'info', 'recovered payment: refunded', { transactionId: tx.id });
      return;
    }
    const done = await transition(tx.id, 'PROCESSING', 'SUCCESS');
    if (done) sendConfirmation(done, undefined, requestId);
    log(SERVICE, 'info', 'recovered payment: completed', { transactionId: tx.id });
    return;
  }

  if (hold?.status === 'HELD') await releaseHold(tx, requestId);
  await releaseTuition(tx, requestId);
  await transition(tx.id, 'PROCESSING', 'FAILED', {
    code: 'PAYMENT_INTERRUPTED',
    message: 'The payment was interrupted before any money moved',
  });
  log(SERVICE, 'info', 'recovered payment: rolled back', { transactionId: tx.id });
}

// Sweeper (every 30 s):
//  - expire payments not confirmed within RESERVATION_SECONDS and give back what they reserved
//  - recover payments stuck in PROCESSING for more than RECOVERY_AFTER_SECONDS
setInterval(async () => {
  try {
    const { rows } = await pool.query(
      `SELECT * FROM payment_transactions
        WHERE status = 'PENDING_OTP' AND created_at < now() - make_interval(secs => $1)`,
      [RESERVATION_SECONDS],
    );
    for (const tx of rows) await endPending(tx, 'EXPIRED', 'TRANSACTION_EXPIRED', 'Not confirmed in time', 'sweeper');
    if (rows.length) log(SERVICE, 'info', 'expired transactions', { count: rows.length });

    const stuck = await pool.query(
      `SELECT * FROM payment_transactions
        WHERE status = 'PROCESSING' AND updated_at < now() - make_interval(secs => $1) LIMIT 20`,
      [RECOVERY_AFTER_SECONDS],
    );
    for (const tx of stuck.rows) {
      await recoverPayment(tx).catch((err) => log(SERVICE, 'error', 'recovery attempt failed', { transactionId: tx.id, error: err.message }));
    }
  } catch (err) {
    log(SERVICE, 'error', 'sweep failed', { error: err.message });
  }
}, SWEEP_INTERVAL_MS).unref();

start(app, SERVICE, PORT);
