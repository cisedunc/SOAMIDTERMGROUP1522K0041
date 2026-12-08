/**
 * account-service
 * Owns: customers (login, profile) and balances (debit/credit ledger).
 * DB: account_db
 *
 * Public (through gateway):  POST /auth/login, GET /users/me
 * Internal (Docker network): GET  /internal/users/:id
 *                            POST /internal/accounts/:id/debit
 *                            POST /internal/accounts/:id/refund
 */
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { z } = require('zod');
const { createApp, start } = require('../../../shared/app');
const { createPool, withTransaction } = require('../../../shared/db');
const { currentUserId } = require('../../../shared/http');
const { validate, unauthorized, notFoundError, unprocessable } = require('../../../shared/errors');

const SERVICE = 'account-service';
const PORT = Number(process.env.PORT || 3001);
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '2h';
const pool = createPool(process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/account_db');

const app = createApp(SERVICE);

const toProfile = (u) => ({
  id: u.id,
  username: u.username,
  fullName: u.full_name,
  phone: u.phone,
  email: u.email,
  balance: u.balance,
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

const moneySchema = z.object({
  transactionId: z.uuid('transactionId must be a UUID'),
  amount: z.number().int().positive('amount must be a positive integer (VND)'),
});

/**
 * Debit / credit with one shared, idempotent pattern.
 *
 * DEBIT is the core of concurrency scenario 1 (one account, many payments at once):
 * `UPDATE ... SET balance = balance - $amt WHERE id = $id AND balance >= $amt` is atomic.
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
                WHERE id = $1 AND balance >= $2 RETURNING balance`,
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
