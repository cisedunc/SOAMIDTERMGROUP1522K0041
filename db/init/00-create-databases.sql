-- Database-per-service: each microservice owns its own database.
-- No foreign keys cross database boundaries; cross-service references
-- (e.g. payment_transactions.payer_id -> account_db.users.id) are logical only.
CREATE DATABASE account_db;
CREATE DATABASE tuition_db;
CREATE DATABASE payment_db;
