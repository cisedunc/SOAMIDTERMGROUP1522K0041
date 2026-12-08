import { useEffect, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { api } from '../api';
import { dateTime, shortId, vnd } from '../format';
import { STATUS_LABEL, messageFor } from '../messages';

export default function Receipt() {
  const { id } = useParams();
  const { state } = useLocation();
  const [tx, setTx] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api('GET', `/payments/${id}`)
      .then(setTx)
      .catch((err) => setError(err.message));
  }, [id]);

  if (error) {
    return (
      <div className="pay">
        <p className="alert alert--error">{error}</p>
        <Link to="/" className="button button--ghost">
          Back to account
        </Link>
      </div>
    );
  }
  if (!tx) return <p className="loading">Loading receipt…</p>;

  const ok = tx.status === 'SUCCESS';
  const reason = state?.error || (tx.failureCode ? messageFor(tx.failureCode, { message: tx.failureMessage }) : '');

  return (
    <div className="pay">
      <article className={`slip slip--receipt ${ok ? 'is-paid' : 'is-unpaid'}`} aria-labelledby="receipt-title">
        <header className="slip__head">
          <div>
            <h1 id="receipt-title">{ok ? 'Tuition payment receipt' : 'Tuition payment transaction'}</h1>
            <p className="slip__sub">Ton Duc Thang University · paid via iBanking</p>
          </div>
          <dl className="slip__meta">
            <div>
              <dt>Transaction no.</dt>
              <dd>{shortId(tx.id)}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{STATUS_LABEL[tx.status]}</dd>
            </div>
          </dl>
        </header>

        <div
          className={`stamp ${ok ? 'stamp--paid' : 'stamp--void'} ${state?.justPaid ? 'stamp--animate' : ''}`}
          aria-hidden="true"
        >
          <span>{ok ? 'Paid' : STATUS_LABEL[tx.status]}</span>
          <small>{dateTime(tx.completedAt || tx.createdAt)}</small>
        </div>

        <dl className="receipt">
          <div>
            <dt>Student</dt>
            <dd>{tx.studentName}</dd>
          </div>
          <div>
            <dt>Student ID</dt>
            <dd>{tx.mssv}</dd>
          </div>
          <div>
            <dt>Semester</dt>
            <dd>{tx.semester}</dd>
          </div>
          <div>
            <dt>Created</dt>
            <dd>{dateTime(tx.createdAt)}</dd>
          </div>
          <div>
            <dt>Completed</dt>
            <dd>{dateTime(tx.completedAt)}</dd>
          </div>
          <div className="receipt__amount">
            <dt>Amount</dt>
            <dd>{vnd(tx.amount)}</dd>
          </div>
          {ok && state?.balanceAfter !== undefined && (
            <div>
              <dt>Remaining balance</dt>
              <dd>{vnd(state.balanceAfter)}</dd>
            </div>
          )}
          <div className="receipt__id">
            <dt>Full transaction ID</dt>
            <dd>{tx.id}</dd>
          </div>
        </dl>

        {ok && <p className="alert alert--info">A confirmation email has been sent to your inbox.</p>}
        {state?.message && tx.status === 'PROCESSING' && <p className="alert alert--info">{state.message}</p>}
        {!ok && reason && <p className="alert alert--error">{reason}</p>}
        {!ok && !reason && tx.status === 'PENDING_OTP' && (
          <p className="alert alert--info">This transaction is waiting for its OTP.</p>
        )}

        <footer className="slip__foot slip__foot--end">
          <Link to="/" className="button button--ghost">
            Back to account
          </Link>
          <Link to="/pay" className="button button--primary">
            {ok ? 'Pay another tuition fee' : 'Try again'}
          </Link>
        </footer>
      </article>
    </div>
  );
}
