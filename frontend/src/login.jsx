import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './app.css';

const ICONS = { entra: '⊞', google: 'G', okta: 'O', oidc: '⇥' };
const PORTAL_INFO = [
  ['#2456d3', 'Employees raise and track incidents, requests and changes'],
  ['#b4410f', 'Security reviews and approves every ticket'],
  ['#0d7468', 'Network implements approved work'],
  ['#5b3fb8', 'Admins manage access, sign-in and request forms'],
];

function Login() {
  const [providers, setProviders] = useState([]);
  const [error, setError] = useState(() => new URLSearchParams(location.search).get('error') || '');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch('/auth/providers').then((r) => (r.ok ? r.json() : [])).then(setProviders).catch(() => {});
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const res = await fetch('/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(Object.fromEntries(new FormData(e.target))),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || 'Sign-in failed');
      location.href = data.portal;
    } catch (ex) {
      setError(ex.message); setBusy(false);
    }
  };

  return (
    <div className="login-wrap">
      <div className="card login-card"><div className="card-body">
        <div className="brand"><div className="brand-mark">IT</div><div>IT Service Management<small>Sign in to your portal</small></div></div>
        {providers.length > 0 && <>
          <div className="grid" style={{ gap: 8, marginBottom: 6 }}>
            {providers.map((p) => (
              <a key={p.id} className="btn" style={{ justifyContent: 'center' }} href={`/auth/oidc/${encodeURIComponent(p.id)}/login`}>
                {`${ICONS[p.kind] || '⇥'}  Sign in with ${p.name}`}
              </a>
            ))}
          </div>
          <div className="muted small" style={{ textAlign: 'center', margin: '10px 0' }}>or sign in with an ITSM account</div>
        </>}
        <form className="form" onSubmit={submit}>
          <label>Username <input name="username" autoComplete="username" required /></label>
          <label>Password <input name="password" type="password" autoComplete="current-password" required /></label>
          <div className="error-msg" role="alert">{error}</div>
          <button className="btn primary" type="submit" disabled={busy} style={{ justifyContent: 'center' }}>Sign in</button>
        </form>
        <div className="portals">
          {PORTAL_INFO.map(([c, t]) => <div key={c}><span className="sw" style={{ background: c }} />{t}</div>)}
        </div>
      </div></div>
    </div>
  );
}

createRoot(document.getElementById('root')).render(<Login />);
