/**
 * Concurrency demo + test, end to end through the API gateway (like the real UI).
 *
 *   Scenario 1  one account, two payments at once whose total > balance  -> exactly one succeeds
 *   Scenario 2  two accounts pay the same tuition fee at once             -> exactly one succeeds
 *   Scenario 3  the same transaction confirmed 5 times at once (double click) -> charged once
 *
 * Needs FRESH seed data:   docker compose down -v && docker compose up --build
 * OTPs are read from the email inbox:
 *   - Docker / Mailpit (default):   node scripts/demo-concurrency.js
 *   - local run with MAIL_MODE=log: OTP_LOG=/path/to/notification.log node scripts/demo-concurrency.js
 */
const fs = require('fs');

const API = process.env.API_URL || 'http://localhost:8080/api';
const MAILPIT = process.env.MAILPIT_URL || 'http://localhost:8025';
const OTP_LOG = process.env.OTP_LOG;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const vnd = (n) => new Intl.NumberFormat('en-US').format(n);
let failures = 0;
const check = (ok, label) => {
  console.log(`  ${ok ? '✔' : '✘'} ${label}`);
  if (!ok) failures++;
};

async function api(method, path, { token, body } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function login(username) {
  const r = await api('POST', '/auth/login', { body: { username, password: '123456' } });
  if (r.status !== 200) throw new Error(`login ${username} failed: ${JSON.stringify(r.body)}`);
  return r.body.accessToken;
}

/** Find the OTP emailed for a transaction (Mailpit API, or the notification log). */
async function otpFor(txId) {
  for (let i = 0; i < 25; i++) {
    let text = null;
    if (OTP_LOG) {
      const lines = fs.readFileSync(OTP_LOG, 'utf8').split('\n').filter((l) => l.includes(txId) && l.includes('OTP code'));
      if (lines.length) text = JSON.parse(lines.at(-1)).text;
    } else {
      const s = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`"${txId}"`)}`).then((r) => r.json());
      const msg = s.messages?.find((m) => m.Subject.includes('OTP'));
      if (msg) text = (await fetch(`${MAILPIT}/api/v1/message/${msg.ID}`).then((r) => r.json())).Text;
    }
    const m = text?.match(/OTP code: (\d{6})/);
    if (m) return m[1];
    await sleep(200);
  }
  throw new Error(`No OTP email found for ${txId}`);
}

async function createPayment(token, mssv) {
  const r = await api('POST', '/payments', { token, body: { mssv, acceptTerms: true } });
  if (r.status !== 201) throw new Error(`create payment ${mssv} failed: ${JSON.stringify(r.body)}`);
  return r.body.transaction;
}

const balanceOf = async (token) => (await api('GET', '/users/me', { token })).body.balance;
const feeStatus = async (token, mssv) => (await api('GET', `/tuitions/${mssv}`, { token })).body.fees[0].status;

(async () => {
  const [an, binh, chau] = await Promise.all(['an', 'binh', 'chau'].map(login));
  if ((await balanceOf(binh)) !== 20_000_000 || (await feeStatus(an, '523H0005')) !== 'UNPAID') {
    console.log('Data is not fresh. Reset first: docker compose down -v && docker compose up --build');
    process.exit(2);
  }

  // ------------------------------------------------------------------ Scenario 1
  console.log('\nScenario 1: binh (20,000,000) confirms 18,500,000 + 15,000,000 at the same time');
  const t1 = await createPayment(binh, '522H0001');
  const t2 = await createPayment(binh, '522H0002');
  const [o1, o2] = await Promise.all([otpFor(t1.id), otpFor(t2.id)]);
  const s1 = await Promise.all([
    api('POST', `/payments/${t1.id}/confirm`, { token: binh, body: { otp: o1 } }),
    api('POST', `/payments/${t2.id}/confirm`, { token: binh, body: { otp: o2 } }),
  ]);
  s1.forEach((r, i) => console.log(`  confirm ${i ? '522H0002' : '522H0001'} -> ${r.status} ${r.body.code || r.body.transaction.status}`));
  const paid1 = s1.filter((r) => r.status === 200);
  const bal1 = await balanceOf(binh);
  check(paid1.length === 1, 'exactly one payment succeeded');
  check(s1.some((r) => r.status === 422 && r.body.code === 'INSUFFICIENT_BALANCE'), 'the other was rejected: INSUFFICIENT_BALANCE');
  check(bal1 === 20_000_000 - paid1[0]?.body.transaction.amount && bal1 >= 0, `balance = ${vnd(bal1)} (never negative, debited once)`);

  // ------------------------------------------------------------------ Scenario 2
  console.log('\nScenario 2: an and chau both pay 523H0005 (4,500,000) at the same time');
  const [ta, tc] = await Promise.all([createPayment(an, '523H0005'), createPayment(chau, '523H0005')]);
  const [oa, oc] = await Promise.all([otpFor(ta.id), otpFor(tc.id)]);
  const [anBefore, chauBefore] = await Promise.all([balanceOf(an), balanceOf(chau)]);
  const s2 = await Promise.all([
    api('POST', `/payments/${ta.id}/confirm`, { token: an, body: { otp: oa } }),
    api('POST', `/payments/${tc.id}/confirm`, { token: chau, body: { otp: oc } }),
  ]);
  s2.forEach((r, i) => console.log(`  confirm by ${i ? 'chau' : 'an'} -> ${r.status} ${r.body.code || r.body.transaction.status}`));
  const charged = (await balanceOf(an)) !== anBefore ? 1 : 0;
  const charged2 = (await balanceOf(chau)) !== chauBefore ? 1 : 0;
  check(s2.filter((r) => r.status === 200).length === 1, 'exactly one payer succeeded');
  check(s2.some((r) => r.status === 409), 'the other got 409 (fee being processed / already paid)');
  check(charged + charged2 === 1, 'only the winner was charged');
  check((await feeStatus(an, '523H0005')) === 'PAID', 'tuition 523H0005 is PAID');

  // ------------------------------------------------------------------ Scenario 3
  console.log('\nScenario 3: an double-clicks "confirm" (5 parallel requests, same OTP) on 522H0004');
  const t3 = await createPayment(an, '522H0004');
  const o3 = await otpFor(t3.id);
  const before3 = await balanceOf(an);
  const s3 = await Promise.all(
    Array.from({ length: 5 }, () => api('POST', `/payments/${t3.id}/confirm`, { token: an, body: { otp: o3 } })),
  );
  console.log(`  statuses: ${s3.map((r) => r.status).join(', ')}`);
  check(s3.filter((r) => r.status === 200).length === 1, 'exactly one confirm processed');
  check(before3 - (await balanceOf(an)) === t3.amount, `charged once (${vnd(t3.amount)})`);

  // ------------------------------------------------------------------ History
  const hist = (await api('GET', '/payments', { token: binh })).body.items;
  console.log('\nbinh transaction history:');
  hist.forEach((t) => console.log(`  ${t.mssv}  ${vnd(t.amount).padStart(11)}  ${t.status.padEnd(8)} ${t.failureCode || ''}`));

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
