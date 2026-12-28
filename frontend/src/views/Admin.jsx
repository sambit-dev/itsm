// Admin portal: users, roles (permission matrix), sign-in providers, audit log.
import { useEffect, useRef, useState } from 'react';
import { showSecret, toast } from '../components/toasts.jsx';
import { ActionButton, Dot, PageHead, Pending, SubmitButton } from '../components/ui.jsx';
import { api, formValues } from '../lib/api.js';
import { IDP_KINDS, TEAM_LABEL } from '../lib/constants.js';
import { ago, fmtDate, slug } from '../lib/format.js';
import { useAction, useAsync, useSession } from '../lib/hooks.js';
import { go } from '../lib/router.js';

let adminMeta;
const fetchAdminMeta = () => (adminMeta ||= api('admin/meta').catch((e) => { adminMeta = null; throw e; }));

const RoleOptions = ({ roles }) => roles.map((r) => <option key={r.key} value={r.key}>{r.name}</option>);

// ── Users ────────────────────────────────────────────────────────────────────

export function Users() {
  const { me } = useSession();
  const { data, error, reload } = useAsync(() => Promise.all([api('admin/users'), api('admin/roles')]));
  const [adding, setAdding] = useState(false);
  const formRef = useRef(null);
  const [busy, run] = useAction();
  useEffect(() => { if (adding) formRef.current?.username.focus(); }, [adding]);
  if (data === undefined) return <Pending error={error} />;
  const [users, roles] = data;

  const create = (e) => {
    e.preventDefault();
    run(async () => {
      const res = await api('admin/users', { method: 'POST', body: formValues(formRef.current) });
      formRef.current.reset(); setAdding(false); reload();
      showSecret(`Password for ${res.username}`, res.password, 'Shown only once. Ask them to keep it safe.');
    });
  };
  const changeRole = async (u, e) => {
    const sel = e.target;
    try {
      await api(`admin/users/${u.username}`, { method: 'PATCH', body: { role: sel.value } });
      toast(`${u.username} is now ${sel.selectedOptions[0].text}`);
    } catch (err) { toast(err.message, 'error'); }
    reload();
  };

  return <>
    <PageHead title="Users" sub="Accounts, their roles and how they sign in. Role changes apply within seconds.">
      <button className="btn primary" onClick={() => setAdding(true)}>Add user</button>
    </PageHead>
    <form className="card card-body form" ref={formRef} onSubmit={create} style={{ display: adding ? 'grid' : 'none', marginBottom: 16 }}>
      <div className="row">
        <label>Username <input name="username" required pattern="[a-z0-9][a-z0-9._@\-]{1,59}" placeholder="e.g. j.smith" /></label>
        <label>Full name <input name="name" required /></label>
      </div>
      <div className="row">
        <label>Email <span className="hint">optional</span><input name="email" type="email" /></label>
        <label>Role <select name="role" defaultValue="user"><RoleOptions roles={roles} /></select></label>
      </div>
      <div className="muted small">A password is generated and shown once. People who sign in with Microsoft Entra ID or another provider are created automatically instead.</div>
      <div className="actions"><SubmitButton busy={busy}>Create user</SubmitButton>
        <button className="btn" type="button" onClick={() => setAdding(false)}>Cancel</button></div>
    </form>
    <div className="card"><div className="table-wrap"><table>
      <thead><tr><th>User</th><th>Role</th><th>Signs in with</th><th>Last sign-in</th><th>Status</th><th></th></tr></thead>
      <tbody>
        {users.map((u) => (
          <tr key={u.username}>
            <td><div style={{ fontWeight: 600 }}>{u.name}</div>
              <div className="muted small">{u.username}{u.email && u.email !== u.username ? ` · ${u.email}` : ''}</div></td>
            <td><select value={u.role} onChange={(e) => changeRole(u, e)} style={{ width: 'auto' }}><RoleOptions roles={roles} /></select>
              <div className="muted small">{TEAM_LABEL[u.team] || ''}</div></td>
            <td>{u.auth_source === 'local' ? 'ITSM password' : <span className="tag">{u.auth_source}</span>}</td>
            <td className="muted">{u.last_login ? ago(u.last_login) : 'never'}</td>
            <td><Dot on={!u.disabled} />{u.disabled ? 'Disabled' : 'Active'}</td>
            <td className="actions" style={{ justifyContent: 'flex-end' }}>
              {u.auth_source === 'local' && <ActionButton className="btn small" onClick={async () => {
                if (!confirm(`Generate a new password for ${u.username}? The old one stops working.`)) return;
                const res = await api(`admin/users/${u.username}/reset-password`, { method: 'POST' });
                showSecret(`New password for ${u.username}`, res.password, 'Shown only once.');
              }}>Reset password</ActionButton>}
              {u.username !== me.username && <ActionButton className={`btn small ${u.disabled ? '' : 'danger'}`} onClick={async () => {
                const disable = !u.disabled;
                await api(`admin/users/${u.username}`, { method: 'PATCH', body: { disabled: disable } });
                toast(`${u.username} ${disable ? 'disabled' : 'enabled'}`);
                reload();
              }}>{u.disabled ? 'Enable' : 'Disable'}</ActionButton>}
            </td>
          </tr>
        ))}
      </tbody>
    </table></div></div>
  </>;
}

