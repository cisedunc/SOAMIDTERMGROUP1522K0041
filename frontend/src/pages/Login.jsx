import { useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth';

export default function Login() {
  const { user, login } = useAuth();
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (user) return <Navigate to="/" replace />;

  async function submit(e) {
    e.preventDefault();
    setError('');
    if (!username.trim() || !password) {
      setError('Enter your username and password.');
      return;
    }
    setBusy(true);
    try {
      await login(username.trim(), password);
      navigate('/');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <div className="login__intro">
        <p className="brand brand--large">
          <span className="brand__mark" aria-hidden="true">i</span>
          <span className="brand__name">iBanking</span>
        </p>
        <h1 className="login__title">Pay Ton Duc Thang University tuition straight from your account.</h1>
        <p className="login__lede">
          Look up any student ID, confirm with a one-time code sent to your email, and get a receipt as soon as
          the payment goes through. You can pay for yourself or for another student.
        </p>
      </div>

      <form className="login__form" onSubmit={submit} noValidate>
        <h2>Log in</h2>
        <label className="field">
          <span className="field__label">Username</span>
          <input
            className="input"
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoFocus
          />
        </label>
        <label className="field">
          <span className="field__label">Password</span>
          <input
            className="input"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {error && (
          <p className="alert alert--error" role="alert">
            {error}
          </p>
        )}
        <button className="button button--primary button--block" disabled={busy}>
          {busy ? 'Logging in…' : 'Log in'}
        </button>
        <p className="hint">Demo accounts: an, binh, chau. Password: 123456</p>
      </form>
    </div>
  );
}
