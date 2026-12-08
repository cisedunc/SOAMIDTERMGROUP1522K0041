# Presentation script and defence notes

Follows the teacher's guide (HuongDanBaoCaoGiuaKy): 15–20 min per slot = 10–15 min talk + demo, then 5 min Q&A.
Online (Google Meet) or in person; **webcam on the whole time**, you share your own screen.
Slides: the Canva deck (10 slides, speaker notes on each). Order and timing:

| Part | Time | Slides / screen |
|---|---|---|
| 1. Overview | 1 min | slides 1–2 |
| 2. Analysis & design | 2 min | slides 3–6 (Use Case, ERD, architecture, what each service does) |
| 3. Technical solutions | 2 min | slides 7–8 (communication, OTP, saga & concurrency) |
| 4. Live demo | 5 min | slide 9, then the running system |
| 5. Q&A | 5 min | the teacher may open the source code |

## Before your turn (15 min earlier)

1. Docker Desktop shows "Engine running". `.env` has `OTP_TTL_SECONDS=30`.
2. Fresh sample data: `docker compose down -v` then `docker compose up -d`; wait ~15 s; `docker compose ps` shows 9 running.
3. Open, in this order: the Canva deck (presenter view) · http://localhost:3000 (logged out) · a **second browser
   window** (private/incognito) on http://localhost:3000 · http://localhost:8025 (Mailpit) ·
   http://localhost:8080/api/docs (Swagger) · a terminal in the project folder · VS Code with the project open
   (`services/payment/src/index.js` on top).
4. Close everything else (notifications off). Bigger font in the browser and VS Code.

## 1. Overview — 1 min (slides 1–2)

> "A subsystem of iBanking: a logged-in customer pays the full tuition of any TDTU student from their balance,
> confirmed with an email OTP."

## 2. Analysis & design — 2 min (slides 3–6) · rubric criteria 1, 2, 4

- Use Case: one actor (Payer) + Email system. Pay tuition includes accept terms, OTP, confirmation email.
- ERD: three databases, one per service. Dashed lines = references by ID across databases, not foreign keys.
- Architecture: **four services behind one API gateway**, each with its own PostgreSQL database; Redis for OTPs.
  Only the gateway is exposed.
- Each service's job: account (login, balance, debit/refund), tuition (lookup, UNPAID→LOCKED→PAID),
  payment (saga, OTP, history), notification (emails).

## 3. Technical solutions — 2 min (slides 7–8) · rubric criteria 3, 5, 6

- Synchronous REST: the user waits for the result. Gateway verifies the JWT and passes `X-User-Id`.
- OTP: one per transaction, unique among active codes, 5 min TTL in Redis, deleted on first use, 5 wrong tries max.
- Saga: verify OTP → `PENDING_OTP→PROCESSING` once → lock tuition → debit → mark PAID → SUCCESS → email.
  On failure: refund what was debited and release the lock.
- Race 1 (same account): `UPDATE … WHERE balance >= amount`. Race 2 (same tuition): `UPDATE … WHERE status='UNPAID'`.

## 4. Live demo — 5 min (slide 9) · rubric criteria 5, 6, 7

Start the expiry clock first (10 s): in the **second window** log in as `chau`, look up `523H0005`, tick the
terms, click Confirm. Leave it; the 30 s OTP will expire while you do flow 1.

**Flow 1 — payment (~2 min)**
1. First window: log in as `an` (balance 50,000,000, empty history).
2. Pay tuition → `522H0001`. Payer fields are read-only; the amount comes from the server (full payment only).
3. Confirm is disabled until the terms are ticked. Tick, click **Confirm transaction**.
4. Mailpit → OTP email.

**Flow 2 — OTP and email (~1 min)**, still in the same transaction:
5. Type a wrong OTP → "4 attempts left".
6. **Resend code** → new email; the old code no longer works; button shows the 30 s cooldown.
7. Enter the new OTP → receipt. Mailpit → confirmation email. Account page → new balance + history row.
8. Look up `522H0001` again → nothing left to pay.
9. Second window (chau): enter the OTP now → **"The OTP has expired"**. Cancel it.
   (Optional: log in as `dung` to show a history with SUCCESS and EXPIRED rows from the sample data.)

