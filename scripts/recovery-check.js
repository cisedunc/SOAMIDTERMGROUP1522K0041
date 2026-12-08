/**
 * Saga recovery check: simulates payment-service crashing in the middle of a payment and checks that
 * the recovery sweeper settles every case consistently (no money lost, no money taken twice).
 *
 * Writes to the databases (Postgres on localhost:5432) and calls account-service internally: directly on
 * localhost:3001 when it runs locally, otherwise through `docker compose exec` (it is not exposed in Docker).
 *
 * Fresh data, and payment-service started with fast recovery:
 *   Docker (PowerShell):  $env:RECOVERY_AFTER_SECONDS=2; $env:SWEEP_INTERVAL_MS=1000; docker compose up -d
 *   then:                 npm run db:reset; npm run test:recovery
 * With the default settings (60 s / 30 s) it still works, it just takes about a minute per case.
 */
const { randomUUID } = require('crypto');
const { execFileSync } = require('child_process');
const { Client } = require('pg');
const { api, login, sleep } = require('../tests/helpers');

const ACC = process.env.ACCOUNT_URL || 'http://localhost:3001';
const PG = process.env.PG_URL || 'postgres://postgres:postgres@localhost:5432';
let failures = 0;
const check = (ok, label) => {
  console.log(`  ${ok ? '✔' : '✘'} ${label}`);
  if (!ok) failures++;
};
/** POST to an internal account-service endpoint (simulates the saga step that ran before the crash). */
async function post(path) {
  try {
    return await fetch(ACC + path, { method: 'POST', signal: AbortSignal.timeout(1500) }).then((r) => r.json());
  } catch {
    const js = `fetch('http://localhost:3001${path}',{method:'POST'}).then(r=>r.text()).then(t=>process.stdout.write(t))`;
    return JSON.parse(execFileSync('docker', ['compose', 'exec', '-T', 'account-service', 'node', '-e', js], { encoding: 'utf8' }));
  }
}

async function db(name, sql, params) {
  const c = new Client({ connectionString: `${PG}/${name}` });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
}
/** Pretend payment-service crashed right after PENDING_OTP -> PROCESSING, an hour ago. */
const crash = (id) =>
  db('payment_db', `UPDATE payment_transactions SET status = 'PROCESSING', updated_at = now() - interval '1 hour' WHERE id = $1`, [id]);
async function settled(token, id, ms = 90_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    const r = (await api('GET', `/payments/${id}`, { token })).body;
    if (r.status !== 'PROCESSING') return r;
  }
  return (await api('GET', `/payments/${id}`, { token })).body;
}
const me = async (token) => (await api('GET', '/users/me', { token })).body;
const fee = async (token, mssv) => (await api('GET', `/tuitions/${mssv}`, { token })).body.fees.at(-1);
const start = async (token, mssv) =>
  (await api('POST', '/payments', { token, body: { mssv, acceptTerms: true } })).body.transaction;

(async () => {
  const [an, binh] = await Promise.all(['an', 'binh'].map((u) => login(u)));
  const an0 = (await me(an)).balance;
  const binh0 = (await me(binh)).balance;

  console.log('\n1. Payment interrupted BEFORE the money moved (hold still HELD)');
  let tx = await start(an, '522H0001');
  await crash(tx.id);
  let r = await settled(an, tx.id);
  check(r.status === 'FAILED' && r.failureCode === 'PAYMENT_INTERRUPTED', `payment -> ${r.status} ${r.failureCode}`);
  let p = await me(an);
  check(p.balance === an0 && p.held === 0, 'nothing taken, hold released');
  check((await fee(an, '522H0001')).status === 'UNPAID', 'tuition released (UNPAID)');

  console.log('\n2. Payment interrupted AFTER the money was captured');
  tx = await start(an, '522H0001');
  await post(`/internal/holds/${tx.id}/capture`); // the saga got this far, then crashed
  await crash(tx.id);
  r = await settled(an, tx.id);
  check(r.status === 'SUCCESS', `payment -> ${r.status} (the saga was finished)`);
  p = await me(an);
  check(p.balance === an0 - tx.amount && p.held === 0, `charged once: balance ${p.balance}`);
  check((await fee(an, '522H0001')).status === 'PAID', 'tuition PAID');

  console.log('\n3. Interrupted after the capture, and the fee was taken by another payment meanwhile');
  tx = await start(binh, '522H0002');
  await post(`/internal/holds/${tx.id}/capture`);
  await db('tuition_db', `UPDATE tuition_fees SET locked_by = $2 WHERE id = $1`, [tx.tuitionId, randomUUID()]);
  await crash(tx.id);
  r = await settled(binh, tx.id);
  check(r.status === 'FAILED' && r.failureCode === 'RECOVERY_REFUNDED', `payment -> ${r.status} ${r.failureCode}`);
  p = await me(binh);
  check(p.balance === binh0 && p.held === 0, `refunded in full: balance ${p.balance}`);

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
