# iBanking — Tuition Payment Subsystem (CS504070 SOA Midterm)

Microservices system for paying TDTU tuition from an iBanking account, with email OTP and
consistency guarantees under concurrent payments.

**Stack:** Node.js 22 + Express 5 (plain JavaScript) · PostgreSQL 16 (one database per service) ·
Redis 7 (OTP) · Mailpit (SMTP for dev) · Docker Compose · React + Vite (web UI in `frontend/`)

| | |
|---|---|
| **Slides** | [docs/slides/iBanking-SOA-Midterm-Slides.pdf](docs/slides/iBanking-SOA-Midterm-Slides.pdf) |
| **Diagrams** | [docs/diagrams](docs/diagrams) (draw.io source + PNG: use case, ERD, architecture, sequence) |
| **Demo video** | *coming soon* |
| **API docs** | [docs/openapi.yaml](docs/openapi.yaml) (Swagger UI at http://localhost:8080/api/docs when running) |

## Architecture

```
Browser ──► api-gateway :8080 ──► account-service :3001 ──► account_db
              (JWT, routing,  ──► tuition-service :3002 ──► tuition_db
               request id)    ──► payment-service :3003 ──► payment_db + Redis (OTP)
                                        │  (saga orchestrator, calls account + tuition)
                                        └──► notification-service :3004 ──► SMTP (Mailpit / Gmail)
```

| Service | Responsibility | Data |
|---|---|---|
| api-gateway | Single entry point; verifies JWT, forwards `X-User-Id`; adds `X-Request-Id`; never exposes `/internal/*` | none |
| account-service | Login (JWT), profile, balance and holds (hold → capture / release); idempotent ledger | `account_db` |
| tuition-service | Students & tuition fees; lock → pay / release state machine | `tuition_db` |
| payment-service | Payment transactions (history), OTP, payment saga + recovery sweeper | `payment_db`, Redis |
| notification-service | Sends email via external SMTP | none |

Diagrams (Use Case, ERD, Microservices Architecture, confirm-payment sequence):
`docs/diagrams/ibanking-diagrams.drawio`, which opens in https://app.diagrams.net (*Open existing diagram → From device*), one page per diagram.

## Run with Docker (recommended)

```bash
cp .env.example .env          # optional: adjust secrets / SMTP
docker compose up --build
```

- **Web app: http://localhost:3000**
- API gateway: http://localhost:8080
- API documentation (Swagger UI): http://localhost:8080/api/docs (spec: `docs/openapi.yaml`)
- Mailpit inbox (all OTP / confirmation emails): http://localhost:8025
- Reset all data: `docker compose down -v && docker compose up --build`

## Run without Docker

Needs Node 22, PostgreSQL 16 and Redis running locally.

```bash
npm install
PGHOST=localhost PGUSER=postgres PGPASSWORD=postgres npm run db:init:local   # create + seed DBs
MAIL_MODE=log npm run dev       # all 5 services; emails are printed to the console
cd frontend && npm install && npm run dev   # web app on http://localhost:5173 (proxies /api to :8080)
```

## Seeded data

Accounts (password `123456` for all):

| Username | Name | Balance (VND) |
|---|---|---|
| an | Nguyễn Văn An | 50,000,000 |
| binh | Trần Thị Bình | 20,000,000 |
| chau | Lê Minh Châu | 5,000,000 |
| dung | Phạm Thị Dung | 28,000,000 (has history: 1 SUCCESS, 1 EXPIRED) |
| em | Hoàng Văn Em | 15,500,000 (has history: 1 SUCCESS, 1 CANCELLED) |
| giang | Đinh Thu Giang | 8,000,000 (has history: 1 FAILED) |
| hai | Vũ Đức Hải | 100,000,000 |
| khanh | Lâm Bảo Khánh | 1,000,000 |

Students / tuition (HK1/2026-2027):

| MSSV | Student | Amount | Status | Used to demo |
|---|---|---|---|---|
| 522H0001 | Phạm Quốc Bảo | 18,500,000 | UNPAID | normal payment; scenario 1 with 522H0002 |
| 522H0002 | Võ Thị Diệu | 15,000,000 | UNPAID | scenario 1 (binh pays both at once → one fails) |
| 522H0003 | Đặng Gia Huy | 16,000,000 | PAID | "already paid" |
| 522H0004 | Hoàng Minh Khoa | 25,000,000 | UNPAID | insufficient balance (chau) |
| 523H0005 | Bùi Ngọc Lan | 4,500,000 | UNPAID | scenario 2 (an + chau pay at once → one wins) |

Plus 10 more students (522H0006–524H0015) with a mix of UNPAID and PAID fees; 522H0006 also has a paid
HK2/2025-2026 fee. The sample history rows are consistent across the three databases (payment, ledger, tuition).

## API (via gateway, prefix `/api`)

Full OpenAPI 3 spec in `docs/openapi.yaml`, browsable at http://localhost:8080/api/docs.

| Method | URI | Auth | Description | Status |
|---|---|---|---|---|
| POST | `/api/auth/login` | – | Login → JWT | ✅ |
| GET | `/api/users/me` | JWT | Profile + balance | ✅ |
| GET | `/api/tuitions/{mssv}` | JWT | Student + outstanding fee | ✅ |
| GET | `/api/payments` | JWT | My transaction history | ✅ |
| GET | `/api/payments/{id}` | JWT | One transaction | ✅ |
| POST | `/api/payments` | JWT | Body `{mssv, acceptTerms: true}`, optional `Idempotency-Key` header → transaction `PENDING_OTP` + OTP email | ✅ |
| POST | `/api/payments/{id}/otp/resend` | JWT | New OTP, old one invalidated (30 s cooldown → 429) | ✅ |
| POST | `/api/payments/{id}/confirm` | JWT | Body `{otp}` → verify OTP, run payment saga | ✅ |
| POST | `/api/payments/{id}/cancel` | JWT | Cancel a `PENDING_OTP` transaction | ✅ |

Every error has the same shape:

```json
{ "status": 409, "code": "TUITION_ALREADY_PAID", "message": "...", "details": null,
  "path": "/api/...", "requestId": "…", "timestamp": "…" }
```

## Consistency & concurrency

**Reservation pattern.** The tuition fee and the money are reserved as soon as a payment **starts**
(before the OTP is sent), not when it is confirmed. A payment that cannot go through is refused at once,
and the customer never receives an OTP for it.

```
start    PENDING_OTP + fee LOCKED (by this payment) + amount HELD + OTP emailed
confirm  OTP ok → PROCESSING → capture the hold (money leaves) → fee PAID → SUCCESS → confirmation email
cancel / 5 wrong OTPs / not confirmed within 10 min (RESERVATION_SECONDS)
         → CANCELLED / FAILED / EXPIRED, hold released, fee released, OTP invalidated
```

Account money model: `balance` (on the account), `held` (reserved for payments waiting for their OTP),
**available = balance − held** (what the UI shows and what a new payment may use).

- **Scenario 1 — one account, many payments:** the hold is one atomic statement,
  `UPDATE users SET held = held + :amt WHERE id = :id AND balance - held >= :amt`, plus
  `CHECK (held <= balance)` and `CHECK (balance >= 0)`. Postgres row-locks the user row, so concurrent
  payments run one after another and each re-checks the *available* balance → the loser gets
  `422 INSUFFICIENT_BALANCE` at start.
- **Scenario 2 — many payers, one tuition fee:** the fee is locked at start with a conditional
  `UPDATE ... SET status='LOCKED' WHERE status='UNPAID'`; only one payer can win, the others get
  `409 TUITION_BEING_PROCESSED`. Backed by a partial unique index: at most one `SUCCESS` payment per fee.
- **Idempotency:** `holds.transaction_id` is the primary key, ledger has `UNIQUE (transaction_id, type)`,
  capture / release / pay / refund are all safe to repeat. `Idempotency-Key` header on `POST /payments`.
- **Saga (payment-service, orchestration):** confirm → `PENDING_OTP → PROCESSING` (conditional, once) →
  check the fee lock is still ours → capture the hold → mark the fee PAID → `SUCCESS` → email.
  Compensation: refund (only if the money was captured), release the hold and the fee lock, then `FAILED`.
- **Unknown outcomes (5xx / timeout):** idempotent steps are retried (3 attempts). If the outcome is still
  unknown, the payment stays `PROCESSING` and confirm answers **`202`** ("being completed"); it is never
  refunded on a guess (that could give the fee away for free).
- **Recovery:** a sweeper in payment-service (every 30 s) picks up payments stuck in `PROCESSING` for more
  than 60 s (crash, restart, unreachable service) and asks account-service how far they got:
  hold `CAPTURED` → finish (fee PAID → `SUCCESS`), or refund if the fee was lost (`FAILED RECOVERY_REFUNDED`);
  hold `HELD` / none → release everything (`FAILED PAYMENT_INTERRUPTED`). account-service also releases
  any hold left `HELD` 60 s after it expired. Verified by `npm run test:recovery`.

### OTP rules (brief, section 3)

| Rule | How |
|---|---|
| Tied to one transaction | Redis `otp:tx:{txId}`; confirm checks the transaction belongs to the logged-in user |
| Unique among active OTPs | `SET otp:code:{code} {txId} NX EX ttl`; a taken code is regenerated |
| Valid ≤ 5 minutes | Redis TTL (`OTP_TTL_SECONDS`, capped at 300) → `410 OTP_EXPIRED` |
| Single use | atomic `DEL` + `otp:used` marker → reuse gives `409` |
| Sent by email | to the payer's email from account-service, never from the request |
| Brute force | 5 wrong attempts → transaction `FAILED`; resend cooldown 30 s |

### Status codes used

| Code | Meaning |
|---|---|
| 200 / 201 | OK / created |
| 400 | `VALIDATION_ERROR`, `INVALID_JSON`, `OTP_INVALID` |
| 401 | `UNAUTHENTICATED`, `INVALID_TOKEN`, `INVALID_CREDENTIALS` |
| 404 | `STUDENT_NOT_FOUND`, `TRANSACTION_NOT_FOUND` (also for other users' transactions) |
| 202 | confirm accepted but the outcome is not known yet (recovery will finish it) |
| 409 | `NO_OUTSTANDING_TUITION`, `TUITION_BEING_PROCESSED`, `TUITION_ALREADY_PAID`, `TRANSACTION_ALREADY_PROCESSED` |
| 410 | `OTP_EXPIRED` |
| 422 | `INSUFFICIENT_BALANCE`, `OTP_ATTEMPTS_EXCEEDED` |
| 429 | `OTP_RESEND_TOO_SOON` |
| 503 | a downstream service is unavailable |

## Web UI

React + Vite in `frontend/`. The main flow is: login → account page (balance, profile, transaction history)
→ **Pay tuition** (a slip with sections a. payer, b. tuition, c. payment, exactly as in the brief)
→ OTP with countdown, resend and cancel → receipt. Clicking any history row also opens that receipt.

- Payer fields are read-only (taken from the logged-in account)
- The MSSV is looked up automatically; the amount always comes from the server (full payment only)
- **Confirm transaction** stays disabled until there is unpaid tuition, available balance ≥ amount and the terms
  are accepted, and the text next to it says what is missing
- The account page and the slip show the **available** balance; while a payment waits for its OTP they also
  show the amount held for it
- In Docker, nginx serves the app and proxies `/api` to the gateway (same origin, no CORS)

### End-to-end UI test (Playwright)

```bash
npm i -D playwright && npx playwright install chromium     # once
WEB_URL=http://localhost:3000 SCREENSHOTS=docs/screenshots node scripts/e2e-ui.js   # needs fresh data
```

Checks 12 things across the whole flow in a real browser (wrong password, read-only payer fields, button
gating, slip locked during OTP, amount held at start, wrong OTP, receipt, updated balance and history, already-paid tuition).

## Automated tests

All tests run against the real, running system (Docker or local). `npm run db:reset` puts the data back to the seed.

| Command | What | Checks |
|---|---|---|
| `npm test` | API integration tests (`tests/api.test.js`, node:test) | 21 |
| `npm run test:concurrency` | the brief's two concurrency scenarios + double-click | 9 |
| `npm run test:recovery` | crash in the middle of a payment → recovered, no money lost or taken twice | 8 |
| `npm run test:e2e` | browser end-to-end (Playwright), see *Web UI* | 12 |
| `npm run test:all` | reset → API tests → reset → concurrency | |

OTPs are read from the Mailpit inbox (`MAILPIT_URL`, default http://localhost:8025); for a local run with
`MAIL_MODE=log`, pass `OTP_LOG=<notification-service log file>` instead. The OTP-expiry test runs only when the
stack is started with `OTP_TTL_SECONDS` ≤ 10 and the same value is passed to `npm test`.

Demo script and likely defence questions: `docs/DEMO.md`.

## Concurrency demo / test

Runs all three scenarios end to end through the gateway (the OTPs are read from the Mailpit inbox):

```bash
docker compose down -v && docker compose up --build -d   # fresh data
node scripts/demo-concurrency.js
```

1. binh (20,000,000) starts 18,500,000 and 15,000,000 at once → one holds the money, the other gets
   `422 INSUFFICIENT_BALANCE` immediately (no OTP); the winner is confirmed → balance 1,500,000
2. an and chau start paying 523H0005 at once → one gets the fee, the other `409 TUITION_BEING_PROCESSED`
   immediately; only the winner is charged
3. one transaction confirmed 5× in parallel (double click) → one `200`, the rest `409`; charged once

Local run without Docker: `OTP_LOG=<notification-service log file> node scripts/demo-concurrency.js` (with `MAIL_MODE=log`).

Tip for the live demo: set `OTP_TTL_SECONDS=30` in `.env` to show OTP expiry quickly.

## Recovery check

```powershell
$env:RECOVERY_AFTER_SECONDS=2; $env:SWEEP_INTERVAL_MS=1000; docker compose up -d   # fast recovery
npm run db:reset; npm run test:recovery
```

Simulates payment-service crashing mid-payment in three places (before the capture, after the capture,
after the capture with the fee lost to another payer) and checks each one ends consistently.

## Project layout

```
db/init/            SQL schema + seed, one file per service database
docs/               openapi.yaml, DEMO.md, diagrams/ (draw.io)
tests/              API integration tests
shared/             app bootstrap, errors, db, service client, logger
services/<name>/    one folder per microservice
scripts/            local DB init, concurrency demo, UI end-to-end test, smoke test
frontend/           React web app (Vite) + nginx config + Dockerfile
Dockerfile          one image definition for all services (build arg SERVICE)
docker-compose.yml
```
