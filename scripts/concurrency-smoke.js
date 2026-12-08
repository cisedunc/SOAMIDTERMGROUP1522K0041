// Smoke test for the concurrency guards (calls internal endpoints directly - run locally with 'npm run dev', after a fresh 'npm run db:init:local').
// Later: replace with a test that goes through POST /api/payments/:id/confirm.
const { randomUUID } = require('crypto');
const post = (url, body) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  .then(async r => ({ status: r.status, body: await r.json() }));
(async () => {
  // Scenario 1: binh (20,000,000) pays 18.5M and 15M at the same time, plus 20 x 1M on top
  const reqs = [18500000, 15000000, ...Array(20).fill(1000000)].map(amount =>
    post('http://localhost:3001/internal/accounts/2/debit', { transactionId: randomUUID(), amount }));
  const r1 = await Promise.all(reqs);
  const ok = r1.filter(r => r.status === 201), spent = ok.reduce((s, r) => s + r.body.amount, 0);
  console.log('S1 debits ok:', ok.length, 'rejected 422:', r1.filter(r => r.status === 422).length, 'spent:', spent);
  const me = await fetch('http://localhost:3001/internal/users/2').then(r => r.json());
  console.log('S1 final balance:', me.balance, '| balance + spent =', me.balance + spent, '(must be 20000000)');

  // Idempotency: same transactionId debited 5x concurrently -> charged once
  const tx = randomUUID();
  const r2 = await Promise.all(Array(5).fill().map(() => post('http://localhost:3001/internal/accounts/1/debit', { transactionId: tx, amount: 1000000 })));
  console.log('Idempotent debit statuses:', r2.map(r => r.status).join(','), '| balance after:', (await fetch('http://localhost:3001/internal/users/1').then(r => r.json())).balance, '(expect 49000000)');
  const c = await Promise.all(Array(3).fill().map(() => post('http://localhost:3001/internal/accounts/1/refund', { transactionId: tx })));
  console.log('Refund x3 statuses:', c.map(r => r.status).join(','), '| balance:', (await fetch('http://localhost:3001/internal/users/1').then(r => r.json())).balance, '(expect 50000000)');

  // Scenario 2: 10 payers lock tuition #5 at the same time -> exactly one wins
  const txs = Array(10).fill().map(() => randomUUID());
  const r3 = await Promise.all(txs.map(t => post('http://localhost:3002/internal/tuitions/5/lock', { transactionId: t })));
  const winners = r3.map((r, i) => r.status === 200 ? txs[i] : null).filter(Boolean);
  console.log('S2 lock winners:', winners.length, '| losers:', r3.filter(r => r.status === 409).map(r => r.body.code)[0], 'x', r3.filter(r => r.status === 409).length);
  const loserPay = await post('http://localhost:3002/internal/tuitions/5/pay', { transactionId: txs.find(t => t !== winners[0]) });
  console.log('Loser tries pay:', loserPay.status, loserPay.body.code);
  const pay = await post('http://localhost:3002/internal/tuitions/5/pay', { transactionId: winners[0] });
  const payAgain = await post('http://localhost:3002/internal/tuitions/5/pay', { transactionId: winners[0] });
  console.log('Winner pays:', pay.status, pay.body.status, '| replay:', payAgain.status);
  const relock = await post('http://localhost:3002/internal/tuitions/5/lock', { transactionId: randomUUID() });
  console.log('Lock after paid:', relock.status, relock.body.code);
  // release path
  const t2 = randomUUID();
  console.log('Lock #2:', (await post('http://localhost:3002/internal/tuitions/2/lock', { transactionId: t2 })).status,
    '| release:', JSON.stringify((await post('http://localhost:3002/internal/tuitions/2/release', { transactionId: t2 })).body),
    '| status now:', (await fetch('http://localhost:3002/internal/tuitions/2').then(r => r.json())).status);
  // email
  console.log('Email:', JSON.stringify(await post('http://localhost:3004/internal/notifications/email', { to: 'an@example.com', subject: 'Test email', text: 'Your OTP code is 123456' })));
  console.log('Bad email:', (await post('http://localhost:3004/internal/notifications/email', { to: 'nope', subject: 's', text: 't' })).status);
})();