**Flow 3 — concurrency (~2 min)**, terminal:
```bash
docker compose down -v
docker compose up -d
```
wait ~15 s, then
```bash
npm run test:concurrency
```
Read the three results: binh's two parallel payments → one 200, one 422, balance never negative;
an and chau pay 523H0005 at once → one 200, one 409, only the winner charged; 5 parallel confirms → charged once.

If something breaks: say what should have happened, move on.

## 5. Q&A — 5 min

The teacher may ask you to open code. Know where these are:

| What | Where |
|---|---|
| Overspending guard | `services/account/src/index.js` line 106: `WHERE id = $1 AND balance >= $2` |
| Double-payment guard | `services/tuition/src/index.js` line 91: `AND (status = 'UNPAID' …` |
| Saga | `services/payment/src/index.js` line 351, `runPaymentSaga` |
| OTP issue / verify | `services/payment/src/index.js`, `issueOtp` (line 108), `verifyAndConsumeOtp` (line 150) |
| Gateway auth | `services/gateway/src/index.js` line 52 (drops client `X-User-Id`), line 60 (sets it from the JWT) |
| Last line of defence | `db/init/30-payment.sql` line 32: unique index, one SUCCESS per tuition |
| API docs / tests | Swagger at http://localhost:8080/api/docs · `npm test` (19 integration tests) |

## Likely questions

**Why not one database with a normal transaction?**
Each service owns its data, so there is no shared transaction. Each step is a local transaction (lock, debit, pay), and the saga undoes earlier steps on failure: refund and release. 2PC would couple the services and block when one is down.

**What if two requests debit the same account at the same moment?**
Postgres row-locks the user row on `UPDATE`, so they run one after the other. The second one re-reads the new balance in `WHERE balance >= amount` and gets 0 rows → 422. `CHECK (balance >= 0)` is the backstop.

**What if two people pay the same tuition?**
Both try `UPDATE … SET status='LOCKED' WHERE status='UNPAID'`; only one row update can succeed. The loser gets 409 *before* any money moves, because the lock comes before the debit.

**Why lock the tuition before debiting?**
So nobody is charged for a fee someone else already paid. In the other order you'd need a refund every time you lost the race.

**What if payment-service crashes mid-saga?**
- Every step is idempotent (same `transactionId`), so nothing can be applied twice.
- If a call fails with an unknown outcome (5xx or timeout), the saga compensates "just in case": refund only returns what was really debited, release only frees a lock this transaction holds. Marking the fee PAID is retried first, so we don't refund a fee that was in fact paid.
- If the process itself dies between debit and pay, the tuition lock expires after 60 s (`locked_until`) so the fee is payable again, but the transaction stays `PROCESSING` and the debit needs a manual refund.

That last case is a known limitation, listed in the report. The fix would be a recovery job that reads `PROCESSING` transactions and finishes or compensates them (or an outbox).

**How is the OTP single use?**
Redis `DEL` is atomic: of several parallel confirms, only one gets "1 key deleted". The status change `PENDING_OTP → PROCESSING` is also conditional, so even two requests that both passed the OTP check can't both process.

**How do you guarantee "not the same as another active OTP"?**
`SET otp:code:{code} {txId} NX EX 300` fails if another transaction holds that code. In that case we generate another code.

**What does Idempotency-Key do?**
The same key from the same user returns the transaction created the first time, so a double-clicked button or a network retry doesn't create two transactions. The ledger's `UNIQUE (transaction_id, type)` does the same for debits and refunds.

**Why REST and not a message queue?**
The user waits for the payment result, so the critical path is synchronous. The confirmation email is best effort and never undoes a payment. A queue for email is listed as future work.

**How does a service know who the user is?**
The gateway verifies the JWT and puts the user id in `X-User-Id`. It deletes any `X-User-Id` the client sent (`services/gateway/src/index.js` line 52), and services aren't reachable from outside the network.

**Why store money as BIGINT?**
VND has no decimals, and integers avoid floating-point rounding errors.
