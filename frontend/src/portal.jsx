import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './app.css';
import { fetchMe } from './lib/api.js';
import { PORTALS } from './lib/constants.js';

const role = location.pathname.split('/')[2]; // the user's team: user | security | network | admin

(async function boot() {
  if (!PORTALS[role]) { location.href = '/'; return; }
  const me = await fetchMe();
  document.body.classList.add(`portal-${role}`);
  document.title = `${PORTALS[role].name} · ITSM`;
  createRoot(document.getElementById('root')).render(<App me={me} role={role} />);
})();
