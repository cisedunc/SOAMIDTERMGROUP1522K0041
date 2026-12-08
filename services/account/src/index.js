/**
 * account-service
 * Owns: customers (login, profile), balances, holds and the debit/credit ledger.
 * DB: account_db
 *
 * Public (through gateway):  POST /auth/login, GET /users/me (balance, held, availableBalance)
 * Internal (Docker network): GET  /internal/users/:id
 *                            POST /internal/accounts/:id/holds   { transactionId, amount, ttlSeconds }  reserve money
 *                            POST /internal/holds/:txId/capture                                      take it (OTP confirmed)
 *                            POST /internal/holds/:txId/release                                      give it back
 *                            GET  /internal/holds/:txId                                              status (saga recovery)
 *                            POST /internal/accounts/:id/debit
 *                            POST /internal/accounts/:id/refund
 *
 * Money model (reservation pattern):
 *   balance   = money on the account
 *   held      = money reserved by payments still waiting for their OTP
 *   available = balance - held   (what the customer can still spend)
 */
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const { createApp, start } = require('../../../shared/app');
const { createPool, withTransaction } = require('../../../shared/db');
const { currentUserId } = require('../../../shared/http');
const { log } = require('../../../shared/logger');
const { validate, unauthorized, notFoundError, conflict, unprocessable } = require('../../../shared/errors');

const SERVICE = 'account-service';
const PORT = Number(process.env.PORT || 3001);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '2h';
const HOLD_GRACE_SECONDS = 60; // safety net: release holds the payment service forgot, 60 s after they expire
const pool = createPool(process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/account_db');

const app = createApp(SERVICE);

const toProfile = (u) => ({
  id: u.id,
  username: u.username,
  fullName: u.full_name,
  phone: u.phone,
  email: u.email,
  balance: u.balance,
  held: u.held,
  availableBalance: u.balance - u.held,
});

// Inside a transaction, pass the transaction's client as `db`. Never grab a second pool
// connection while holding a row lock: under load that deadlocks the pool.
async function findUser(id, db = pool) {
  const { rows } = await db.query('SELECT * FROM users WHERE id = $1', [id]);
  if (!rows[0]) throw notFoundError('USER_NOT_FOUND', 'User not found');
  return rows[0];
}

// ---------- Public ----------

const loginSchema = z.object({
  username: z.string().trim().min(1, 'username is required').max(50),
  password: z.string().min(1, 'password is required').max(100),
});

app.post('/auth/login', async (req, res) => {
  const { username, password } = validate(loginSchema, req.body);
  const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    throw unauthorized('INVALID_CREDENTIALS', 'Username or password is incorrect');
  }
  const accessToken = jwt.sign({ sub: String(user.id), username: user.username }, JWT_SECRET, {
    expiresIn: JWT_EXPIRES_IN,
  });
  res.json({ accessToken, tokenType: 'Bearer', expiresIn: JWT_EXPIRES_IN, user: toProfile(user) });
});

app.get('/users/me', async (req, res) => {
  res.json(toProfile(await findUser(currentUserId(req))));
});

// ---------- Internal ----------

app.get('/internal/users/:id', async (req, res) => {
  res.json(toProfile(await findUser(Number(req.params.id))));
});


// ---------- Holds (reservation pattern) ----------

const holdSchema = z.object({
  transactionId: z.uuid('transactionId must be a UUID'),
  amount: z.number().int().positive('amount must be a positive integer (VND)'),
  ttlSeconds: z.number().int().min(10).max(3600),
});

const toHold = (h) => ({
  transactionId: h.transaction_id,
  userId: h.user_id,
  amount: h.amount,
  status: h.status,
  expiresAt: h.expires_at,
});

/**
 * HOLD = the core of concurrency scenario 1 (one account, many payments at once).
 * `UPDATE users SET held = held + amt WHERE id = ? AND balance - held >= amt` is one atomic
 * statement. Postgres row-locks the user row, so concurrent holds run one after another and each
 * re-checks the AVAILABLE balance: the account can never reserve more than it has (also enforced by
 * CHECK (held <= balance)). The loser gets 422 before an OTP is ever sent.
 * Idempotent: transaction_id is the primary key of holds, so a retry returns the same hold.
 */
