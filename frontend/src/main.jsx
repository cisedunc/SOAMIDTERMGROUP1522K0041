import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import '@fontsource/be-vietnam-pro/vietnamese-400.css';
import '@fontsource/be-vietnam-pro/vietnamese-500.css';
import '@fontsource/be-vietnam-pro/vietnamese-600.css';
import '@fontsource/be-vietnam-pro/vietnamese-700.css';
import '@fontsource/be-vietnam-pro/latin-400.css';
import '@fontsource/be-vietnam-pro/latin-500.css';
import '@fontsource/be-vietnam-pro/latin-600.css';
import '@fontsource/be-vietnam-pro/latin-700.css';
import './styles.css';
import { AuthProvider, useAuth } from './auth';
import Header from './components/Header';
import Login from './pages/Login';
import Home from './pages/Home';
import Pay from './pages/Pay';
import Receipt from './pages/Receipt';

function Protected({ children }) {
  const { user, ready } = useAuth();
  if (!ready) return <p className="loading">Loading…</p>;
  if (!user) return <Navigate to="/login" replace />;
  return (
    <>
      <Header />
      <main className="main">{children}</main>
    </>
  );
}

function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/" element={<Protected><Home /></Protected>} />
      <Route path="/pay" element={<Protected><Pay /></Protected>} />
      <Route path="/payments/:id" element={<Protected><Receipt /></Protected>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        <App />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