// ── Roles ────────────────────────────────────────────────────────────────────

export function Roles() {
  const { data, error, reload } = useAsync(() => Promise.all([api('admin/roles'), fetchAdminMeta()]));
  const [roles, setRoles] = useState(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const formRef = useRef(null);
  const [busy, run] = useAction();
  useEffect(() => { if (data) setRoles(data[0]); }, [data]);
  if (data === undefined || !roles) return <Pending error={error} />;
  const meta = data[1];
  const perms = Object.entries(meta.permissions);

  const create = (e) => {
    e.preventDefault();
    run(async () => {
      const d = formValues(formRef.current);
      await api('admin/roles', { method: 'POST', body: { key: d.key, name: d.name, team: d.team, description: d.description || '',
        permissions: [...formRef.current.querySelectorAll('input[name=perm]:checked')].map((c) => c.value) } });
      toast(`Role ${d.name} created`);
      formRef.current.reset(); setName(''); setKey(''); setKeyTouched(false); setAdding(false);
      reload();
    });
  };
  const toggle = async (r, p, checked) => {
    const permissions = checked ? [...r.permissions, p] : r.permissions.filter((x) => x !== p);
    setRoles((list) => list.map((x) => (x.key === r.key ? { ...x, permissions } : x)));
    try {
      await api(`admin/roles/${r.key}`, { method: 'PUT', body: { key: r.key, name: r.name, description: r.description, team: r.team, permissions } });
      toast(`${r.name}: ${checked ? 'granted' : 'removed'} ${p}`);
    } catch (err) {
      setRoles((list) => list.map((x) => (x.key === r.key ? r : x)));
      toast(err.message, 'error');
    }
  };

  return <>
    <PageHead title="Roles" sub="What each role may do. The team decides which portal its members use and which queue they work.">
      <button className="btn primary" onClick={() => setAdding(true)}>New role</button>
    </PageHead>
    <form className="card card-body form" ref={formRef} onSubmit={create} style={{ display: adding ? 'grid' : 'none', marginBottom: 16 }}>
      <div className="row">
        <label>Name <input name="name" required placeholder="e.g. Security lead" value={name} onChange={(e) => {
          setName(e.target.value);
          if (!keyTouched) setKey(slug(e.target.value, '-', 40));
        }} /></label>
        <label>Key <span className="hint">lowercase, used in mappings</span>
          <input name="key" required pattern="[a-z][a-z0-9\-]{1,39}" placeholder="security-lead" value={key}
            onChange={(e) => { setKey(e.target.value); setKeyTouched(true); }} /></label>
      </div>
      <div className="row">
        <label>Team <select name="team">{Object.entries(meta.teams).map(([k, d]) => (
          <option key={k} value={k}>{TEAM_LABEL[k]}: {d.split(':')[1] || d}</option>))}</select></label>
        <label>Description <input name="description" /></label>
      </div>
      <div className="grid cols-3" style={{ gap: 6 }}>
        {perms.map(([p, d]) => <label key={p} className="inline" title={d}><input type="checkbox" name="perm" value={p} /> {p}</label>)}
      </div>
      <div className="actions"><SubmitButton busy={busy}>Create role</SubmitButton>
        <button className="btn" type="button" onClick={() => setAdding(false)}>Cancel</button></div>
    </form>
    <div className="card"><div className="table-wrap"><table className="matrix">
      <thead><tr><th className="perm">Permission</th>
        {roles.map((r) => (
          <th key={r.key} className="c" title={r.description}>
            <div style={{ textTransform: 'none', color: 'var(--text)', fontSize: 13 }}>{r.name}</div>
            <div style={{ textTransform: 'none', fontWeight: 400 }}>{TEAM_LABEL[r.team]} · {r.users} user{r.users === 1 ? '' : 's'}</div>
            {r.builtin ? <span className="tag">built-in</span> : (
              <ActionButton className="btn small danger" style={{ marginTop: 4 }} onClick={async () => {
                if (!confirm(`Delete role ${r.key}?`)) return;
                await api(`admin/roles/${r.key}`, { method: 'DELETE' });
                toast('Role deleted'); reload();
              }}>Delete</ActionButton>)}
          </th>
        ))}
      </tr></thead>
      <tbody>
        {perms.map(([p, d]) => (
          <tr key={p}><th className="perm">{p}<small>{d}</small></th>
            {roles.map((r) => (
              <td key={r.key} className="c">
                <input type="checkbox" checked={r.permissions.includes(p)} aria-label={`${r.name}: ${p}`}
                  onChange={(e) => toggle(r, p, e.target.checked)} />
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table></div></div>
  </>;
}

// ── Sign-in providers ────────────────────────────────────────────────────────

export function Idps() {
  const { data, error } = useAsync(() => api('admin/idps'));
  if (data === undefined) return <Pending error={error} />;
  const { providers } = data;
  return <>
    <PageHead title="Sign-in providers" sub="Let people sign in with Microsoft Entra ID, Google, Okta or any OpenID Connect provider. ITSM passwords keep working alongside.">
      <a className="btn primary" href="#/idp/new">Add provider</a>
    </PageHead>
    {providers.length ? <div className="grid">{providers.map((p) => (
      <div key={p.id} className="card">
        <div className="card-head">
          <div><h2>{p.name}</h2><div className="muted small">{IDP_KINDS[p.kind]?.label || p.kind} · id <span className="mono">{p.id}</span></div></div>
          <div className="actions"><span><Dot on={p.enabled} />{p.enabled ? 'Enabled' : 'Disabled'}</span>
            <a className="btn small" href={`#/idp/${p.id}`}>Edit</a></div>
        </div>
        <div className="card-body"><dl className="fields">
          <dt>Discovery URL</dt><dd className="mono small">{p.discovery_url}</dd>
          <dt>Client ID</dt><dd className="mono small">{p.client_id}</dd>
          <dt>Redirect URI</dt><dd className="mono small">{p.redirect_uri}</dd>
          <dt>New users</dt><dd>{p.auto_provision ? <>Created automatically as <strong>{p.default_role}</strong>
            {p.allowed_domains.length ? ` (only ${p.allowed_domains.join(', ')})` : ''}</> : 'Must already exist'}</dd>
          <dt>Role mapping</dt><dd>{p.role_mappings.length ? <>{p.role_mappings.length} rule{p.role_mappings.length > 1 ? 's' : ''} on claim <span className="mono">{p.role_claim}</span></> : 'None'}</dd>
        </dl></div>
      </div>
    ))}</div> : <div className="card empty">No sign-in providers yet. Add Microsoft Entra ID to let people use their work account.</div>}
  </>;
}

function discoveryFor(kind, v) {
  if (kind === 'entra') return v ? `https://login.microsoftonline.com/${v}/v2.0/.well-known/openid-configuration` : '';
  if (kind === 'google') return 'https://accounts.google.com/.well-known/openid-configuration';
  if (kind === 'okta') return v ? `https://${v.replace(/^https?:\/\//, '').replace(/\/$/, '')}/.well-known/openid-configuration` : '';
  return v;
}

const NEW_IDP = { id: 'entra', name: 'Microsoft Entra ID', kind: 'entra', discovery_url: '', client_id: '', scopes: 'openid profile email',
  enabled: true, auto_provision: true, default_role: 'user', allowed_domains: [], role_claim: 'groups', role_mappings: [] };

export function IdpForm({ id }) {
  const isNew = id === 'new';
  const { data, error } = useAsync(() => Promise.all([api('admin/roles'), isNew ? null : api('admin/idps')]), [id]);
  if (data === undefined) return <Pending error={error} />;
  const [roles, list] = data;
  const p = isNew ? NEW_IDP : list.providers.find((x) => x.id === id);
  if (!p) return <div className="card empty">Provider not found</div>;
  return <IdpEditor p={p} isNew={isNew} roles={roles} />;
}

let mapId = 0;
function IdpEditor({ p, isNew, roles }) {
  const [v, setV] = useState(() => ({
    kind: p.kind, name: p.name, id: p.id, client_id: p.client_id, client_secret: '', scopes: p.scopes,
    tenant: p.kind === 'entra' ? (p.discovery_url.match(/microsoftonline\.com\/([^/]+)\//) || [])[1] || '' : '',
    okta_domain: p.kind === 'okta' ? (p.discovery_url.match(/^https?:\/\/([^/]+)/) || [])[1] || '' : '',
    discovery: p.kind === 'oidc' ? p.discovery_url : '',
    auto_provision: p.auto_provision, default_role: p.default_role, allowed_domains: p.allowed_domains.join(', '),
    role_claim: p.role_claim, enabled: p.enabled,
  }));
  const [maps, setMaps] = useState(() => p.role_mappings.map((m) => ({ ...m, _id: mapId++ })));
  const [busy, run] = useAction();
  const set = (k) => (e) => setV((s) => ({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const discovery = discoveryFor(v.kind, { entra: v.tenant.trim(), okta: v.okta_domain.trim(), oidc: v.discovery.trim(), google: '' }[v.kind]);
  const show = (kind) => ({ display: v.kind === kind ? undefined : 'none' });

  const changeKind = (e) => {
    const kind = e.target.value;
    setV((s) => (isNew ? { ...s, kind, name: IDP_KINDS[kind].label, id: kind === 'oidc' ? 'sso' : kind, role_claim: IDP_KINDS[kind].claim } : { ...s, kind }));
  };
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const body = {
        id: v.id.trim(), name: v.name.trim(), kind: v.kind, discovery_url: discovery,
        client_id: v.client_id.trim(), client_secret: v.client_secret || null, scopes: v.scopes.trim(),
        enabled: v.enabled, auto_provision: v.auto_provision, default_role: v.default_role,
        allowed_domains: v.allowed_domains.split(',').map((d) => d.trim()).filter(Boolean),
        role_claim: v.role_claim.trim() || 'groups',
        role_mappings: maps.map((m) => ({ value: m.value.trim(), role: m.role })).filter((m) => m.value),
      };
      if (!body.discovery_url) throw new Error(v.kind === 'entra' ? 'Enter the tenant ID' : 'Enter the discovery URL');
      await api(isNew ? 'admin/idps' : `admin/idps/${p.id}`, { method: isNew ? 'POST' : 'PUT', body });
      toast(`${body.name} saved`); go('idp');
    });
  };

  return <>
    <PageHead back="idp" backLabel="Sign-in providers" title={isNew ? 'Add sign-in provider' : `Edit ${p.name}`} />
    <div className="split">
      <form className="card card-body form" onSubmit={submit}>
        <div className="row">
          <label>Provider <select value={v.kind} onChange={changeKind} disabled={!isNew}>
            {Object.entries(IDP_KINDS).map(([k, c]) => <option key={k} value={k}>{c.label}</option>)}</select></label>
          <label>Button label <input required value={v.name} onChange={set('name')} /></label>
        </div>
        <label>Id <span className="hint">lowercase; part of the redirect URI</span>
          <input required pattern="[a-z][a-z0-9\-]{1,30}" value={v.id} onChange={set('id')} readOnly={!isNew} /></label>
        <label style={show('entra')}>Directory (tenant) ID <span className="hint">Entra admin centre → Overview</span>
          <input value={v.tenant} onChange={set('tenant')} placeholder="00000000-0000-0000-0000-000000000000" /></label>
        <label style={show('okta')}>Okta domain <input value={v.okta_domain} onChange={set('okta_domain')} placeholder="yourorg.okta.com" /></label>
        <label style={show('oidc')}>Discovery URL <span className="hint">…/.well-known/openid-configuration</span>
          <input value={v.discovery} onChange={set('discovery')} /></label>
        <div className="muted small mono">{discovery ? `Discovery: ${discovery}` : ''}</div>
        <div className="row">
          <label>Client (application) ID <input required value={v.client_id} onChange={set('client_id')} /></label>
          <label>Client secret <span className="hint">{isNew ? '' : 'leave empty to keep the current one'}</span>
            <input type="password" autoComplete="new-password" required={isNew} value={v.client_secret} onChange={set('client_secret')} /></label>
        </div>
        <label>Scopes <input value={v.scopes} onChange={set('scopes')} /></label>
        <h3 style={{ marginTop: 6 }}>Accounts and roles</h3>
        <label className="inline"><input type="checkbox" checked={v.auto_provision} onChange={set('auto_provision')} /> Create an ITSM account the first time someone signs in</label>
        <div className="row">
          <label>Role for new accounts <select value={v.default_role} onChange={set('default_role')}><RoleOptions roles={roles} /></select></label>
          <label>Allowed email domains <span className="hint">comma separated; empty = any</span>
            <input value={v.allowed_domains} onChange={set('allowed_domains')} placeholder="dge.gov.ae" /></label>
        </div>
        <label>Role claim <span className="hint">Entra: &quot;groups&quot; (group object IDs) or &quot;roles&quot; (app roles)</span>
          <input value={v.role_claim} onChange={set('role_claim')} /></label>
        <div>
          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>Role mapping <span className="hint" style={{ fontWeight: 400, color: 'var(--muted)' }}>first match wins; applied at every sign-in</span></div>
          <div className="grid" style={{ gap: 6 }}>
            {maps.map((m) => (
              <div key={m._id} className="mapping-row">
                <input placeholder="claim value, e.g. group object ID" value={m.value}
                  onChange={(e) => setMaps((l) => l.map((x) => (x._id === m._id ? { ...x, value: e.target.value } : x)))} />
                <select value={m.role} onChange={(e) => setMaps((l) => l.map((x) => (x._id === m._id ? { ...x, role: e.target.value } : x)))}>
                  <RoleOptions roles={roles} /></select>
                <button className="btn small" type="button" onClick={() => setMaps((l) => l.filter((x) => x._id !== m._id))}>Remove</button>
              </div>
            ))}
          </div>
          <button className="btn small" type="button" style={{ marginTop: 6 }}
            onClick={() => setMaps((l) => [...l, { value: '', role: 'security', _id: mapId++ }])}>Add mapping</button>
        </div>
        <label className="inline"><input type="checkbox" checked={v.enabled} onChange={set('enabled')} /> Show this provider on the sign-in page</label>
        <div className="actions">
          <SubmitButton busy={busy}>{isNew ? 'Add provider' : 'Save changes'}</SubmitButton>
          <ActionButton onClick={async () => {
            const r = await api('admin/idps/test', { method: 'POST', body: { discovery_url: discovery } });
            if (r.ok) toast(`Reachable. Issuer: ${r.issuer}`); else toast(`Not reachable: ${r.error}`, 'error');
          }}>Test discovery</ActionButton>
          {!isNew && <ActionButton className="btn danger" onClick={async () => {
            if (!confirm(`Delete ${p.name}?`)) return;
            await api(`admin/idps/${p.id}`, { method: 'DELETE' }); toast('Provider deleted'); go('idp');
          }}>Delete</ActionButton>}
        </div>
      </form>
      <aside className="grid">
        <div className="card"><div className="card-head"><h3>Redirect URI</h3></div><div className="card-body form">
          <div className="secret-box small">{`${location.origin}/auth/oidc/${v.id || '<id>'}/callback`}</div>
          <div className="muted small">Register this in the provider&apos;s app registration (Entra: Authentication → Web → Redirect URIs).</div>
        </div></div>
        <div className="card" style={show('entra')}><div className="card-head"><h3>Microsoft Entra ID setup</h3></div>
          <div className="card-body small prose">{`1. Entra admin centre → App registrations → New registration.
2. Redirect URI: platform "Web", value from above.
3. Certificates & secrets → New client secret; paste it here.
4. Token configuration → Add groups claim (Security groups → Group ID) to map groups to roles.
5. Copy the Application (client) ID and Directory (tenant) ID here.`}</div></div>
      </aside>
    </div>
  </>;
}

// ── Audit log ────────────────────────────────────────────────────────────────

export function Audit() {
  const { data: rows, error } = useAsync(() => api('admin/audit?limit=300'));
  if (rows === undefined) return <Pending error={error} />;
  return <>
    <PageHead title="Audit log" sub="Every change to users, roles and sign-in providers." />
    <div className="card"><div className="table-wrap"><table>
      <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Details</th></tr></thead>
      <tbody>
        {rows.length ? rows.map((r, i) => (
          <tr key={r.id ?? i}>
            <td className="muted" title={fmtDate(r.at)}>{ago(r.at)}</td><td>{r.actor}</td><td className="mono small">{r.action}</td>
            <td>{r.target || ''}</td>
            <td className="mono small muted" style={{ maxWidth: 420, wordBreak: 'break-word' }}>{Object.keys(r.detail || {}).length ? JSON.stringify(r.detail) : ''}</td>
          </tr>
        )) : <tr><td colSpan={5} className="empty">No admin changes yet.</td></tr>}
      </tbody>
    </table></div></div>
  </>;
}