app.post('/internal/accounts/:id/holds', async (req, res) => {
  const userId = Number(req.params.id);
  const { transactionId, amount, ttlSeconds } = validate(holdSchema, req.body);

  const result = await withTransaction(pool, async (db) => {
    const ins = await db.query(
      `INSERT INTO holds (transaction_id, user_id, amount, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4))
       ON CONFLICT (transaction_id) DO NOTHING
       RETURNING *`,
      [transactionId, userId, amount, ttlSeconds],
    );
    if (!ins.rows[0]) {
      const prev = (await db.query('SELECT * FROM holds WHERE transaction_id = $1', [transactionId])).rows[0];
      if (prev.status === 'RELEASED') throw conflict('HOLD_RELEASED', 'This reservation was already released');
      return { hold: prev, replayed: true };
    }
    const upd = await db.query(
      `UPDATE users SET held = held + $2, updated_at = now()
        WHERE id = $1 AND balance - held >= $2
        RETURNING balance, held`,
      [userId, amount],
    );
    if (upd.rowCount === 0) {
      const user = await findUser(userId, db); // 404 if missing (same connection!)
      throw unprocessable('INSUFFICIENT_BALANCE', 'Available balance is not enough for this payment', {
        balance: user.balance,
        held: user.held,
        availableBalance: user.balance - user.held,
        required: amount,
      }); // -> ROLLBACK, the hold row disappears too
    }
    return { hold: ins.rows[0], replayed: false, availableBalance: upd.rows[0].balance - upd.rows[0].held };
  });
  res.status(result.replayed ? 200 : 201).json({ ...toHold(result.hold), availableBalance: result.availableBalance });
});

/**
 * CAPTURE: HELD -> CAPTURED, then the money leaves the account (balance and held both drop) and the
 * DEBIT is written to the ledger, all in one database transaction.
 * Idempotent: capturing an already captured hold returns the original result.
 */
app.post('/internal/holds/:txId/capture', async (req, res) => {
  const transactionId = validate(z.uuid('transactionId must be a UUID'), req.params.txId);
  const result = await withTransaction(pool, async (db) => {
    const hold = (
      await db.query(
        `UPDATE holds SET status = 'CAPTURED', updated_at = now()
          WHERE transaction_id = $1 AND status = 'HELD' RETURNING *`,
        [transactionId],
      )
    ).rows[0];
    if (!hold) {
      const prev = (await db.query('SELECT * FROM holds WHERE transaction_id = $1', [transactionId])).rows[0];
      if (!prev) throw notFoundError('HOLD_NOT_FOUND', 'No reservation for this transaction');
      if (prev.status === 'RELEASED') throw conflict('HOLD_RELEASED', 'The reservation for this transaction was released');
      const debit = (
        await db.query(`SELECT balance_after FROM ledger_entries WHERE transaction_id = $1 AND type = 'DEBIT'`, [transactionId])
      ).rows[0];
      return { replayed: true, balanceAfter: debit?.balance_after };
    }
    const upd = await db.query(
      `UPDATE users SET balance = balance - $2, held = held - $2, updated_at = now() WHERE id = $1 RETURNING balance`,
      [hold.user_id, hold.amount],
    );
    const balanceAfter = upd.rows[0].balance;
    await db.query(
      `INSERT INTO ledger_entries (user_id, transaction_id, type, amount, balance_after) VALUES ($1, $2, 'DEBIT', $3, $4)`,
      [hold.user_id, transactionId, hold.amount, balanceAfter],
    );
    return { replayed: false, balanceAfter };
  });
  res.status(result.replayed ? 200 : 201).json({ transactionId, status: 'CAPTURED', ...result });
});

/** Status of the hold of one transaction. Used by the recovery sweeper to find out what really happened. */
app.get('/internal/holds/:txId', async (req, res) => {
  const txId = validate(z.uuid('transactionId must be a UUID'), req.params.txId);
  const { rows } = await pool.query('SELECT * FROM holds WHERE transaction_id = $1', [txId]);
  if (!rows[0]) throw notFoundError('HOLD_NOT_FOUND', 'No reservation for this transaction');
  res.json(toHold(rows[0]));
});

/** RELEASE: HELD -> RELEASED and the money is available again. No-op if not HELD (idempotent). */
async function releaseHold(transactionId) {
  return withTransaction(pool, async (db) => {
    const { rows } = await db.query(
      `UPDATE holds SET status = 'RELEASED', updated_at = now()
        WHERE transaction_id = $1 AND status = 'HELD' RETURNING *`,
      [transactionId],
    );
    if (!rows[0]) {
      const prev = (await db.query('SELECT status FROM holds WHERE transaction_id = $1', [transactionId])).rows[0];
      return { released: false, status: prev?.status ?? null };
    }
    await db.query('UPDATE users SET held = held - $2, updated_at = now() WHERE id = $1', [rows[0].user_id, rows[0].amount]);
    return { released: true, status: 'RELEASED' };
  });
}

app.post('/internal/holds/:txId/release', async (req, res) => {
  const txId = validate(z.uuid('transactionId must be a UUID'), req.params.txId);
  res.json({ transactionId: txId, ...(await releaseHold(txId)) });
});

