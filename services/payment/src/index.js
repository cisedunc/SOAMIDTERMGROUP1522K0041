/**
 * payment-service — saga orchestrator
 * Owns: payment transactions (= transaction history) and OTPs.
 * DB: payment_db (Postgres) + Redis (OTP with TTL)
 *
 * Public (through gateway):
 *   POST /payments                 create transaction (PENDING_OTP) + email OTP
 *   GET  /payments                 my transaction history (?limit=&offset=)
 *   GET  /payments/:id             one transaction (owner only)
 *   POST /payments/:id/otp/resend  new OTP for the same transaction (30 s cooldown)
 *   POST /payments/:id/confirm     verify OTP + run the payment saga
 *   POST /payments/:id/cancel      cancel a PENDING_OTP transaction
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
const TX_TTL = Number(process.env.TX_TTL_SECONDS || 900); // an unconfirmed transaction expires after 15 min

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
async function verifyAndConsumeOtp(tx, otp) {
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
      await clearOtp(tx.id);
      await transition(tx.id, 'PENDING_OTP', 'FAILED', {
        code: 'OTP_ATTEMPTS_EXCEEDED',
        message: 'Too many wrong OTP attempts',
      });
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

  // Same Idempotency-Key from the same payer -> return the transaction created the first time
  if (idemKey) {
    const { rows } = await pool.query(
      'SELECT * FROM payment_transactions WHERE payer_id = $1 AND idempotency_key = $2',
      [payerId, idemKey],
    );
    if (rows[0]) return res.status(200).json({ transaction: toTx(rows[0]), replayed: true });
  }

  // Payer info always comes from the account, never from the request body
  const payer = await account('GET', `/internal/users/${payerId}`, { requestId: req.id });
  const info = await tuition('GET', `/tuitions/${encodeURIComponent(mssv)}`, { requestId: req.id });

  if (!info.outstanding) throw conflict('NO_OUTSTANDING_TUITION', 'This student has no tuition left to pay');
  if (!info.payable) throw conflict('TUITION_BEING_PROCESSED', 'This tuition fee is being paid in another transaction');
  const fee = info.outstanding;
  if (payer.balance < fee.amount) {
    throw unprocessable('INSUFFICIENT_BALANCE', 'Available balance is not enough for this payment', {
      balance: payer.balance,
      required: fee.amount,
    });
  }

  let tx;
  try {
    const { rows } = await pool.query(
      `INSERT INTO payment_transactions
         (id, payer_id, payer_email, mssv, student_name, tuition_id, semester, amount, status, idempotency_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING_OTP', $9)
       RETURNING *`,
      [randomUUID(), payerId, payer.email, info.mssv, info.studentName, fee.tuitionId, fee.semester, fee.amount, idemKey],
    );
    tx = rows[0];
  } catch (err) {
    if (err.code === '23505' && idemKey) {
      // Two requests with the same Idempotency-Key raced; return the winner
      const { rows } = await pool.query(
        'SELECT * FROM payment_transactions WHERE payer_id = $1 AND idempotency_key = $2',
        [payerId, idemKey],
      );
      return res.status(200).json({ transaction: toTx(rows[0]), replayed: true });
    }
    throw err;
  }

  try {
    tx = await issueOtp(tx, req.id);
  } catch (err) {
    await transition(tx.id, 'PENDING_OTP', 'FAILED', { code: err.code || 'OTP_SEND_FAILED', message: err.message });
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
  const cancelled = await transition(tx.id, 'PENDING_OTP', 'CANCELLED', {
    code: 'CANCELLED_BY_USER',
    message: 'Cancelled by user',
  });
  if (!cancelled) requirePending(tx); // throws 409 with the current status
  await clearOtp(tx.id);
  res.json({ transaction: toTx(cancelled) });
});

const confirmSchema = z.object({ otp: z.string().trim().regex(/^\d{6}$/, 'OTP must be 6 digits') });

app.post('/payments/:id/confirm', async (req, res) => {
  const payerId = currentUserId(req);
  const { otp } = validate(confirmSchema, req.body);
  const tx = await getOwnTx(req.params.id, payerId);
  requirePending(tx);

  await verifyAndConsumeOtp(tx, otp);

  // PENDING_OTP -> PROCESSING exactly once (double-click / replay protection)
  const claimed = await transition(tx.id, 'PENDING_OTP', 'PROCESSING');
  if (!claimed) throw conflict('TRANSACTION_ALREADY_PROCESSED', 'Transaction is already being processed');

  const { transaction, balanceAfter } = await runPaymentSaga(claimed, req.id);
  res.json({ transaction: toTx(transaction), balanceAfter });
});

// =====================================================================================
// Payment saga (orchestration). Every step re-checks the data at confirm time.
//   1. tuition: lock fee (UNPAID -> LOCKED)   -> scenario 2: only one payer can hold it
//   2. account: debit balance (balance >= amt) -> scenario 1: never overspend
//   3. tuition: mark fee PAID
//   4. payment: SUCCESS  + confirmation email
// Compensation on failure: refund (if debited) and release the lock, then FAILED.
// =====================================================================================

async function compensate(step, fn, tx, requestId) {
  try {
    await fn();
  } catch (err) {
    // Needs manual reconciliation; the tuition lock also expires on its own.
    log(SERVICE, 'error', 'COMPENSATION_FAILED', { requestId, transactionId: tx.id, step, error: err.message });
  }
}

/** Retry an idempotent call when the outcome is unknown (5xx / timeout). 4xx is a definite answer: no retry. */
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

