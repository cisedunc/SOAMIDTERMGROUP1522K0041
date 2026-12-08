\connect tuition_db

-- Simulates TDTU's student/tuition system.
CREATE TABLE students (
  mssv      VARCHAR(10)  PRIMARY KEY CHECK (mssv ~ '^[0-9A-Z]{8,10}$'),
  full_name VARCHAR(100) NOT NULL,
  faculty   VARCHAR(100)
);

-- One fee per student per semester. Status machine:
--   UNPAID --lock--> LOCKED --pay--> PAID
--   LOCKED --release / lock expired--> UNPAID
-- `lock` is a conditional UPDATE (WHERE status = 'UNPAID'), so when several payers
-- try to pay the same fee at once, exactly one wins (concurrency scenario 2).
CREATE TABLE tuition_fees (
  id           BIGSERIAL   PRIMARY KEY,
  mssv         VARCHAR(10) NOT NULL REFERENCES students(mssv),
  semester     VARCHAR(20) NOT NULL,
  amount       BIGINT      NOT NULL CHECK (amount > 0),
  status       VARCHAR(10) NOT NULL DEFAULT 'UNPAID' CHECK (status IN ('UNPAID', 'LOCKED', 'PAID')),
  locked_by    UUID,                 -- payment transaction holding the lock
  locked_until TIMESTAMPTZ,
  paid_by      UUID,                 -- payment transaction that paid it
  paid_at      TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (mssv, semester),
  CHECK ((status = 'LOCKED') = (locked_by IS NOT NULL AND locked_until IS NOT NULL)),
  CHECK ((status = 'PAID')   = (paid_by IS NOT NULL AND paid_at IS NOT NULL))
);
CREATE INDEX idx_tuition_mssv_status ON tuition_fees (mssv, status);

INSERT INTO students (mssv, full_name, faculty) VALUES
  ('522H0001', 'Phạm Quốc Bảo',   'Information Technology'),
  ('522H0002', 'Võ Thị Diệu',     'Information Technology'),
  ('522H0003', 'Đặng Gia Huy',    'Business Administration'),
  ('522H0004', 'Hoàng Minh Khoa', 'Software Engineering'),
  ('523H0005', 'Bùi Ngọc Lan',    'English Language');

INSERT INTO tuition_fees (mssv, semester, amount, status, paid_by, paid_at) VALUES
  ('522H0001', 'HK1/2026-2027', 18500000, 'UNPAID', NULL, NULL),
  ('522H0002', 'HK1/2026-2027', 15000000, 'UNPAID', NULL, NULL),
  ('522H0003', 'HK1/2026-2027', 16000000, 'PAID', '00000000-0000-0000-0000-000000000001', now()),  -- already paid
  ('522H0004', 'HK1/2026-2027', 25000000, 'UNPAID', NULL, NULL),  -- more than chau's balance
  ('523H0005', 'HK1/2026-2027',  4500000, 'UNPAID', NULL, NULL);  -- scenario 2: an + chau pay at once

-- More sample students and fees (ids 6-16). Some were paid earlier (see payment_db).
INSERT INTO students (mssv, full_name, faculty) VALUES
  ('522H0006', 'Ngô Thanh Hà',     'Software Engineering'),
  ('522H0007', 'Trịnh Văn Long',   'Information Technology'),
  ('522H0008', 'Lý Thu Trang',     'Business Administration'),
  ('523H0009', 'Mai Quốc Việt',    'Electrical Engineering'),
  ('523H0010', 'Đỗ Khánh Linh',    'Marketing'),
  ('523H0011', 'Phan Đức Thịnh',   'Civil Engineering'),
  ('524H0012', 'Hồ Mỹ Duyên',      'Applied Sciences'),
  ('524H0013', 'Châu Gia Bảo',     'Law'),
  ('524H0014', 'Tạ Minh Nhật',     'Information Technology'),
  ('524H0015', 'Kiều Anh Thư',     'Graphic Design');

INSERT INTO tuition_fees (mssv, semester, amount, status, paid_by, paid_at) VALUES
  ('522H0006', 'HK2/2025-2026', 14500000, 'PAID', 'a1000000-0000-4000-8000-000000000002', '2026-04-10 14:30:00+07'),  -- id 6, paid by em
  ('522H0006', 'HK1/2026-2027', 17000000, 'UNPAID', NULL, NULL),                      -- id 7
  ('522H0007', 'HK1/2026-2027', 12000000, 'PAID', 'a1000000-0000-4000-8000-000000000001', '2026-11-02 09:15:00+07'),  -- id 8, paid by dung
  ('522H0008', 'HK1/2026-2027', 21000000, 'UNPAID', NULL, NULL),                      -- id 9
  ('523H0009', 'HK1/2026-2027', 19500000, 'UNPAID', NULL, NULL),                      -- id 10
  ('523H0010', 'HK1/2026-2027', 13800000, 'UNPAID', NULL, NULL),                      -- id 11
  ('523H0011', 'HK1/2026-2027', 16200000, 'PAID', '00000000-0000-0000-0000-000000000002', now()),  -- id 12, paid at the counter
  ('524H0012', 'HK1/2026-2027',  9800000, 'UNPAID', NULL, NULL),                      -- id 13
  ('524H0013', 'HK1/2026-2027', 11200000, 'UNPAID', NULL, NULL),                      -- id 14
  ('524H0014', 'HK1/2026-2027', 22000000, 'UNPAID', NULL, NULL),                      -- id 15
  ('524H0015', 'HK1/2026-2027', 15600000, 'UNPAID', NULL, NULL);                      -- id 16
