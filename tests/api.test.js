/**
 * API integration tests: the running system, end to end through the API gateway.
 * Run on fresh seed data:  npm run db:reset && node --test tests/*.test.js
 * OTP expiry is tested only when the stack runs with a short OTP_TTL_SECONDS (<= 10)
 * and the same value is passed to this process.
 */
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { api, login, otpFor, sleep } = require('./helpers');

let an;
let chau;
before(async () => {
  [an, chau] = await Promise.all([login('an'), login('chau')]);
});

const pay = (token, mssv, extra = {}) =>
  api('POST', '/payments', { token, body: { mssv, acceptTerms: true }, ...extra });

describe('authentication and gateway', () => {
  test('wrong password -> 401 INVALID_CREDENTIALS', async () => {
    const r = await api('POST', '/auth/login', { body: { username: 'an', password: 'nope' } });
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 'INVALID_CREDENTIALS');
  });

  test('missing fields -> 400 with per-field details', async () => {
    const r = await api('POST', '/auth/login', { body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'VALIDATION_ERROR');
    assert.deepEqual(r.body.details.map((d) => d.field).sort(), ['password', 'username']);
  });

  test('malformed JSON -> 400 INVALID_JSON', async () => {
    const r = await api('POST', '/auth/login', { raw: '{bad' });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'INVALID_JSON');
  });

  test('no token -> 401, and a forged X-User-Id header is ignored', async () => {
    const r = await api('GET', '/users/me', { headers: { 'x-user-id': '1' } });
    assert.equal(r.status, 401);
  });

  test('internal endpoints are not reachable through the gateway', async () => {
    const r = await api('POST', '/internal/accounts/1/debit', { token: an, body: {} });
    assert.equal(r.status, 404);
  });

  test('every response carries an X-Request-Id', async () => {
    const r = await api('GET', '/users/me', { token: an });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  });

  test('profile comes from the account', async () => {
    const r = await api('GET', '/users/me', { token: an });
    assert.equal(r.body.fullName, 'Nguyễn Văn An');
    assert.equal(r.body.balance, 50_000_000);
    assert.equal(r.body.held, 0);
    assert.equal(r.body.availableBalance, 50_000_000);
  });
});

describe('tuition lookup', () => {
  test('finds the student and the outstanding fee (MSSV is case-insensitive)', async () => {
    const r = await api('GET', '/tuitions/522h0001', { token: an });
    assert.equal(r.status, 200);
    assert.equal(r.body.studentName, 'Phạm Quốc Bảo');
    assert.equal(r.body.outstanding.amount, 18_500_000);
    assert.equal(r.body.payable, true);
  });

  test('unknown MSSV -> 404, malformed -> 400', async () => {
    assert.equal((await api('GET', '/tuitions/599H9999', { token: an })).status, 404);
    assert.equal((await api('GET', '/tuitions/x', { token: an })).status, 400);
  });

  test('already paid -> outstanding is null', async () => {
    const r = await api('GET', '/tuitions/522H0003', { token: an });
    assert.equal(r.body.outstanding, null);
    assert.equal(r.body.payable, false);
  });
});

describe('creating a payment', () => {
  test('terms must be accepted', async () => {
    const r = await api('POST', '/payments', { token: an, body: { mssv: '522H0001', acceptTerms: false } });
    assert.equal(r.status, 400);
    assert.equal(r.body.details[0].field, 'acceptTerms');
  });

  test('nothing left to pay -> 409 NO_OUTSTANDING_TUITION', async () => {
    const r = await pay(an, '522H0003');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'NO_OUTSTANDING_TUITION');
  });

  test('balance lower than the fee -> 422 INSUFFICIENT_BALANCE', async () => {
    const r = await pay(chau, '522H0004'); // 5,000,000 vs 25,000,000
    assert.equal(r.status, 422);
    assert.equal(r.body.code, 'INSUFFICIENT_BALANCE');
  });

  test('same Idempotency-Key -> the same transaction, not a second one', async () => {
    const key = `test-${Date.now()}`;
    const a = await pay(an, '522H0002', { headers: { 'idempotency-key': key } });
    const b = await pay(an, '522H0002', { headers: { 'idempotency-key': key } });
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal(b.body.transaction.id, a.body.transaction.id);
    await api('POST', `/payments/${a.body.transaction.id}/cancel`, { token: an });
  });
});