async function runPaymentSaga(tx, requestId) {
  const body = { transactionId: tx.id };
  const release = () =>
    compensate('release-tuition', () => tuition('POST', `/internal/tuitions/${tx.tuition_id}/release`, { body, requestId }), tx, requestId);
  const refund = () =>
    compensate('refund', () => account('POST', `/internal/accounts/${tx.payer_id}/refund`, { body, requestId }), tx, requestId);

  const fail = async (err) => {
    await transition(tx.id, 'PROCESSING', 'FAILED', { code: err.code || 'PAYMENT_FAILED', message: err.message });
    log(SERVICE, 'info', 'payment failed', { requestId, transactionId: tx.id, code: err.code });
    throw err;
  };

  // 1. lock the tuition fee
  try {
    await tuition('POST', `/internal/tuitions/${tx.tuition_id}/lock`, { body: { ...body, ttlSeconds: 60 }, requestId });
  } catch (err) {
    if (err.status >= 500) await release(); // the lock may have been applied before the error
    return fail(err);
  }

  // 2. debit the payer
  let debit;
  try {
    debit = await account('POST', `/internal/accounts/${tx.payer_id}/debit`, {
      body: { ...body, amount: tx.amount },
      requestId,
    });
  } catch (err) {
    if (err.status >= 500) await refund(); // unknown outcome: refund is a no-op if nothing was debited
    await release();
    return fail(err);
  }

  // 3. mark the tuition fee as paid. The call is idempotent, so an unknown outcome (5xx / timeout)
  //    is retried before we give up: refunding a fee that was in fact marked PAID would be worse.
  try {
    await withRetry(() => tuition('POST', `/internal/tuitions/${tx.tuition_id}/pay`, { body, requestId }));
  } catch (err) {
    await refund();
    await release();
    return fail(err);
  }

  // 4. done
  const done = await transition(tx.id, 'PROCESSING', 'SUCCESS');
  log(SERVICE, 'info', 'payment succeeded', { requestId, transactionId: tx.id, amount: tx.amount });

  // Confirmation email: best effort, a mail problem must not undo a completed payment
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
        `Remaining available balance: ${vnd(debit.balanceAfter)}`,
        `Time: ${vnTime(new Date())} (Vietnam time)`,
      ].join('\n'),
    },
  }).catch((err) =>
    log(SERVICE, 'error', 'confirmation email failed', { requestId, transactionId: tx.id, error: err.message }),
  );

  return { transaction: done, balanceAfter: debit.balanceAfter };
}

// Expire transactions that were never confirmed (runs every 30 s)
setInterval(async () => {
  try {
    const { rows } = await pool.query(
      `UPDATE payment_transactions
          SET status = 'EXPIRED', failure_code = 'TRANSACTION_EXPIRED',
              failure_message = 'Not confirmed in time', completed_at = now(), updated_at = now()
        WHERE status = 'PENDING_OTP' AND created_at < now() - make_interval(secs => $1)
        RETURNING id`,
      [TX_TTL],
    );
    for (const r of rows) await clearOtp(r.id);
    if (rows.length) log(SERVICE, 'info', 'expired transactions', { count: rows.length });
  } catch (err) {
    log(SERVICE, 'error', 'expiry sweep failed', { error: err.message });
  }
}, 30_000).unref();

start(app, SERVICE, PORT);
