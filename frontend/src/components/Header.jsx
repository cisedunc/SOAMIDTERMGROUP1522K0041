import { NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth';

export default function Header() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  return (
    <header className="topbar">
      <div className="topbar__inner">
        <NavLink to="/" className="brand" aria-label="iBanking – account">
          <span className="brand__mark" aria-hidden="true">i</span>
          <span className="brand__name">iBanking</span>
        </NavLink>
        <nav className="nav" aria-label="Main">
          <NavLink to="/" end>Account</NavLink>
          <NavLink to="/pay">Pay tuition</NavLink>
        </nav>
        <div className="topbar__user">
          <span className="topbar__name">{user.fullName}</span>
          <button
            type="button"
            className="link-button"
            onClick={() => {
              logout();
              navigate('/login');
            }}
          >
            Log out
          </button>
        </div>
      </div>
    </header>
  );
}
