// Portal shell: top bar with the team's navigation, and the hash routes.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { SecretDialog, Toasts } from './components/toasts.jsx';
import { ErrorBoundary, Pending } from './components/ui.jsx';
import { PORTALS } from './lib/constants.js';
import { initials } from './lib/format.js';
import { Session } from './lib/hooks.js';
import { go, useHashPath } from './lib/router.js';
import { Audit, IdpForm, Idps, Roles, Users } from './views/Admin.jsx';
import { Article, ArticleForm, KnowledgeList } from './views/Knowledge.jsx';
import { Catalogue, NewTicket, NewTicketForm } from './views/NewTicket.jsx';
import { SupportAdmin, SupportChat, SupportProductForm, SupportProducts } from './views/Support.jsx';
import { TemplateAssistant, TemplateForm, TemplateList } from './views/Templates.jsx';
import TicketDetail from './views/TicketDetail.jsx';
import { Queue, TicketList } from './views/Tickets.jsx';

const ROUTES = [
  [/^new$/, () => <NewTicket />],
  [/^new\/request$/, () => <Catalogue />],
  [/^new\/request\/([a-z0-9-]+)$/, (m) => <NewTicketForm type="request" templateKey={m[1]} />],
  [/^new\/(incident|change)$/, (m) => <NewTicketForm type={m[1]} />],
  [/^(new\/)?support$/, (m, role) => (role === 'admin' ? <SupportAdmin /> : <SupportProducts />)],
  [/^(?:new\/)?support\/([a-z][a-z0-9-]+)$/, (m, role) => (role === 'admin' ? <SupportProductForm pkey={m[1]} /> : <SupportChat pkey={m[1]} />)],
  [/^(mine|all)$/, (m) => <TicketList which={m[1]} />],
  [/^queue$/, () => <Queue />],
  [/^ticket\/(incident|request|change|support)\/(\d+)$/, (m) => <TicketDetail type={m[1]} id={+m[2]} />],
  [/^kb$/, () => <KnowledgeList />],
  [/^kb\/new$/, () => <ArticleForm />],
  [/^kb\/(\d+)$/, (m) => <Article id={+m[1]} />],
  [/^kb\/(\d+)\/edit$/, (m) => <ArticleForm id={+m[1]} />],
  [/^users$/, () => <Users />],
  [/^roles$/, () => <Roles />],
  [/^idp$/, () => <Idps />],
  [/^idp\/(new|[a-z][a-z0-9-]+)$/, (m) => <IdpForm id={m[1]} />],
  [/^templates$/, () => <TemplateList />],
  [/^templates\/assistant$/, () => <TemplateAssistant />],
  [/^templates\/(new|[a-z][a-z0-9-]+)$/, (m) => <TemplateForm tkey={m[1]} />],
  [/^audit$/, () => <Audit />],
];

export default function App({ me, role }) {
  const can = useCallback((perm) => me.permissions.includes(perm), [me]);
  const staff = can('ticket.view_all');
  const portal = useMemo(() => {
    const base = PORTALS[role];
    const nav = base.nav.filter(([, , perm]) => !perm || can(perm));
    const home = nav.some(([r]) => r === base.home) || !nav.length ? base.home : nav[0][0];
    return { ...base, nav, home };
  }, [role, can]);

  const [nonce, setNonce] = useState(0);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  const session = useMemo(() => ({ me, role, staff, can, refresh }), [me, role, staff, can, refresh]);

  const path = useHashPath() || portal.home;
  const head = path.split('/')[0];
  const blocked = head === 'new' && !can('ticket.create');
  const match = blocked ? null : ROUTES.map(([re, view]) => [path.match(re), view]).find(([m]) => m);

  useEffect(() => { if (!match) go(portal.home); }, [match, portal.home]);
  useEffect(() => { window.scrollTo(0, 0); }, [path]);

  const top = head === 'ticket' ? (staff ? 'all' : 'mine') : head;
  const logout = async () => { await fetch('/auth/logout', { method: 'POST' }); location.href = '/login'; };

  return (
    <Session.Provider value={session}>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand"><div className="brand-mark">IT</div><div><span>{portal.name}</span><small>IT Service Management</small></div></div>
          <nav className="tabs">
            {portal.nav.map(([r, l]) => <a key={r} href={`#/${r}`} className={r === top ? 'active' : ''}>{l}</a>)}
          </nav>
          <div className="userbox">
            <div className="small" style={{ textAlign: 'right' }}><div>{me.name}</div><div className="muted">{me.role_name}</div></div>
            <div className="avatar">{initials(me.name)}</div>
            <button className="btn small" onClick={logout}>Sign out</button>
          </div>
        </div>
      </header>
      <main id="main">
        <ErrorBoundary key={`${path}#${nonce}`}>
          {match ? match[1](match[0], role) : <Pending />}
        </ErrorBoundary>
      </main>
      <Toasts />
      <SecretDialog />
    </Session.Provider>
  );
}
