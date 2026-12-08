/**
 * tuition-service
 * Owns: students and tuition fees (simulates TDTU's tuition system).
 * DB: tuition_db
 *
 * Public (through gateway):  GET /tuitions/:mssv
 * Internal (Docker network): GET  /internal/tuitions/:id
 *                            POST /internal/tuitions/:id/lock     { transactionId, ttlSeconds? }
 *                            POST /internal/tuitions/:id/pay      { transactionId }
 *                            POST /internal/tuitions/:id/release  { transactionId }
 */
const { z } = require('zod');
const { createApp, start } = require('../../../shared/app');
const { createPool } = require('../../../shared/db');
const { validate, badRequest, notFoundError, conflict } = require('../../../shared/errors');

const SERVICE = 'tuition-service';
const PORT = Number(process.env.PORT || 3002);
const pool = createPool(process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/tuition_db');

const app = createApp(SERVICE);

// A LOCKED fee whose lock has expired (crashed/abandoned payment) counts as UNPAID.
const EFFECTIVE_STATUS = `CASE WHEN status = 'LOCKED' AND locked_until < now() THEN 'UNPAID' ELSE status END`;

const toFee = (f) => ({
  tuitionId: f.id,
  mssv: f.mssv,
  semester: f.semester,
  amount: f.amount,
  status: f.effective_status ?? f.status,
  paidAt: f.paid_at,
});

// ---------- Public ----------

/** Look up a student and their outstanding fee (oldest unpaid first). */
app.get('/tuitions/:mssv', async (req, res) => {
  const mssv = String(req.params.mssv).trim().toUpperCase();
  if (!/^[0-9A-Z]{8,10}$/.test(mssv)) throw badRequest('INVALID_MSSV', 'MSSV format is invalid');

  const student = (await pool.query('SELECT * FROM students WHERE mssv = $1', [mssv])).rows[0];
  if (!student) throw notFoundError('STUDENT_NOT_FOUND', `No student with MSSV ${mssv}`);

  const { rows } = await pool.query(
    `SELECT *, ${EFFECTIVE_STATUS} AS effective_status
       FROM tuition_fees WHERE mssv = $1 ORDER BY semester, id`,
    [mssv],
  );
  const outstanding = rows.find((f) => f.effective_status !== 'PAID') || null;

  res.json({
    mssv: student.mssv,
    studentName: student.full_name,
    faculty: student.faculty,
    outstanding: outstanding && toFee(outstanding), // null => nothing left to pay
    payable: outstanding?.effective_status === 'UNPAID',
    fees: rows.map(toFee),
  });
});

// ---------- Internal ----------

app.get('/internal/tuitions/:id', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT *, ${EFFECTIVE_STATUS} AS effective_status FROM tuition_fees WHERE id = $1`,
    [Number(req.params.id)],
  );
  if (!rows[0]) throw notFoundError('TUITION_NOT_FOUND', 'Tuition fee not found');
  res.json(toFee(rows[0]));
});

const txSchema = z.object({
  transactionId: z.uuid('transactionId must be a UUID'),
  ttlSeconds: z.number().int().min(10).max(900).optional(),
});

/**
 * Lock = the core of concurrency scenario 2 (many payers, one tuition fee).
 * Conditional UPDATE: only succeeds if the fee is UNPAID (or its old lock expired,
 * or this same transaction already holds it -> idempotent). Concurrent lockers
 * are serialized by Postgres' row lock; every loser gets 409.
 */
app.post('/internal/tuitions/:id/lock', async (req, res) => {
  const id = Number(req.params.id);
  const { transactionId, ttlSeconds = 120 } = validate(txSchema, req.body);
  const { rows } = await pool.query(
    `UPDATE tuition_fees
        SET status = 'LOCKED', locked_by = $2, locked_until = now() + make_interval(secs => $3), updated_at = now()
      WHERE id = $1
        AND (status = 'UNPAID'
             OR (status = 'LOCKED' AND (locked_until < now() OR locked_by = $2)))
      RETURNING *`,
    [id, transactionId, ttlSeconds],
  );
  if (!rows[0]) {
    const fee = (await pool.query('SELECT status FROM tuition_fees WHERE id = $1', [id])).rows[0];
    if (!fee) throw notFoundError('TUITION_NOT_FOUND', 'Tuition fee not found');
    throw conflict(
      fee.status === 'PAID' ? 'TUITION_ALREADY_PAID' : 'TUITION_BEING_PROCESSED',
      fee.status === 'PAID'
        ? 'This tuition fee has already been paid'
        : 'This tuition fee is being paid in another transaction',
    );
  }
  res.json(toFee(rows[0]));
});

/** LOCKED (by this transaction) -> PAID. Idempotent if already paid by the same transaction. */
app.post('/internal/tuitions/:id/pay', async (req, res) => {
  const id = Number(req.params.id);
  const { transactionId } = validate(txSchema, req.body);
  const { rows } = await pool.query(
    `UPDATE tuition_fees
        SET status = 'PAID', paid_by = $2, paid_at = now(), locked_by = NULL, locked_until = NULL, updated_at = now()
      WHERE id = $1 AND status = 'LOCKED' AND locked_by = $2
      RETURNING *`,
    [id, transactionId],
  );
  if (rows[0]) return res.json(toFee(rows[0]));

  const fee = (await pool.query('SELECT * FROM tuition_fees WHERE id = $1', [id])).rows[0];
  if (!fee) throw notFoundError('TUITION_NOT_FOUND', 'Tuition fee not found');
  if (fee.status === 'PAID' && fee.paid_by === transactionId) return res.json(toFee(fee)); // replay
  throw conflict('TUITION_NOT_LOCKED', 'Tuition fee is not locked by this transaction');
});

/** LOCKED (by this transaction) -> UNPAID. Used as saga compensation. No-op otherwise. */
app.post('/internal/tuitions/:id/release', async (req, res) => {
  const id = Number(req.params.id);
  const { transactionId } = validate(txSchema, req.body);
  const { rowCount } = await pool.query(
    `UPDATE tuition_fees
        SET status = 'UNPAID', locked_by = NULL, locked_until = NULL, updated_at = now()
      WHERE id = $1 AND status = 'LOCKED' AND locked_by = $2`,
    [id, transactionId],
  );
  res.json({ tuitionId: id, released: rowCount === 1 });
});

start(app, SERVICE, PORT);
