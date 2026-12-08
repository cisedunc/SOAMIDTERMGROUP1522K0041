\connect account_db

-- Bank customers (payers). No registration: accounts are seeded.
CREATE TABLE users (
  id            BIGSERIAL PRIMARY KEY,
  username      VARCHAR(50)  NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL,
  full_name     VARCHAR(100) NOT NULL,
  phone         VARCHAR(15)  NOT NULL CHECK (phone ~ '^0[0-9]{9,10}$'),
  email         VARCHAR(120) NOT NULL UNIQUE CHECK (position('@' IN email) > 1),
  balance       BIGINT       NOT NULL DEFAULT 0 CHECK (balance >= 0),   -- whole VND, never negative
  held          BIGINT       NOT NULL DEFAULT 0 CHECK (held >= 0),      -- reserved by payments waiting for their OTP
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT now(),
  CHECK (held <= balance)                                              -- available = balance - held, never negative
);

-- Every balance change is recorded once per (transaction, type).
-- UNIQUE (transaction_id, type) makes debit/credit idempotent: retrying the
-- same payment can never charge the account twice.
CREATE TABLE ledger_entries (
  id             BIGSERIAL PRIMARY KEY,
  user_id        BIGINT      NOT NULL REFERENCES users(id),
  transaction_id UUID        NOT NULL,              -- payment_db.payment_transactions.id (logical)
  type           VARCHAR(10) NOT NULL CHECK (type IN ('DEBIT', 'CREDIT')),
  amount         BIGINT      NOT NULL CHECK (amount > 0),
  balance_after  BIGINT      NOT NULL CHECK (balance_after >= 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (transaction_id, type)
);
CREATE INDEX idx_ledger_user ON ledger_entries (user_id, created_at DESC);

-- Reservation pattern: a payment HOLDS its amount as soon as it starts (before the OTP is sent).
--   HELD --capture (OTP confirmed)--> CAPTURED   (the money leaves the account: balance and held drop)
--   HELD --release (cancel / expiry / failure)--> RELEASED (the money is available again)
-- available = balance - held. Holding is one conditional UPDATE (balance - held >= amount), so
-- several payments started at once on one account can never reserve more than it has (scenario 1).
CREATE TABLE holds (
  transaction_id UUID        PRIMARY KEY,               -- payment_db.payment_transactions.id (logical)
  user_id        BIGINT      NOT NULL REFERENCES users(id),
  amount         BIGINT      NOT NULL CHECK (amount > 0),
  status         VARCHAR(10) NOT NULL DEFAULT 'HELD' CHECK (status IN ('HELD', 'CAPTURED', 'RELEASED')),
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_holds_active ON holds (status, expires_at) WHERE status = 'HELD';

-- Seed data. Password for every account: 123456
-- Change the emails to inboxes you control (e.g. yourname+an@gmail.com) to receive
-- real emails; with Mailpit (default) every email is captured at http://localhost:8025
INSERT INTO users (username, password_hash, full_name, phone, email, balance) VALUES
  ('an',   '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Nguyễn Văn An',  '0901234567', 'an@example.com',   50000000),
  ('binh', '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Trần Thị Bình',  '0912345678', 'binh@example.com', 20000000),
  ('chau', '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Lê Minh Châu',   '0923456789', 'chau@example.com',  5000000);

-- More sample accounts. Balances already reflect the sample history in payment_db.
INSERT INTO users (username, password_hash, full_name, phone, email, balance) VALUES
  ('dung',  '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Phạm Thị Dung',  '0934567890', 'dung@example.com',   28000000),
  ('em',    '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Hoàng Văn Em',   '0945678901', 'em@example.com',     15500000),
  ('giang', '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Đinh Thu Giang', '0956789012', 'giang@example.com',   8000000),
  ('hai',   '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Vũ Đức Hải',     '0967890123', 'hai@example.com',   100000000),
  ('khanh', '$2b$10$0Xp5OHUq6mUSIm9JWj7EzO1AJVQKguhcnmC5/ALJ7uXRgIgcUDMyq', 'Lâm Bảo Khánh',  '0978901234', 'khanh@example.com',   1000000);

-- Ledger rows for the two past successful payments
INSERT INTO ledger_entries (user_id, transaction_id, type, amount, balance_after, created_at) VALUES
  (4, 'a1000000-0000-4000-8000-000000000001', 'DEBIT', 12000000, 28000000, '2026-11-02 09:15:00+07'),
  (5, 'a1000000-0000-4000-8000-000000000002', 'DEBIT', 14500000, 15500000, '2026-04-10 14:30:00+07');
