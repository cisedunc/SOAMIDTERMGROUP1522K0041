const fs = require('fs');

const API = process.env.API_URL || 'http://localhost:8080/api';
const MAILPIT = process.env.MAILPIT_URL || 'http://localhost:8025';
const OTP_LOG = process.env.OTP_LOG; // local runs with MAIL_MODE=log: path of the notification-service log

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(API + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

async function login(username, password = '123456') {
  const r = await api('POST', '/auth/login', { body: { username, password } });
  if (r.status !== 200) throw new Error(`login ${username}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.accessToken;
}

/** Latest OTP emailed for a transaction (Mailpit API, or the notification log). */
async function otpFor(txId, { after } = {}) {
  for (let i = 0; i < 30; i++) {
    let text = null;
    if (OTP_LOG) {
      const lines = fs.readFileSync(OTP_LOG, 'utf8').split('\n').filter((l) => l.includes(txId) && l.includes('OTP code'));
      if (lines.length) text = JSON.parse(lines.at(-1)).text;
    } else {
      const s = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`"${txId}"`)}`).then((r) => r.json());
      const msg = s.messages?.find((m) => m.Subject.includes('OTP')); // newest first
      if (msg) text = (await fetch(`${MAILPIT}/api/v1/message/${msg.ID}`).then((r) => r.json())).Text;
    }
    const code = text?.match(/OTP code: (\d{6})/)?.[1];
    if (code && code !== after) return code;
    await sleep(150);
  }
  throw new Error(`No (new) OTP email for ${txId}`);
}

module.exports = { api, login, otpFor, sleep };
