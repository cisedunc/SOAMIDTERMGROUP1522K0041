/**
 * Concurrency demo + test, end to end through the API gateway (like the real UI).
 *
 *   Scenario 1  one account starts two payments at once whose total > balance -> only one can hold the money
 *   Scenario 2  two accounts start paying the same tuition fee at once         -> only one gets the fee
 *   Scenario 3  the same transaction confirmed 5 times at once (double click)  -> charged once
 *
 * Reservation pattern: the fee is locked and the money held when a payment STARTS, so scenarios 1
 * and 2 are decided right there - the loser is refused before an OTP is ever sent.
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

const startPayment = (token, mssv) => api('POST', '/payments', { token, body: { mssv, acceptTerms: true } });
async function createPayment(token, mssv) {
  const r = await startPayment(token, mssv);
  if (r.status !== 201) throw new Error(`create payment ${mssv} failed: ${JSON.stringify(r.body)}`);
  return r.body.transaction;
}
const confirm = async (token, tx) => api('POST', `/payments/${tx.id}/confirm`, { token, body: { otp: await otpFor(tx.id) } });

const me = async (token) => (await api('GET', '/users/me', { token })).body;
const balanceOf = async (token) => (await me(token)).balance;
const feeStatus = async (token, mssv) => (await api('GET', `/tuitions/${mssv}`, { token })).body.fees[0].status;

(async () => {
  const [an, binh, chau] = await Promise.all(['an', 'binh', 'chau'].map(login));
  if ((await balanceOf(binh)) !== 20_000_000 || (await feeStatus(an, '523H0005')) !== 'UNPAID') {
    console.log('Data is not fresh. Reset first: docker compose down -v && docker compose up --build');
    process.exit(2);
  }

  // ------------------------------------------------------------------ Scenario 1
  console.log('\nScenario 1: binh (20,000,000) starts 18,500,000 and 15,000,000 at the same time');
  const s1 = await Promise.all([startPayment(binh, '522H0001'), startPayment(binh, '522H0002')]);
  s1.forEach((r, i) => console.log(`  start ${i ? '522H0002' : '522H0001'} -> ${r.status} ${r.body.code || r.body.transaction.status}`));
  const won1 = s1.filter((r) => r.status === 201);
  check(won1.length === 1, 'exactly one payment could hold the money');
  check(s1.some((r) => r.status === 422 && r.body.code === 'INSUFFICIENT_BALANCE'), 'the other was refused at once: INSUFFICIENT_BALANCE (no OTP sent)');
  const held1 = await me(binh);
  console.log(`  binh: balance ${vnd(held1.balance)}, held ${vnd(held1.held)}, available ${vnd(held1.availableBalance)}`);
  const tx1 = won1[0].body.transaction;
  const c1 = await confirm(binh, tx1);
  console.log(`  confirm the winner -> ${c1.status} ${c1.body.code || c1.body.transaction.status}`);
  const bal1 = await balanceOf(binh);
  check(c1.status === 200 && bal1 === 20_000_000 - tx1.amount, `balance = ${vnd(bal1)} (debited once, never negative)`);

  // ------------------------------------------------------------------ Scenario 2
  console.log('\nScenario 2: an and chau both start paying 523H0005 (4,500,000) at the same time');
  const [anBefore, chauBefore] = await Promise.all([balanceOf(an), balanceOf(chau)]);
  const s2 = await Promise.all([startPayment(an, '523H0005'), startPayment(chau, '523H0005')]);
  s2.forEach((r, i) => console.log(`  start by ${i ? 'chau' : 'an'} -> ${r.status} ${r.body.code || r.body.transaction.status}`));
  const winner = s2[0].status === 201 ? an : chau;
  check(s2.filter((r) => r.status === 201).length === 1, 'exactly one payer got the fee');
  check(s2.some((r) => r.status === 409 && r.body.code === 'TUITION_BEING_PROCESSED'), 'the other got 409 TUITION_BEING_PROCESSED (no OTP sent)');
  const won2 = s2.find((r) => r.status === 201);
  const c2 = won2 ? await confirm(winner, won2.body.transaction) : null;
  console.log(`  confirm by ${winner === an ? 'an' : 'chau'} -> ${c2?.status} ${c2?.body.code || c2?.body.transaction.status}`);
  const charged = ((await balanceOf(an)) !== anBefore ? 1 : 0) + ((await balanceOf(chau)) !== chauBefore ? 1 : 0);
  check(charged === 1, 'only the winner was charged');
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
