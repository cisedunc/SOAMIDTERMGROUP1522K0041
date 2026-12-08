# Midterm demo video: recording script

About 12 minutes. Each part says which rubric criterion it covers. Spoken lines are in quotes;
everything else is what to do on screen. Commands are for PowerShell in the project folder.

## Before recording

```powershell
cd $HOME\OneDrive\Documents\ibanking-tuition-improved

# 1. Stop the old (presented) stack and delete its data. The new schema only loads into an EMPTY volume.
#    Both folders use the same Compose project name, so this works from either folder.
docker compose down -v

# 2. Settings for the recording: add these lines to .env (copied from the old folder)
#    OTP_TTL_SECONDS=30        -> OTP expiry can be shown quickly
#    RECOVERY_AFTER_SECONDS=2  -> recovery demo finishes in seconds
#    SWEEP_INTERVAL_MS=1000
notepad .env

# 3. Host-side dependencies for the test scripts (once), then build and start
npm install
docker compose up -d --build
Start-Sleep 20
docker compose ps          # 9 services running
```

Open these tabs, in this order:
1. draw.io with `docs/diagrams/ibanking-diagrams.drawio` (app.diagrams.net → Open from device, or the VS Code Draw.io extension)
2. http://localhost:3000 (logged out) and a second, private window on http://localhost:3000
3. http://localhost:8025 (Mailpit)
4. http://localhost:8080/api/docs (Swagger)
5. VS Code with the project, and a PowerShell terminal in the project folder (big font)

## Part 1: Design (about 3 min) · criteria 1, 2, 3, 4

**Diagram page 1, Use Case.** "One actor, the payer. Paying tuition includes accepting the terms and verifying
with an OTP, and the system sends the confirmation email."

**Diagram page 3, Architecture** *(criterion 2, without this diagram the grade is capped at 8)*.
"Five services in Docker Compose. Only the API gateway is published; it checks the JWT and passes the user id
to the services. Each service owns its own database: account, tuition, payment. Redis holds the OTPs, and
notification sends email over SMTP. payment-service is the saga orchestrator."

**Diagram page 2, ERD** *(criterion 4)*. "Three databases, no foreign keys across them, only logical
references by id. In account_db, `users` now has `balance` and `held`; available balance is balance minus held.
`holds` records the money reserved for each payment. `ledger_entries` has UNIQUE (transaction_id, type), so a
debit can never be applied twice. In payment_db there's a unique index: one SUCCESS payment per tuition fee."

**Diagram page 4, Sequence.** "A payment has two phases. When it starts, we lock the tuition fee and hold the
money, before any OTP is sent. When the OTP is confirmed, the held money is captured and the fee is marked paid."

**Swagger** *(criterion 3)*. Scroll through Auth / Account / Tuition / Payments. Open `POST /payments/{id}/confirm`
and point at the 200, 202, 400, 409, 410 and 422 responses. "Every error has the same shape, with a code
the UI turns into a message."

## Part 2: Main flow in the UI (about 4 min) · criteria 5, 7

**Database before** (terminal):
```powershell
npm run db:show
```
"an has 50 million, nothing held; 522H0001 is UNPAID; no transactions."

1. **Start the expiry clock.** In the private window, log in as `chau` / `123456` → Pay tuition → `523H0005` →
   tick the terms → **Confirm transaction**. "chau's available balance drops from 5,000,000 to 500,000:
   4.5 million is held for this payment." Leave it.
2. Main window: log in as `an` / `123456`. "Profile, available balance and history all come from the account."
3. **Pay tuition** → type `522H0001`. "The student and the fee are looked up automatically, and the amount
   comes from the server: full payment only. Payer fields are read-only."
4. Point at the disabled button text, then tick the terms → **Confirm transaction**.
   "The fee is now reserved for an and 18.5 million is held: available balance 31,500,000."
5. Optional, 15 s: in a new tab look up `523H0005`. "Being paid in another transaction, because chau holds it."
6. Mailpit → the OTP email. "Tied to this transaction ID, valid 5 minutes (30 s for this demo), single use."
7. Type a wrong OTP → "Incorrect OTP, 4 attempts left". Click **Resend code** → new email; "the old code no
   longer works, and resend has a 30-second cooldown."
8. Enter the new OTP → receipt. "Paid, remaining balance 31,500,000." Mailpit → confirmation email.
9. **Back to account** → balance and the SUCCESS row in history. Pay tuition → `522H0001` again →
   "nothing left to pay".
10. Private window (chau): type the old OTP → **"The OTP has expired"**. Click **Cancel transaction**.
    "Cancelling releases the hold and the fee: chau's available balance is back to 5 million."

**Database after**:
```powershell
npm run db:show
```
"an: balance 31.5 million, held 0. The hold is CAPTURED, with one DEBIT in the ledger. chau's hold is RELEASED.
522H0001 is PAID by an's transaction; 523H0005 is UNPAID again."

## Part 3: Concurrency (about 2.5 min) · criterion 6

```powershell
docker compose down -v; docker compose up -d; Start-Sleep 20
npm run db:show
npm run test:concurrency
npm run db:show
```
"Scenario 1: binh has 20 million and starts two payments at once, 18.5 and 15 million. The hold is one atomic
UPDATE with `WHERE balance - held >= amount`, so only one can hold the money; the other gets 422 straight
away and never gets an OTP. The balance can't go negative.
Scenario 2: an and chau start paying the same fee at the same moment. The lock is a conditional UPDATE
`WHERE status = 'UNPAID'`; one wins, the other gets 409, and only the winner is charged.
Scenario 3: the same OTP confirmed five times at once, like a double click: one 200, four 409, charged once."

Show `services/account/src/index.js` line 131 (the hold) and `services/tuition/src/index.js` line 91 (the lock).

## Part 4: Failure and recovery (about 1.5 min) · criterion 6

```powershell
docker compose down -v; docker compose up -d; Start-Sleep 20
npm run test:recovery
```
"What if payment-service crashes in the middle of a payment? The script fakes a crash at three points.
A sweeper picks up payments stuck in PROCESSING and asks account-service about the hold. If it's only HELD,
no money moved, so everything is released. If it's CAPTURED, the saga is finished, or the money is refunded
if the fee was lost meanwhile. No money is lost or taken twice."

Show `recoverPayment` in `services/payment/src/index.js` (line 519).

## Part 5: Tests and deployment (about 1 min) · criterion 8

```powershell
docker compose down -v; docker compose up -d; Start-Sleep 20
npm test
```
"21 integration tests through the gateway, on a fresh database: auth, lookup, OTP rules, idempotency, holds.
The OTP-expiry test is skipped here because it needs a TTL of 10 s or less; the other 20 pass.
The whole system starts with one command, `docker compose up`; the README has the setup and the seed accounts."

End on the README in VS Code (Run with Docker + Automated tests table).

## If something goes wrong while recording

- A page shows old behaviour (no "held" text) → the old containers are still running:
  `docker compose down -v; docker compose up -d --build`.
- `test:concurrency` prints "Data is not fresh" → run the `down -v / up` line again.
- `test:recovery` waits a long time per case → `.env` is missing `RECOVERY_AFTER_SECONDS=2`; add it,
  then `docker compose up -d payment-service`.
