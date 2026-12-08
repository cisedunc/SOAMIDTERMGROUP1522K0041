-- Shows the rows that the concurrency demo changes. Run: npm run db:show
\pset pager off
\pset footer off
\connect account_db
\echo
\echo '=== account_db.users: balances (VND) ==='
SELECT id, username, full_name, balance, held, balance - held AS available
  FROM users WHERE username IN ('an', 'binh', 'chau') ORDER BY id;
\echo '=== account_db.holds: money reserved when a payment starts ==='
SELECT u.username, h.amount, h.status, left(h.transaction_id::text, 8) AS tx,
       to_char(h.expires_at, 'HH24:MI:SS') AS expires
  FROM holds h JOIN users u ON u.id = h.user_id
 WHERE u.username IN ('an', 'binh', 'chau') ORDER BY h.created_at;
\echo '=== account_db.ledger_entries: debits / refunds ==='
SELECT u.username, l.type, l.amount, l.balance_after, left(l.transaction_id::text, 8) AS tx
  FROM ledger_entries l JOIN users u ON u.id = l.user_id
 WHERE u.username IN ('an', 'binh', 'chau') ORDER BY l.id;
\connect tuition_db
\echo '=== tuition_db.tuition_fees: status ==='
SELECT f.mssv, s.full_name AS student, f.amount, f.status,
       left(f.locked_by::text, 8) AS locked_by, left(f.paid_by::text, 8) AS paid_by
  FROM tuition_fees f JOIN students s ON s.mssv = f.mssv
 WHERE f.mssv IN ('522H0001', '522H0002', '522H0004', '523H0005') ORDER BY f.mssv;
\connect payment_db
\echo '=== payment_db.payment_transactions ==='
SELECT split_part(payer_email, '@', 1) AS payer, mssv, amount, status, failure_code, left(id::text, 8) AS tx
  FROM payment_transactions
 WHERE split_part(payer_email, '@', 1) IN ('an', 'binh', 'chau') ORDER BY created_at;
