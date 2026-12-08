/**
 * End-to-end UI test (Playwright): the full main flow in a real browser, against the real backend.
 *   login → account page → look up tuition → accept terms → create transaction
 *   → wrong OTP is rejected → correct OTP (read from the inbox) → receipt → history
 *
 * Setup once:   npm i -D playwright && npx playwright install chromium
 * Run (Docker): WEB_URL=http://localhost:3000 node scripts/e2e-ui.js
 * Local run with MAIL_MODE=log:  OTP_LOG=<notification log> WEB_URL=http://localhost:5173 node scripts/e2e-ui.js
 * SCREENSHOTS=<dir> saves a screenshot of every step (handy for the report).
 * Needs fresh seed data (uses account "an" and MSSV 522H0001).
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const WEB = process.env.WEB_URL || 'http://localhost:3000';
const MAILPIT = process.env.MAILPIT_URL || 'http://localhost:8025';
const OTP_LOG = process.env.OTP_LOG;
const SHOTS = process.env.SCREENSHOTS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  throw new Error(`No OTP email for ${txId}`);
}

let step = 0;
async function shot(page, name) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  step += 1;
  await page.screenshot({ path: path.join(SHOTS, `${String(step).padStart(2, '0')}-${name}.png`), fullPage: true });
}

function expect(cond, label) {
  console.log(`  ${cond ? '✔' : '✘'} ${label}`);
  if (!cond) process.exitCode = 1;
}

(async () => {
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2, locale: 'en-GB' });
  try {
    // Login
    await page.goto(`${WEB}/login`);
    await shot(page, 'login');
    await page.getByLabel('Username').fill('an');
    await page.getByLabel('Password').fill('sai-mat-khau');
    await page.getByRole('button', { name: 'Log in' }).click();
    await page.getByRole('alert').waitFor();
    expect((await page.getByRole('alert').textContent()).includes('Incorrect username or password'), 'wrong password is rejected');
    await page.getByLabel('Password').fill('123456');
    await page.getByRole('button', { name: 'Log in' }).click();
    await page.getByText('Hello, Nguyễn Văn An').waitFor();
    expect(await page.getByText('50,000,000 VND').isVisible(), 'account page shows the balance');
    await shot(page, 'account');

    // Tuition lookup
    await page.locator('.account').getByRole('link', { name: 'Pay tuition' }).click();
    await page.getByLabel('Student ID (MSSV)').fill('522H0001');
    await page.getByLabel('Student name').and(page.locator('[value="Phạm Quốc Bảo"]')).waitFor();
    const confirmBtn = page.getByRole('button', { name: 'Confirm transaction' });
    expect(await confirmBtn.isDisabled(), 'confirm is disabled until the terms are accepted');
    expect(await page.getByLabel('Full name', { exact: true }).getAttribute('readonly') !== null, 'payer fields are read-only');
    await shot(page, 'tuition-lookup');

    // Create transaction -> OTP step
    await page.getByLabel('I have read and accept the terms above.').check();
    expect(await confirmBtn.isEnabled(), 'confirm is enabled once everything is valid');
    const [created] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/payments') && r.request().method() === 'POST'),
      confirmBtn.click(),
    ]);
    const txId = (await created.json()).transaction.id;
    await page.getByRole('heading', { name: 'Verify with your OTP' }).waitFor();
    expect(await page.getByLabel('Student ID (MSSV)').getAttribute('readonly') !== null, 'slip is locked during OTP');
    await page.getByText(/^The tuition fee is reserved for you/).waitFor();
    expect(await page.getByText('31,500,000 VND').first().isVisible(), 'amount is held at start: available balance drops to 31,500,000');
    await shot(page, 'otp');

    const code = await otpFor(txId);
    const wrong = code === '000000' ? '111111' : '000000';
    await page.getByRole('textbox', { name: 'OTP' }).fill(wrong);
    await page.getByRole('button', { name: /^Pay / }).click();
    await page.getByRole('alert').waitFor();
    expect((await page.getByRole('alert').textContent()).includes('4 attempts left'), 'wrong OTP shows attempts left');
    await shot(page, 'otp-wrong');

    // Pay
    await page.getByRole('textbox', { name: 'OTP' }).fill(code);
    await page.getByRole('button', { name: /^Pay / }).click();
    await page.getByRole('heading', { name: 'Tuition payment receipt' }).waitFor();
    await sleep(900); // let the stamp land
    expect(await page.getByText('31,500,000 VND').isVisible(), 'receipt shows the remaining balance');
    await shot(page, 'receipt');

    // History
    await page.getByRole('link', { name: 'Back to account' }).click();
    await page.getByRole('cell', { name: /Phạm Quốc Bảo/ }).waitFor();
    expect(await page.locator('.status--success').count() === 1, 'history lists the successful payment');
    expect(await page.getByText('31,500,000 VND').first().isVisible(), 'account balance is updated');
    await shot(page, 'history');

    // Paid tuition can no longer be paid
    await page.getByRole('navigation').getByRole('link', { name: 'Pay tuition' }).click();
    await page.getByLabel('Student ID (MSSV)').fill('522H0001');
    await page.getByText('This student has no tuition left to pay.', { exact: true }).waitFor();
    expect(true, 'paid tuition shows "nothing left to pay"');
    await shot(page, 'already-paid');

    // Mobile layout
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByLabel('Student ID (MSSV)').fill('522H0002');
    await page.getByLabel('Student name').and(page.locator('[value="Võ Thị Diệu"]')).waitFor();
    await shot(page, 'mobile');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
  console.log(process.exitCode ? '\nE2E FAILED' : '\nE2E passed');
})();