describe('OTP and payment', () => {
  test('full flow: OTP rules, payment, history, single use', async () => {
    const before = (await api('GET', '/users/me', { token: an })).body.balance;
    const created = await pay(an, '522H0001');
    assert.equal(created.status, 201);
    const tx = created.body.transaction;
    assert.equal(tx.status, 'PENDING_OTP');
    assert.equal(created.body.otpSentTo, 'an@example.com');
    const first = await otpFor(tx.id);

    // Another user cannot see or confirm it
    const other = await api('POST', `/payments/${tx.id}/confirm`, { token: chau, body: { otp: first } });
    assert.equal(other.status, 404);

    // Wrong OTP -> 400 with attempts left
    const wrong = await api('POST', `/payments/${tx.id}/confirm`, {
      token: an,
      body: { otp: first === '000000' ? '111111' : '000000' },
    });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, 'OTP_INVALID');
    assert.equal(wrong.body.details.attemptsLeft, 4);

    // Resend -> new code, old code stops working; a second resend right away -> 429
    assert.equal((await api('POST', `/payments/${tx.id}/otp/resend`, { token: an })).status, 200);
    const tooSoon = await api('POST', `/payments/${tx.id}/otp/resend`, { token: an });
    assert.equal(tooSoon.status, 429);
    assert.ok(Number(tooSoon.headers.get('retry-after')) > 0);
    const second = await otpFor(tx.id, { after: first });
    assert.notEqual(second, first);
    const old = await api('POST', `/payments/${tx.id}/confirm`, { token: an, body: { otp: first } });
    assert.equal(old.status, 400);

    // Correct OTP -> paid
    const ok = await api('POST', `/payments/${tx.id}/confirm`, { token: an, body: { otp: second } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.transaction.status, 'SUCCESS');
    assert.equal(ok.body.balanceAfter, before - tx.amount);
    assert.equal((await api('GET', '/users/me', { token: an })).body.balance, before - tx.amount);

    // OTP is single use
    const again = await api('POST', `/payments/${tx.id}/confirm`, { token: an, body: { otp: second } });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'TRANSACTION_ALREADY_PROCESSED');

    // Tuition is marked paid; history lists the transaction
    assert.equal((await api('GET', '/tuitions/522H0001', { token: an })).body.outstanding, null);
    const hist = await api('GET', '/payments', { token: an });
    assert.ok(hist.body.items.some((t) => t.id === tx.id && t.status === 'SUCCESS'));
  });

  test('5 wrong OTPs -> 422, the transaction FAILS and the held money is released', async () => {
    const tx = (await pay(an, '522H0002')).body.transaction;
    await otpFor(tx.id);
    let last;
    for (let i = 0; i < 5; i++) {
      last = await api('POST', `/payments/${tx.id}/confirm`, { token: an, body: { otp: '999999' } });
    }
    assert.equal(last.status, 422);
    assert.equal(last.body.code, 'OTP_ATTEMPTS_EXCEEDED');
    const t = await api('GET', `/payments/${tx.id}`, { token: an });
    assert.equal(t.body.status, 'FAILED');
    assert.equal(t.body.failureCode, 'OTP_ATTEMPTS_EXCEEDED');
    const me = (await api('GET', '/users/me', { token: an })).body;
    assert.equal(me.held, 0);
    assert.equal((await api('GET', '/tuitions/522H0002', { token: an })).body.payable, true);
  });

  test('cancel -> CANCELLED, and it can no longer be confirmed', async () => {
    const tx = (await pay(an, '522H0002')).body.transaction;
    const otp = await otpFor(tx.id);
    const c = await api('POST', `/payments/${tx.id}/cancel`, { token: an });
    assert.equal(c.status, 200);
    assert.equal(c.body.transaction.status, 'CANCELLED');
    const r = await api('POST', `/payments/${tx.id}/confirm`, { token: an, body: { otp } });
    assert.equal(r.status, 409);
  });

  test('OTP must be 6 digits', async () => {
    const tx = (await pay(an, '522H0002')).body.transaction;
    const r = await api('POST', `/payments/${tx.id}/confirm`, { token: an, body: { otp: '12' } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, 'VALIDATION_ERROR');
    await api('POST', `/payments/${tx.id}/cancel`, { token: an });
  });

  const ttl = Number(process.env.OTP_TTL_SECONDS || 300);
  test('expired OTP -> 410 OTP_EXPIRED', { skip: ttl > 10 && 'needs OTP_TTL_SECONDS <= 10' }, async () => {
    const tx = (await pay(an, '522H0002')).body.transaction;
    const otp = await otpFor(tx.id);
    await sleep((ttl + 1) * 1000);
    const r = await api('POST', `/payments/${tx.id}/confirm`, { token: an, body: { otp } });
    assert.equal(r.status, 410);
    assert.equal(r.body.code, 'OTP_EXPIRED');
    await api('POST', `/payments/${tx.id}/cancel`, { token: an });
  });
});

describe('reservation: money and fee are held when the payment starts', () => {
  let binh;
  let hai;
  before(async () => {
    [binh, hai] = await Promise.all([login('binh'), login('hai')]);
  });
  const me = async (token) => (await api('GET', '/users/me', { token })).body;

  test('start holds the amount: balance unchanged, available balance drops', async () => {
    const r = await pay(binh, '524H0012'); // 9,800,000 out of 20,000,000
    assert.equal(r.status, 201);
    assert.ok(r.body.transaction.reservedUntil);
    const p = await me(binh);
    assert.equal(p.balance, 20_000_000);
    assert.equal(p.held, 9_800_000);
    assert.equal(p.availableBalance, 10_200_000);

    // Held money cannot be spent twice: 11,200,000 > available 10,200,000 (even though balance is 20,000,000)
    const second = await pay(binh, '524H0013');
    assert.equal(second.status, 422);
    assert.equal(second.body.code, 'INSUFFICIENT_BALANCE');

    // The fee is locked too: another payer is refused at once, before any OTP is sent
    const other = await pay(hai, '524H0012');
    assert.equal(other.status, 409);
    assert.equal(other.body.code, 'TUITION_BEING_PROCESSED');

    // Cancel gives everything back
    await api('POST', `/payments/${r.body.transaction.id}/cancel`, { token: binh });
    const after = await me(binh);
    assert.equal(after.held, 0);
    assert.equal(after.availableBalance, 20_000_000);
    assert.equal((await api('GET', '/tuitions/524H0012', { token: binh })).body.payable, true);
  });

  test('confirm captures the held amount exactly once', async () => {
    const tx = (await pay(binh, '524H0012')).body.transaction;
    const ok = await api('POST', `/payments/${tx.id}/confirm`, { token: binh, body: { otp: await otpFor(tx.id) } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.balanceAfter, 10_200_000);
    const p = await me(binh);
    assert.equal(p.balance, 10_200_000);
    assert.equal(p.held, 0);
    assert.equal(p.availableBalance, 10_200_000);
  });
});
