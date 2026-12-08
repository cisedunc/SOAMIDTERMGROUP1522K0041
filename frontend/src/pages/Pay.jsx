import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { dateOnly, dateTime, shortId, vnd } from '../format';

const MSSV_RE = /^[0-9A-Z]{8,10}$/;
const RESEND_COOLDOWN_MS = 30_000;
// Errors after which this transaction can no longer continue: show its receipt instead.
const TERMINAL = new Set([
  'OTP_ATTEMPTS_EXCEEDED',
  'INSUFFICIENT_BALANCE',
  'TUITION_ALREADY_PAID',
  'TUITION_BEING_PROCESSED',
  'TUITION_NOT_LOCKED',
  'TRANSACTION_ALREADY_PROCESSED',
]);

const newKey = () =>
  globalThis.crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

function useNow(active) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const mmss = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export default function Pay() {
  const { user, refresh } = useAuth();
  const navigate = useNavigate();

  const [mssv, setMssv] = useState('');
  const [lookup, setLookup] = useState({ state: 'idle' });
  const [terms, setTerms] = useState(false);
  const [step, setStep] = useState('form'); // form | otp
  const [tx, setTx] = useState(null);
  const [otp, setOtp] = useState('');
  const [error, setError] = useState('');
  const [otpError, setOtpError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const idemKey = useRef(newKey());
  const otpRef = useRef(null);
  const now = useNow(step === 'otp');

  useEffect(() => {
    refresh().catch(() => {});
  }, [refresh]);

  // Look the student up automatically once the MSSV looks complete
  useEffect(() => {
    if (step !== 'form') return undefined;
    const code = mssv.trim().toUpperCase();
    if (!MSSV_RE.test(code)) {
      setLookup({ state: 'idle' });
      return undefined;
    }
    let cancelled = false;
    setLookup({ state: 'loading' });
    const t = setTimeout(() => {
      api('GET', `/tuitions/${encodeURIComponent(code)}`)
        .then((data) => !cancelled && setLookup({ state: 'found', data }))
        .catch((err) => !cancelled && setLookup({ state: 'error', message: err.message }));
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [mssv, step]);

  useEffect(() => {
    if (step === 'otp') otpRef.current?.focus();
  }, [step]);

  const info = lookup.state === 'found' ? lookup.data : null;
  const fee = info?.outstanding || null;
  const amount = fee?.amount ?? null;
  const available = user.availableBalance ?? user.balance;
  const enough = amount !== null && available >= amount;

  // Why the confirm button is disabled, in the order the user should fix things
  let blocker = '';
  if (!MSSV_RE.test(mssv.trim().toUpperCase())) blocker = 'Enter the student ID of the student you are paying for.';
  else if (lookup.state === 'loading') blocker = 'Looking up tuition…';
  else if (lookup.state === 'error' || (info && (!fee || !info.payable)))
    blocker = 'Check the tuition details in section b.'; // the details are shown next to the student ID field
  else if (info && !enough) blocker = 'Your available balance is not enough for this tuition fee.';
  else if (!terms) blocker = 'Read and accept the terms to continue.';
  const canConfirm = !blocker && !!fee && !busy;

  async function createTransaction() {
    setError('');
    setBusy(true);
    try {
      const res = await api('POST', '/payments', {
        body: { mssv: info.mssv, acceptTerms: true },
        headers: { 'Idempotency-Key': idemKey.current },
      });
      // A replayed request (same Idempotency-Key) may return a payment that has already ended
      if (res.transaction.status !== 'PENDING_OTP') {
        navigate(`/payments/${res.transaction.id}`);
        return;
      }
      setTx(res.transaction);
      setStep('otp');
      setCooldownUntil(Date.now() + RESEND_COOLDOWN_MS);
      refresh().catch(() => {}); // the amount is now held: available balance drops
    } catch (err) {
      setError(err.message);
      idemKey.current = newKey();
      refresh().catch(() => {});
    } finally {
      setBusy(false);
    }
  }

  async function confirm(e) {
    e.preventDefault();
    setOtpError('');
    setNotice('');
    if (!/^\d{6}$/.test(otp)) {
      setOtpError('The OTP has 6 digits.');
      return;
    }
    setBusy(true);
    try {
      const res = await api('POST', `/payments/${tx.id}/confirm`, { body: { otp } });
      await refresh().catch(() => {});
      if (res.pending) {
        // 202: the outcome is not known yet; recovery finishes it, the receipt shows the final status
        navigate(`/payments/${tx.id}`, { state: { message: res.message } });
        return;
      }
      navigate(`/payments/${tx.id}`, { state: { justPaid: true, balanceAfter: res.balanceAfter } });
    } catch (err) {
      if (TERMINAL.has(err.code)) {
        await refresh().catch(() => {});
        navigate(`/payments/${tx.id}`, { state: { error: err.message } });
        return;
      }
      setOtpError(err.message);
      setOtp('');
      otpRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  async function resend() {
    setOtpError('');
    setNotice('');
    try {
      const res = await api('POST', `/payments/${tx.id}/otp/resend`);
      setTx(res.transaction);
      setOtp('');
      setCooldownUntil(Date.now() + RESEND_COOLDOWN_MS);
      setNotice(`A new code was sent to ${res.otpSentTo}. The previous code no longer works.`);
      otpRef.current?.focus();
    } catch (err) {
      if (TERMINAL.has(err.code)) navigate(`/payments/${tx.id}`, { state: { error: err.message } });
      else setOtpError(err.message);
    }
  }

  async function cancel() {
    try {
      await api('POST', `/payments/${tx.id}/cancel`);
    } catch {
      /* already finished: the receipt shows the real status */
    }
    await refresh().catch(() => {}); // the held amount is available again
    navigate(`/payments/${tx.id}`);
  }

  const locked = step === 'otp';
  const otpLeft = tx?.otpExpiresAt ? new Date(tx.otpExpiresAt).getTime() - now : 0;
  const resendIn = cooldownUntil - now;

  return (
    <div className="pay">
      <article className="slip" aria-labelledby="slip-title">
        <header className="slip__head">
          <div>
            <h1 id="slip-title">Tuition payment slip</h1>
            <p className="slip__sub">Ton Duc Thang University · paid via iBanking</p>
          </div>
          <dl className="slip__meta">
            <div>
              <dt>Date</dt>
              <dd>{dateOnly(new Date())}</dd>
            </div>
            <div>
              <dt>Transaction no.</dt>
              <dd>{tx ? shortId(tx.id) : '—'}</dd>
            </div>
          </dl>
        </header>

        <section className="slip__section" aria-labelledby="sec-a">
          <h2 id="sec-a">
            <span className="slip__letter">a.</span> Payer
          </h2>
          <div className="slip__grid">
            <ReadOnly label="Full name" value={user.fullName} />
            <ReadOnly label="Phone" value={user.phone} />
            <ReadOnly label="Email" value={user.email} wide />
          </div>
          <p className="slip__note">Taken from the account you are logged in with; it cannot be edited.</p>
        </section>

        <section className="slip__section" aria-labelledby="sec-b">
          <h2 id="sec-b">
            <span className="slip__letter">b.</span> Tuition details
          </h2>
          <div className="slip__grid">
            <label className="field">
              <span className="field__label">Student ID (MSSV)</span>
              <input
                className="input input--mssv"
                value={mssv}
                onChange={(e) => setMssv(e.target.value.toUpperCase().replace(/\s/g, ''))}
                placeholder="e.g. 522H0001"
                maxLength={10}
                readOnly={locked}
                autoFocus
                aria-describedby="mssv-status"
              />
            </label>
            <ReadOnly label="Student name" value={info?.studentName} />
            <ReadOnly label="Semester" value={fee?.semester} />
            <ReadOnly label="Tuition due" value={amount !== null ? vnd(amount) : ''} />
          </div>
          <p id="mssv-status" className="slip__note" aria-live="polite">
            {lookup.state === 'loading' && 'Looking up…'}
            {lookup.state === 'error' && <span className="text-error">{lookup.message}</span>}
            {info && !fee && <span className="text-error">This student has no tuition left to pay.</span>}
            {info && fee && !info.payable && (
              <span className="text-error">This tuition fee is being paid in another transaction.</span>
            )}
            {lookup.state === 'idle' && 'Enter a student ID and the outstanding tuition is looked up automatically.'}
            {info && fee && info.payable && 'The full tuition fee is paid in one go; partial payments are not possible.'}
          </p>
        </section>

        <section className="slip__section" aria-labelledby="sec-c">
          <h2 id="sec-c">
            <span className="slip__letter">c.</span> Payment details
          </h2>
          <div className="slip__totals">
            <div>
              <span className="field__label">Available balance</span>
              <span className={`slip__figure ${amount !== null && !enough && !locked ? 'text-error' : ''}`}>
                {vnd(available)}
              </span>
              {user.held > 0 && (
                <span className="slip__note">
                  {vnd(user.balance)} on the account, {vnd(user.held)} held for payments waiting for their OTP
                </span>
              )}
            </div>
            <div>
              <span className="field__label">Amount to pay</span>
              <span className="slip__figure slip__figure--due">{amount !== null ? vnd(amount) : '—'}</span>
            </div>
          </div>
          <div className="terms" tabIndex={0} aria-label="Payment terms">
            <p>Tuition payment terms</p>
            <ol>
              <li>Only the full tuition fee can be paid; partial payments are not supported.</li>
              <li>
                When you confirm, the tuition fee is reserved for you and the amount is held on your account until
                you enter the OTP. If you cancel, or do not finish within 10 minutes, both are released.
              </li>
              <li>The amount is taken from your account as soon as the payment succeeds and cannot be reversed.</li>
              <li>The OTP is sent to the payer's email, is valid for 5 minutes and works only once.</li>
              <li>Check the student ID and the student's name carefully before you confirm.</li>
            </ol>
          </div>
          <label className="check">
            <input type="checkbox" checked={terms} disabled={locked} onChange={(e) => setTerms(e.target.checked)} />
            <span>I have read and accept the terms above.</span>
          </label>
        </section>

        {step === 'form' && (
          <footer className="slip__foot">
            <p className="slip__blocker" aria-live="polite">
              {error ? <span className="text-error">{error}</span> : blocker}
            </p>
            <button type="button" className="button button--primary" disabled={!canConfirm} onClick={createTransaction}>
              {busy ? 'Creating transaction…' : 'Confirm transaction'}
            </button>
          </footer>
        )}

        {step === 'otp' && tx && (
          <form className="otp" onSubmit={confirm} aria-labelledby="otp-title">
            <h2 id="otp-title">Verify with your OTP</h2>
            <p className="alert alert--info">
              The tuition fee is reserved for you and {vnd(tx.amount)} is held on your account until{' '}
              {dateTime(tx.reservedUntil)}.
            </p>
            <p>
              A 6-digit code has been sent to <strong>{user.email}</strong>.{' '}
              {otpLeft > 0 ? (
                <>
                  It expires in <strong className="otp__timer">{mmss(otpLeft)}</strong> (at {dateTime(tx.otpExpiresAt)}).
                </>
              ) : (
                <strong className="text-error">The code has expired. Request a new one.</strong>
              )}
            </p>
            <label className="field">
              <span className="field__label">OTP</span>
              <input
                ref={otpRef}
                className="input input--otp"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\d{6}"
                maxLength={6}
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                aria-invalid={!!otpError}
              />
            </label>
            {otpError && (
              <p className="alert alert--error" role="alert">
                {otpError}
              </p>
            )}
            {notice && <p className="alert alert--info">{notice}</p>}
            <div className="otp__actions">
              <button className="button button--primary" disabled={busy || otp.length !== 6 || otpLeft <= 0}>
                {busy ? 'Paying…' : `Pay ${vnd(tx.amount)}`}
              </button>
              <button type="button" className="button button--ghost" onClick={resend} disabled={resendIn > 0}>
                {resendIn > 0 ? `Resend code (${Math.ceil(resendIn / 1000)} s)` : 'Resend code'}
              </button>
              <button type="button" className="link-button" onClick={cancel}>
                Cancel transaction
              </button>
            </div>
          </form>
        )}
      </article>
    </div>
  );
}

function ReadOnly({ label, value, wide }) {
  return (
    <label className={`field ${wide ? 'field--wide' : ''}`}>
      <span className="field__label">{label}</span>
      <input className="input input--readonly" value={value || ''} readOnly tabIndex={-1} placeholder="—" />
    </label>
  );
}
