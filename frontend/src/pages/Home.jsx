import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';
import { dateTime, vnd } from '../format';
import { STATUS_LABEL } from '../messages';

export default function Home() {
  const { user, refresh } = useAuth();
  const [history, setHistory] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    refresh().catch(() => {});
    api('GET', '/payments?limit=50')
      .then((r) => setHistory(r.items))
      .catch((err) => setError(err.message));
  }, [refresh]);

  return (
    <div className="home">
      <section className="account" aria-labelledby="account-title">
        <h1 id="account-title" className="account__greeting">Hello, {user.fullName}</h1>
        <p className="account__balance-label">Available balance</p>
        <p className="account__balance">{vnd(user.availableBalance ?? user.balance)}</p>
        {user.held > 0 && (
          <p className="muted">
            {vnd(user.balance)} on the account · {vnd(user.held)} held for payments waiting for their OTP
          </p>
        )}
        <dl className="details">
          <div>
            <dt>Phone</dt>
            <dd>{user.phone}</dd>
          </div>
          <div>
            <dt>Email</dt>
            <dd>{user.email}</dd>
          </div>
          <div>
            <dt>Username</dt>
            <dd>{user.username}</dd>
          </div>
        </dl>
        <Link to="/pay" className="button button--primary">
          Pay tuition
        </Link>
      </section>

      <section className="history" aria-labelledby="history-title">
        <h2 id="history-title">Transaction history</h2>
        {error && <p className="alert alert--error">{error}</p>}
        {history === null && !error && <p className="muted">Loading…</p>}
        {history?.length === 0 && (
          <div className="empty">
            <p>No transactions yet.</p>
            <Link to="/pay" className="button button--ghost">
              Make your first tuition payment
            </Link>
          </div>
        )}
        {history?.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Student</th>
                <th scope="col" className="num">
                  Amount
                </th>
                <th scope="col">Status</th>
              </tr>
            </thead>
            <tbody>
              {history.map((t) => (
                <tr key={t.id}>
                  <td>
                    <Link to={`/payments/${t.id}`}>{dateTime(t.createdAt)}</Link>
                  </td>
                  <td>
                    {t.studentName}
                    <span className="muted"> · {t.mssv}</span>
                  </td>
                  <td className="num">{vnd(t.amount)}</td>
                  <td>
                    <span className={`status status--${t.status.toLowerCase()}`}>{STATUS_LABEL[t.status]}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