// Safety net (every 30 s): a hold still HELD a minute after it expired was forgotten (the payment
// service crashed before releasing it). Give the money back so it cannot stay blocked forever.
setInterval(async () => {
  try {
    const { rows } = await pool.query(
      `SELECT transaction_id FROM holds WHERE status = 'HELD' AND expires_at < now() - make_interval(secs => $1) LIMIT 50`,
      [HOLD_GRACE_SECONDS],
    );
    for (const r of rows) await releaseHold(r.transaction_id);
    if (rows.length) log(SERVICE, 'info', 'expired holds released', { count: rows.length });
  } catch (err) {
    log(SERVICE, 'error', 'hold sweep failed', { error: err.message });
  }
}, 30_000).unref();

const moneySchema = z.object({
  transactionId: z.uuid('transactionId must be a UUID'),
  amount: z.number().int().positive('amount must be a positive integer (VND)'),
});

/**
 * Debit / credit with one shared, idempotent pattern.
 *
 * DEBIT is the core of concurrency scenario 1 (one account, many payments at once):
 * `UPDATE ... SET balance = balance - $amt WHERE id = $id AND balance - held >= $amt` is atomic
 * (money held for other payments is not spendable).
 * Postgres row-locks the user row, so concurrent debits run one after another and each
 * re-checks the balance. The account can never go below zero (also enforced by CHECK).
 *
 * Idempotency: the ledger has UNIQUE(transaction_id, type). If the same payment is
 * debited/credited twice (retry, double click), the second INSERT conflicts, we roll the
 * whole thing back (balance included) and replay the original result.
 */
async function applyLedger(userId, transactionId, type, amount) {
  const replay = async () => {
    const prev = await pool.query(
      'SELECT balance_after FROM ledger_entries WHERE transaction_id = $1 AND type = $2',
      [transactionId, type],
    );
    return prev.rows[0] && { replayed: true, balanceAfter: prev.rows[0].balance_after };
  };

  try {
    return await withTransaction(pool, async (db) => {
      const upd =
        type === 'DEBIT'
          ? await db.query(
              `UPDATE users SET balance = balance - $2, updated_at = now()
                WHERE id = $1 AND balance - held >= $2 RETURNING balance`,
              [userId, amount],
            )
          : await db.query(
              `UPDATE users SET balance = balance + $2, updated_at = now() WHERE id = $1 RETURNING balance`,
              [userId, amount],
            );

      if (upd.rowCount === 0) {
        const user = await findUser(userId, db); // 404 if missing (same connection!)
        throw unprocessable('INSUFFICIENT_BALANCE', 'Available balance is not enough for this payment', {
          balance: user.balance,
          required: amount,
        });
      }

      const balanceAfter = upd.rows[0].balance;
      const ins = await db.query(
        `INSERT INTO ledger_entries (user_id, transaction_id, type, amount, balance_after)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (transaction_id, type) DO NOTHING`,
        [userId, transactionId, type, amount, balanceAfter],
      );
      if (ins.rowCount === 0) throw Object.assign(new Error('duplicate'), { duplicate: true }); // -> ROLLBACK
      return { replayed: false, balanceAfter };
    });
  } catch (err) {
    // Duplicate request, or an insufficient-balance error for a transaction that was in
    // fact already debited earlier -> return the original result.
    if (err.duplicate || err.code === 'INSUFFICIENT_BALANCE') {
      const prev = await replay();
      if (prev) return prev;
    }
    throw err;
  }
}

const ledgerRoute = (type) => async (req, res) => {
  const userId = Number(req.params.id);
  const { transactionId, amount } = validate(moneySchema, req.body);
  const result = await applyLedger(userId, transactionId, type, amount);
  res.status(result.replayed ? 200 : 201).json({ userId, transactionId, type, amount, ...result });
};

app.post('/internal/accounts/:id/debit', ledgerRoute('DEBIT'));

/**
 * Refund = saga compensation. Only gives back what was actually debited for this
 * transaction (amount taken from the DEBIT ledger row), so calling it "just in case"
 * after an uncertain failure is always safe: no debit -> no-op; repeated -> applied once.
 */
app.post('/internal/accounts/:id/refund', async (req, res) => {
  const userId = Number(req.params.id);
  const { transactionId } = validate(z.object({ transactionId: z.uuid('transactionId must be a UUID') }), req.body);
  const debit = (
    await pool.query(
      `SELECT amount FROM ledger_entries WHERE transaction_id = $1 AND type = 'DEBIT' AND user_id = $2`,
      [transactionId, userId],
    )
  ).rows[0];
  if (!debit) return res.json({ userId, transactionId, refunded: false, reason: 'NO_DEBIT_FOR_TRANSACTION' });

  const result = await applyLedger(userId, transactionId, 'CREDIT', debit.amount);
  res
    .status(result.replayed ? 200 : 201)
    .json({ userId, transactionId, type: 'CREDIT', amount: debit.amount, refunded: true, ...result });
});

start(app, SERVICE, PORT);
