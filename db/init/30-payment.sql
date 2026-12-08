\connect payment_db

-- Payment transactions = the user's transaction history.
-- Status machine:
--   PENDING_OTP --confirm (valid OTP)--> PROCESSING --> SUCCESS | FAILED
--   PENDING_OTP --5 min passed--> EXPIRED ;  PENDING_OTP --user cancels--> CANCELLED
-- The PENDING_OTP -> PROCESSING step is a conditional UPDATE, so a double-clicked
-- "confirm" can only be processed once.
-- OTP codes themselves live in Redis with a 5-minute TTL (see payment-service).
CREATE TABLE payment_transactions (
  id              UUID         PRIMARY KEY,
  payer_id        BIGINT       NOT NULL,      -- account_db.users.id (logical)
  payer_email     VARCHAR(120) NOT NULL,      -- snapshot at creation time
  mssv            VARCHAR(10)  NOT NULL,
  student_name    VARCHAR(100) NOT NULL,
  tuition_id      BIGINT       NOT NULL,      -- tuition_db.tuition_fees.id (logical)
  semester        VARCHAR(20)  NOT NULL,
  amount          BIGINT       NOT NULL CHECK (amount > 0),
  status          VARCHAR(15)  NOT NULL CHECK (status IN ('PENDING_OTP', 'PROCESSING', 'SUCCESS', 'FAILED', 'EXPIRED', 'CANCELLED')),
  idempotency_key VARCHAR(100),
  otp_expires_at  TIMESTAMPTZ,
  failure_code    VARCHAR(50),
  failure_message VARCHAR(255),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  UNIQUE (payer_id, idempotency_key)
);
CREATE INDEX idx_payment_payer ON payment_transactions (payer_id, created_at DESC);

-- Last line of defence: a tuition fee can have at most ONE successful payment.
CREATE UNIQUE INDEX uq_payment_one_success_per_tuition
  ON payment_transactions (tuition_id) WHERE status = 'SUCCESS';

-- Sample history (accounts dung, em, giang), consistent with account_db and tuition_db
INSERT INTO payment_transactions
  (id, payer_id, payer_email, mssv, student_name, tuition_id, semester, amount, status,
   failure_code, failure_message, created_at, updated_at, completed_at) VALUES
  ('a1000000-0000-4000-8000-000000000001', 4, 'dung@example.com',  '522H0007', 'Trịnh Văn Long', 8,  'HK1/2026-2027', 12000000, 'SUCCESS',
   NULL, NULL, '2026-11-02 09:14:00+07', '2026-11-02 09:15:00+07', '2026-11-02 09:15:00+07'),
  ('a1000000-0000-4000-8000-000000000002', 5, 'em@example.com',    '522H0006', 'Ngô Thanh Hà',   6,  'HK2/2025-2026', 14500000, 'SUCCESS',
   NULL, NULL, '2026-04-10 14:29:00+07', '2026-04-10 14:30:00+07', '2026-04-10 14:30:00+07'),
  ('a1000000-0000-4000-8000-000000000003', 6, 'giang@example.com', '522H0008', 'Lý Thu Trang',   9,  'HK1/2026-2027', 21000000, 'FAILED',
   'INSUFFICIENT_BALANCE', 'Available balance is not enough for this payment',
   '2026-11-05 20:01:00+07', '2026-11-05 20:02:00+07', '2026-11-05 20:02:00+07'),
  ('a1000000-0000-4000-8000-000000000004', 4, 'dung@example.com',  '524H0014', 'Tạ Minh Nhật',   15, 'HK1/2026-2027', 22000000, 'EXPIRED',
   'TRANSACTION_EXPIRED', 'Not confirmed in time',
   '2026-11-06 08:10:00+07', '2026-11-06 08:25:00+07', '2026-11-06 08:25:00+07'),
  ('a1000000-0000-4000-8000-000000000005', 5, 'em@example.com',    '523H0010', 'Đỗ Khánh Linh',  11, 'HK1/2026-2027', 13800000, 'CANCELLED',
   'CANCELLED_BY_USER', 'Cancelled by user',
   '2026-11-07 19:40:00+07', '2026-11-07 19:41:00+07', '2026-11-07 19:41:00+07');
