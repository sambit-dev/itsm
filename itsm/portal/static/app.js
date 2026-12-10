// ITSM portal front end: one script for the user, security and network portals.
'use strict';

const ROLE = location.pathname.split('/')[2];          // the user's team: user | security | network | admin
let ME = null;                                         // /auth/me: name, role, team, permissions
let STAFF = false;                                     // may see every ticket
const can = (perm) => !!ME?.permissions.includes(perm);
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const main = $('#main');

const PORTALS = {
  user:     { name: 'Self-service portal', home: 'new',
              nav: [['new', 'Raise a ticket'], ['support', 'Get support'], ['mine', 'My tickets'], ['kb', 'Knowledge']] },
  security: { name: 'Security portal', home: 'queue',
              nav: [['queue', 'Approval queue'], ['all', 'All tickets'], ['kb', 'Knowledge']] },
  network:  { name: 'Network portal', home: 'queue',
              nav: [['queue', 'Implementation queue'], ['all', 'All tickets'], ['kb', 'Knowledge']] },
  admin:    { name: 'Admin portal', home: 'users',
              nav: [['users', 'Users', 'admin.users'], ['roles', 'Roles', 'admin.roles'],
                    ['idp', 'Sign-in providers', 'admin.identity'], ['templates', 'Request templates', 'admin.templates'],
                    ['support', 'Support products', 'admin.templates'],
                    ['all', 'All tickets', 'ticket.view_all'], ['audit', 'Audit log', 'admin.audit']] },
};
const TYPES = {
  incident: { label: 'Incident', icon: '!', blurb: 'Something is broken or not working as it should.' },
  request:  { label: 'Request',  icon: '+', blurb: 'You need access, a firewall rule, a port or something new.' },
  change:   { label: 'Change',   icon: '⇄', blurb: 'A planned change to network or systems.' },
  support:  { label: 'Support',  icon: '?', blurb: 'Help with an application such as ChatGPT. The AI assistant answers from its documentation first.' },
};
const SUPPORT_CATEGORIES = [['how-to', 'How do I…'], ['access-licence', 'Access or licence'], ['bug', 'Something is not working'],
  ['feature-request', 'Feature request'], ['account', 'Account'], ['other', 'Other']];
const STATUS = {
  new: 'New', pending_approval: 'Awaiting security approval', pending_implementation: 'Awaiting implementation',
  in_progress: 'In progress', resolved: 'Resolved', rejected: 'Rejected', cancelled: 'Cancelled',
};
const OPEN_STATUSES = 'new,pending_approval,pending_implementation,in_progress';
const CLOSED_STATUSES = 'resolved,rejected,cancelled';
const OPTIONS = {
  category: [['network', 'Network'], ['access', 'Access / accounts'], ['security', 'Security'],
             ['hardware', 'Hardware'], ['software', 'Software'], ['other', 'Other']],
  impact: [[3, 'Just me'], [2, 'A team or department'], [1, 'The whole organisation']],
  urgency_num: [[3, 'It can wait'], [2, 'Work is degraded'], [1, 'Work has stopped']],
  item: [['firewall_rule', 'Firewall rule'], ['vpn_access', 'VPN access'], ['network_port', 'Network port / cabling'],
         ['wifi_access', 'Wi-Fi access'], ['dns_record', 'DNS record'], ['new_vlan', 'New VLAN / subnet'], ['other', 'Other']],
  urgency: [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']],
  change_type: [['standard', 'Standard (pre-approved, low risk)'], ['normal', 'Normal'], ['emergency', 'Emergency (restores service)']],
  risk: [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']],
  kb_category: [['network', 'Network'], ['access', 'Access'], ['security', 'Security'], ['hardware', 'Hardware'],
                ['software', 'Software'], ['how-to', 'How-to']],
};
const FIELD_LABELS = {
  category: 'Category', affected_service: 'Affected service', impact: 'Impact', urgency: 'Urgency',
  item: 'Item', justification: 'Business justification', needed_by: 'Needed by',
  change_type: 'Change type', risk: 'Risk', affected_ci: 'Affected system', implementation_plan: 'Implementation plan',
  rollback_plan: 'Rollback plan', planned_start: 'Planned start', planned_end: 'Planned end', form: 'Form',
  product_name: 'Product',
};

// ── Helpers ──────────────────────────────────────────────────────────────────

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const optionLabel = (key, value) => (OPTIONS[key] || []).find(([v]) => String(v) === String(value))?.[1] ?? value;
const options = (key, selected) => OPTIONS[key].map(([v, l]) =>
  `<option value="${esc(v)}"${String(v) === String(selected) ? ' selected' : ''}>${esc(l)}</option>`).join('');
const fmtDate = (iso) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—';
function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'just now';
  const units = [[86400, 'd'], [3600, 'h'], [60, 'm']];
  for (const [n, u] of units) if (s >= n) return `${Math.floor(s / n)}${u} ago`;
}
const pill = (status) => `<span class="pill s-${esc(status)}">${esc(STATUS[status] || status)}</span>`;
const prio = (p) => `<span class="prio ${esc(p)}">${esc(p)}</span>`;
const initials = (name) => name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
const debounce = (fn, ms = 350) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 7000 : 4000);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api/${path}`, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const d = data?.detail;
    const msg = Array.isArray(d) ? d.map((e) => `${e.loc?.slice(-1)[0] ?? ''}: ${e.msg}`).join('; ') : d;
    throw new Error(msg || `Request failed (${res.status})`);
  }
  return data;
}

async function guarded(btn, fn) {
  const label = btn.innerHTML;
  btn.disabled = true; btn.innerHTML = '<span class="spin"></span>';
  try { await fn(); } catch (e) { toast(e.message, 'error'); } finally { btn.disabled = false; btn.innerHTML = label; }
}

function formData(form) {
  const out = {};
  for (const [k, v] of new FormData(form)) if (v !== '') out[k] = v;
  return out;
}

// ── Router ───────────────────────────────────────────────────────────────────

const routes = [
  [/^new$/, () => viewNew()],
  [/^new\/request$/, () => viewCatalogue()],
  [/^new\/request\/([a-z0-9-]+)$/, (m) => viewNewForm('request', m[1])],
  [/^new\/(incident|change)$/, (m) => viewNewForm(m[1])],
  [/^(new\/)?support$/, () => (ROLE === 'admin' ? viewSupportAdmin() : viewSupportProducts())],
  [/^(?:new\/)?support\/([a-z][a-z0-9-]+)$/, (m) => (ROLE === 'admin' ? viewSupportProductForm(m[1]) : viewSupportChat(m[1]))],
  [/^(mine|all)$/, (m) => viewList(m[1])],
  [/^queue$/, () => viewQueue()],
  [/^ticket\/(incident|request|change|support)\/(\d+)$/, (m) => viewTicket(m[1], +m[2])],
  [/^kb$/, () => viewKb()],
  [/^kb\/new$/, () => viewKbForm()],
  [/^kb\/(\d+)$/, (m) => viewArticle(+m[1])],
  [/^kb\/(\d+)\/edit$/, (m) => viewKbForm(+m[1])],
  [/^users$/, () => viewUsers()],
  [/^roles$/, () => viewRoles()],
  [/^idp$/, () => viewIdps()],
  [/^idp\/(new|[a-z][a-z0-9-]+)$/, (m) => viewIdpForm(m[1])],
  [/^templates$/, () => viewTemplates()],
  [/^templates\/assistant$/, () => viewAssistant()],
  [/^templates\/(new|[a-z][a-z0-9-]+)$/, (m) => viewTemplateForm(m[1])],
  [/^audit$/, () => viewAudit()],
];

async function render() {
  const path = location.hash.replace(/^#\/?/, '') || PORTALS[ROLE].home;
  const top = path.split('/')[0] === 'ticket' ? (STAFF ? 'all' : 'mine') : path.split('/')[0];
  if (path.split('/')[0] === 'new' && !can('ticket.create')) { location.hash = `#/${PORTALS[ROLE].home}`; return; }
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === top));
  for (const [re, view] of routes) {
    const m = path.match(re);
    if (m) {
      main.innerHTML = '<div class="empty"><span class="spin"></span></div>';
      try { await view(m); } catch (e) { main.innerHTML = `<div class="card empty">${esc(e.message)}</div>`; }
      window.scrollTo(0, 0);
      return;
    }
  }
  location.hash = `#/${PORTALS[ROLE].home}`;
}
const go = (path) => { location.hash = `#/${path}`; };

// ── Raise a ticket (user) ────────────────────────────────────────────────────

async function viewNew() {
  const open = (await Promise.all(Object.keys(TYPES).map((t) => api(`${t}/tickets?mine=true&status=${OPEN_STATUSES}`)))).flat();
  main.innerHTML = `
    <div class="page-head"><div><h1>How can we help?</h1>
      <p class="muted">Every ticket is reviewed by Security and then implemented by the Network team.</p></div>
      ${open.length ? `<a class="btn" href="#/mine">${open.length} open ticket${open.length > 1 ? 's' : ''} →</a>` : ''}</div>
    <div class="grid cols-4">
      ${Object.entries(TYPES).map(([t, c]) => `
        <button class="card type-card" data-type="${t}">
          <div class="icon ${t}">${c.icon}</div>
          <h2>${t === 'support' ? 'Get support' : `Report ${t === 'incident' ? 'an' : 'a'} ${c.label.toLowerCase()}`}</h2>
          <div class="muted">${c.blurb}</div>
        </button>`).join('')}
    </div>
    <div class="card" style="margin-top:20px">
      <div class="card-head"><h2>Search the knowledge base first</h2><a href="#/kb" class="small">Browse all articles</a></div>
      <div class="card-body"><input type="search" id="kbq" placeholder="e.g. VPN keeps disconnecting"></div>
      <div id="kbres"></div>
    </div>`;
  $$('.type-card').forEach((b) => b.addEventListener('click', () => go(`new/${b.dataset.type}`)));
  const search = debounce(async () => {
    const q = $('#kbq').value.trim();
    $('#kbres').innerHTML = q.length < 3 ? '' : kbList(await api(`knowledge/articles?q=${encodeURIComponent(q)}&limit=5`));
  });
  $('#kbq').addEventListener('input', search);
}

function typeFields(type) {
  if (type === 'incident') return `
    <div class="row">
      <label>Category <select name="category">${options('category', 'network')}</select></label>
      <label>Affected service <span class="hint">e.g. VPN, Wi-Fi floor 3, email</span><input name="affected_service" maxlength="200"></label>
    </div>
    <div class="row">
      <label>Who is affected? <select name="impact">${options('impact', 3)}</select></label>
      <label>How urgent is it? <select name="urgency">${options('urgency_num', 3)}</select></label>
    </div>`;
  if (type === 'request') return `<label>Urgency <select name="urgency">${options('urgency', 'medium')}</select></label>`;
  return `
    <div class="row">
      <label>Change type <select name="change_type">${options('change_type', 'normal')}</select></label>
      <label>Risk <select name="risk">${options('risk', 'medium')}</select></label>
    </div>
    <label>Affected system <span class="hint">device, service or site</span><input name="affected_ci" maxlength="200"></label>
    <div class="row">
      <label>Planned start <input type="datetime-local" name="planned_start"></label>
      <label>Planned end <input type="datetime-local" name="planned_end"></label>
    </div>
    <label>Implementation plan <textarea name="implementation_plan" maxlength="5000" required></textarea></label>
    <label>Rollback plan <textarea name="rollback_plan" maxlength="5000" required></textarea></label>`;
}

async function viewCatalogue() {
  const templates = await api('request/templates');
  const groups = {};
  for (const t of templates) (groups[t.category] ||= []).push(t);
  main.innerHTML = `
    <div class="page-head"><div><a href="#/new" class="small">← All ticket types</a>
      <h1 style="margin-top:6px">What do you need?</h1><p class="muted">Pick the form that fits; Security reviews every request.</p></div></div>
    ${Object.entries(groups).map(([cat, list]) => `
      <h3 class="muted" style="margin:18px 0 10px;text-transform:capitalize">${esc(cat)}</h3>
      <div class="grid cols-3">${list.map((t) => `
        <a class="card type-card" href="#/new/request/${esc(t.key)}" style="text-decoration:none">
          <h2 style="font-size:15px">${esc(t.name)}</h2><div class="muted small">${esc(t.description || '')}</div></a>`).join('')}
      </div>`).join('') || '<div class="card empty">No request forms are available yet.</div>'}`;
}

function templateField(f) {
  const req = f.required ? ' required' : '';
  const hint = f.help ? `<span class="hint">${esc(f.help)}</span>` : '';
  const ph = f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : '';
  const name = `f_${esc(f.key)}`;
  const control = {
    textarea: `<textarea name="${name}"${req}${ph} maxlength="5000"></textarea>`,
    select: `<select name="${name}"${req}><option value="">Choose…</option>${f.options.map((o) => `<option>${esc(o)}</option>`).join('')}</select>`,
    number: `<input type="number" step="any" name="${name}"${req}${ph}>`,
    date: `<input type="date" name="${name}"${req}>`,
    email: `<input type="email" name="${name}"${req}${ph}>`,
    checkbox: `<input type="checkbox" name="${name}" value="true"${req}>`,
  }[f.type] || `<input name="${name}"${req}${ph} maxlength="1000">`;
  if (f.type === 'checkbox') return `<label class="inline">${control} ${esc(f.label)}${f.required ? ' *' : ''} ${hint}</label>`;
  return `<label>${esc(f.label)}${f.required ? ' *' : ''} ${hint}${control}</label>`;
}

async function viewNewForm(type, templateKey) {
  const c = TYPES[type];
  const tpl = templateKey ? await api(`request/templates/${templateKey}`) : null;
  main.innerHTML = `
    <div class="page-head"><div><a href="#/new${tpl ? '/request' : ''}" class="small">← ${tpl ? 'All request forms' : 'All ticket types'}</a>
      <h1 style="margin-top:6px">${tpl ? esc(tpl.name) : `New ${c.label.toLowerCase()}`}</h1>
      <p class="muted">${tpl ? esc(tpl.description || c.blurb) : c.blurb}</p></div></div>
    <div class="split">
      <form class="card card-body form" id="ticket-form">
        <label>Short summary <input name="title" required minlength="3" maxlength="200" autofocus
          ${tpl ? `value="${esc(tpl.name)}: "` : ''}></label>
        ${tpl ? tpl.fields.map(templateField).join('') : ''}
        ${typeFields(type)}
        <label>Description <span class="hint">what happened, what you expected, anything you've tried</span>
          <textarea name="description" maxlength="10000"></textarea></label>
        <div class="actions"><button class="btn primary" type="submit">Submit ${c.label.toLowerCase()}</button>
          <a class="btn" href="#/new">Cancel</a></div>
      </form>
      <aside class="card suggest"><div class="card-head"><h3>These articles may help</h3></div>
        <div id="suggestions"><div class="card-body muted small">Start typing a summary to see related articles.</div></div></aside>
    </div>`;
  const form = $('#ticket-form');
  const suggest = debounce(async () => {
    const q = `${form.title.value} ${form.description.value}`.trim();
    if (q.length < 3) return;
    const items = await api(`knowledge/suggest?q=${encodeURIComponent(q.slice(0, 300))}`);
    $('#suggestions').innerHTML = items.length ? kbList(items)
      : '<div class="card-body muted small">No matching articles. Go ahead and submit.</div>';
  }, 450);
  form.title.addEventListener('input', suggest);
  form.description.addEventListener('input', suggest);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button[type=submit]', form), async () => {
      const { title, description = '', ...details } = formData(form);
      for (const k of ['impact']) if (details[k]) details[k] = +details[k];
      if (type === 'incident') details.urgency = +details.urgency;
      if (tpl) {
        const fields = {};
        for (const [k, v] of Object.entries(details)) if (k.startsWith('f_')) { fields[k.slice(2)] = v; delete details[k]; }
        Object.assign(details, { template: tpl.key, fields });
      }
      const t = await api(`${type}/tickets`, { method: 'POST', body: { title, description, details } });
      toast(`${t.number} submitted. It's now waiting for security approval.`);
      go(`ticket/${type}/${t.id}`);
    });
  });
}

// ── Ticket lists ─────────────────────────────────────────────────────────────

async function fetchTickets({ mine, status, q, type }) {
  const qs = new URLSearchParams();
  if (mine) qs.set('mine', 'true');
  if (status) qs.set('status', status);
  if (q) qs.set('q', q);
  const types = type ? [type] : Object.keys(TYPES);
  const lists = await Promise.all(types.map((t) => api(`${t}/tickets?${qs}`)));
  return lists.flat().sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
}

function ticketTable(rows, { showRequester }) {
  if (!rows.length) return '<div class="empty">No tickets match.</div>';
  return `<div class="table-wrap"><table><thead><tr>
      <th>Number</th><th>Summary</th><th>Type</th><th>Priority</th><th>Status</th>
      ${showRequester ? '<th>Requester</th>' : ''}<th>Updated</th></tr></thead><tbody>
    ${rows.map((t) => `<tr class="rowlink" data-href="ticket/${t.type}/${t.id}">
      <td class="mono">${esc(t.number)}</td>
      <td class="title-cell"><div>${esc(t.title)}</div></td>
      <td>${esc(t.type_label)}</td><td>${prio(t.priority)}</td><td>${pill(t.status)}</td>
      ${showRequester ? `<td>${esc(t.requester_name)}</td>` : ''}
      <td class="muted" title="${esc(fmtDate(t.updated_at))}">${ago(t.updated_at)}</td></tr>`).join('')}
    </tbody></table></div>`;
}

function bindRowLinks(root = main) {
  $$('tr.rowlink', root).forEach((tr) => tr.addEventListener('click', () => go(tr.dataset.href)));
}

async function viewList(which) {
  const mine = which === 'mine';
  const state = { status: OPEN_STATUSES, q: '', type: '' };
  main.innerHTML = `
    <div class="page-head"><div><h1>${mine ? 'My tickets' : 'All tickets'}</h1>
      <p class="muted">${mine ? 'Everything you have raised.' : 'Every incident, request and change.'}</p></div>
      ${mine ? '<a class="btn primary" href="#/new">Raise a ticket</a>' : ''}</div>
    <div class="card">
      <div class="toolbar">
        <div class="seg" id="seg">
          <button data-s="${OPEN_STATUSES}" class="on">Open</button><button data-s="${CLOSED_STATUSES}">Closed</button><button data-s="">All</button>
        </div>
        <select id="type"><option value="">All types</option>${Object.entries(TYPES).map(([t, c]) => `<option value="${t}">${c.label}s</option>`).join('')}</select>
        <input type="search" id="q" placeholder="Search number or text">
      </div>
      <div id="rows"><div class="empty"><span class="spin"></span></div></div>
    </div>`;
  const load = async () => {
    const rows = await fetchTickets({ mine, ...state });
    $('#rows').innerHTML = ticketTable(rows, { showRequester: !mine });
    bindRowLinks();
  };
  $$('#seg button').forEach((b) => b.addEventListener('click', () => {
    $$('#seg button').forEach((x) => x.classList.toggle('on', x === b));
    state.status = b.dataset.s; load();
  }));
  $('#type').addEventListener('change', (e) => { state.type = e.target.value; load(); });
  $('#q').addEventListener('input', debounce((e) => { state.q = e.target.value.trim(); load(); }));
  await load();
}

// ── Team queues (security / network) ─────────────────────────────────────────

async function viewQueue() {
  const isSec = ROLE === 'security';
  let mineOnly = false;
  const stats = await api('workflow/stats');
  main.innerHTML = `
    <div class="page-head"><div><h1>${isSec ? 'Approval queue' : 'Implementation queue'}</h1>
      <p class="muted">${isSec ? 'Review each ticket and approve it for implementation, or reject it with a reason.'
                               : 'Tickets approved by Security, ready for the Network team to implement.'}</p></div></div>
    <div class="grid cols-4" style="margin-bottom:18px">
      <div class="card stat"><div class="muted small">${isSec ? 'Awaiting review' : 'Ready to start'}</div><div class="value">${stats.open}</div></div>
      <div class="card stat"><div class="muted small">In progress</div><div class="value">${stats.in_progress}</div></div>
      <div class="card stat"><div class="muted small">${isSec ? 'Approved' : 'Implemented'}, last 7 days</div><div class="value">${stats.done_7d}</div></div>
      <div class="card stat"><div class="muted small">Rejected, last 7 days</div><div class="value">${stats.rejected_7d}</div></div>
    </div>
    <div class="card">
      ${isSec ? '' : `<div class="toolbar"><div class="seg" id="seg"><button class="on" data-m="0">Whole team</button><button data-m="1">Assigned to me</button></div></div>`}
      <div id="rows"><div class="empty"><span class="spin"></span></div></div>
    </div>`;
  const load = async () => {
    const tasks = await api(`workflow/tasks${mineOnly ? '?mine=true' : ''}`);
    $('#rows').innerHTML = !tasks.length ? `<div class="empty">Nothing waiting. Nice work.</div>` : `
      <div class="table-wrap"><table><thead><tr><th>Number</th><th>Summary</th><th>Type</th><th>Priority</th>
        <th>Requester</th><th>Waiting</th><th>State</th></tr></thead><tbody>
      ${tasks.map((t) => `<tr class="rowlink" data-href="ticket/${t.ticket_type}/${t.ticket_id}">
        <td class="mono">${esc(t.ticket_number)}</td><td class="title-cell"><div>${esc(t.title)}</div></td>
        <td>${esc(TYPES[t.ticket_type].label)}</td><td>${prio(t.priority)}</td><td>${esc(t.requester_name)}</td>
        <td class="muted" title="${esc(fmtDate(t.created_at))}">${ago(t.created_at)}</td>
        <td>${t.status === 'in_progress' ? `<span class="pill s-in_progress">${esc(t.assignee_name)}</span>` : '<span class="pill s-new">Unassigned</span>'}</td>
      </tr>`).join('')}</tbody></table></div>`;
    bindRowLinks();
  };
  $$('#seg button').forEach((b) => b.addEventListener('click', () => {
    $$('#seg button').forEach((x) => x.classList.toggle('on', x === b));
    mineOnly = b.dataset.m === '1'; load();
  }));
  await load();
}

// ── Ticket detail ────────────────────────────────────────────────────────────

function stepper(wf, ticket) {
  const steps = [{ label: 'Submitted', sub: fmtDate(ticket.created_at), state: 'done', icon: '✓' }];
  for (const s of wf?.steps || []) {
    const task = [...(wf.tasks || [])].reverse().find((t) => t.step_key === s.key);
    let state = 'upcoming', sub = `${s.team[0].toUpperCase()}${s.team.slice(1)} team`, icon = steps.length;
    if (task) {
      if (['approved', 'completed'].includes(task.status)) { state = 'done'; icon = '✓'; sub = `${task.assignee_name}, ${fmtDate(task.completed_at)}`; }
      else if (task.status === 'rejected') { state = 'rejected'; icon = '✕'; sub = `Rejected by ${task.assignee_name}`; }
      else if (task.status === 'cancelled') { state = 'cancelled'; icon = '–'; sub = 'Cancelled'; }
      else { state = 'current'; sub = task.status === 'in_progress' ? `${task.assignee_name} is working on it` : `Waiting for the ${s.team} team`; }
    }
    steps.push({ label: s.name, sub, state, icon });
  }
  const final = { resolved: ['Resolved', 'done', '✓'], rejected: ['Rejected', 'rejected', '✕'], cancelled: ['Cancelled', 'cancelled', '–'] }[ticket.status];
  steps.push(final ? { label: final[0], sub: fmtDate(ticket.resolved_at), state: final[1], icon: final[2] }
                   : { label: 'Resolved', sub: '', state: 'upcoming', icon: steps.length });
  return `<div class="stepper">${steps.map((s) => `
    <div class="step ${s.state}"><div class="dot">${s.icon}</div><div class="label">${esc(s.label)}</div><div class="sub">${esc(s.sub)}</div></div>`).join('')}</div>`;
}

function fieldValue(key, value) {
  if (value === null || value === undefined || value === '') return '<span class="muted">—</span>';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (key === 'impact') return esc(optionLabel('impact', value));
  if (key === 'urgency' && typeof value === 'number') return esc(optionLabel('urgency_num', value));
  if (key in OPTIONS) return esc(optionLabel(key, value));
  if (key === 'planned_start' || key === 'planned_end') return esc(fmtDate(value));
  return `<span class="prose">${esc(value)}</span>`;
}

function activity(wf, comments) {
  const items = [];
  for (const e of wf?.events || []) {
    const who = esc(e.actor_name);
    const step = esc(e.step_name || '');
    const map = {
      submitted: ['↑', '', `${who} submitted the ticket`],
      step_opened: ['→', '', `${step} started: ${esc(e.note || '')}`],
      started: ['▶', '', `${who} started work on ${step}`],
      approved: ['✓', 'ok', `${who} approved (${step})`],
      completed: e.step_name ? ['✓', 'ok', `${who} completed ${step}`] : ['✓', 'ok', 'Workflow complete. Ticket resolved'],
      rejected: ['✕', 'bad', `${who} rejected the ticket (${step})`],
      cancelled: ['–', '', `${who} cancelled the ticket`],
    }[e.action] || ['•', '', `${who}: ${esc(e.action)}`];
    const showNote = e.note && e.action !== 'step_opened';
    items.push({ at: e.at, html: `<div class="tl-icon ${map[1]}">${map[0]}</div><div><div>${map[2]}</div>
      ${showNote ? `<div class="tl-note">${esc(e.note)}</div>` : ''}<div class="muted small">${fmtDate(e.at)}</div></div>` });
  }
  for (const c of comments) {
    items.push({ at: c.created_at, html: `<div class="tl-icon chat">${esc(initials(c.author_name))}</div><div>
      <div><strong>${esc(c.author_name)}</strong> <span class="muted small">${esc(c.author_role)}</span></div>
      <div class="tl-note">${esc(c.body)}</div><div class="muted small">${fmtDate(c.created_at)}</div></div>` });
  }
  items.sort((a, b) => new Date(a.at) - new Date(b.at));
  return `<ul class="timeline">${items.map((i) => `<li>${i.html}</li>`).join('')}</ul>`;
}

function actionPanel(wf, ticket, me) {
  const task = (wf?.tasks || []).find((t) => ['open', 'in_progress'].includes(t.status));
  if (task && task.team === ROLE && can(task.kind === 'approval' ? 'workflow.approve' : 'workflow.implement')) {
    if (task.kind === 'approval') return `
      <div class="card action-panel"><div class="card-head"><h2>Security review</h2>${prio(ticket.priority)}</div>
        <div class="card-body form">
          <label>Decision note <span class="hint">required when rejecting; visible to the requester</span>
            <textarea id="note" placeholder="e.g. Approved for 90 days, restricted to the listed source range"></textarea></label>
          <div class="actions"><button class="btn ok" data-act="approve">Approve for implementation</button>
            <button class="btn danger" data-act="reject">Reject</button></div>
        </div></div>`;
    return `
      <div class="card action-panel"><div class="card-head"><h2>Implementation</h2>
        ${task.status === 'in_progress' ? `<span class="muted small">Assigned to ${esc(task.assignee_name)}</span>` : ''}</div>
        <div class="card-body form">
          ${task.status === 'open' ? `<div class="actions"><button class="btn" data-act="start">Start work (assign to me)</button></div>` : ''}
          <label>Implementation notes <span class="hint">what was done, visible to the requester</span>
            <textarea id="note" placeholder="e.g. Rule added on fw-core-01, verified with the requester"></textarea></label>
          <div class="actions"><button class="btn ok" data-act="complete">Mark as implemented</button></div>
        </div></div>`;
  }
  if (!STAFF && ticket.requester === me.username && ticket.status === 'pending_approval') return `
    <div class="card card-body actions" style="justify-content:space-between">
      <span class="muted">Changed your mind? You can cancel until Security has reviewed it.</span>
      <button class="btn danger" data-act="cancel">Cancel ticket</button></div>`;
  return '';
}

async function viewTicket(type, id) {
  const [ticket, comments, wf, me] = await Promise.all([
    api(`${type}/tickets/${id}`), api(`${type}/tickets/${id}/comments`),
    api(`workflow/instances/by-ticket/${type}/${id}`).catch(() => null), api_me(),
  ]);
  const raw = { ...(ticket.details || {}) };
  const answers = Array.isArray(raw.answers) ? raw.answers : [];
  const triage = raw.ai_triage;
  delete raw.answers; delete raw.template; delete raw.ai_triage; delete raw.product;
  if (raw.template_name) { raw.form = raw.template_name; delete raw.template_name; }
  if (type === 'support' && raw.category) raw.category = SUPPORT_CATEGORIES.find(([v]) => v === raw.category)?.[1] ?? raw.category;
  const details = [...Object.entries(raw), ...answers.map((a) => [a.label, a.value])];
  main.innerHTML = `
    <div class="page-head" style="display:block"><a href="#/${STAFF ? (location.hash.includes('queue') ? 'queue' : 'all') : 'mine'}" class="small"
      onclick="history.length > 1 && (event.preventDefault(), history.back())">← Back</a></div>
    <div class="card" style="margin-bottom:16px">
      <div class="card-body ticket-head">
        <div><div class="meta"><span class="mono muted">${esc(ticket.number)}</span><span class="tag">${esc(ticket.type_label)}</span>
          ${prio(ticket.priority)} ${pill(ticket.status)}</div><h1>${esc(ticket.title)}</h1>
          <div class="muted small" style="margin-top:4px">Raised by ${esc(ticket.requester_name)} · ${fmtDate(ticket.created_at)}</div></div>
      </div>
      ${stepper(wf, ticket)}
    </div>
    <div class="split">
      <div class="grid">
        <div id="actions">${actionPanel(wf, ticket, me)}</div>
        <div class="card"><div class="card-head"><h2>Description</h2></div>
          <div class="card-body prose">${ticket.description ? esc(ticket.description) : '<span class="muted">No description.</span>'}</div></div>
        ${triage ? triageCard(triage) : ''}
        <div class="card"><div class="card-head"><h2>Activity</h2></div><div class="card-body">
          ${activity(wf, comments)}
          <form id="comment" class="form" style="margin-top:12px">
            <textarea name="body" placeholder="Add a comment for ${STAFF ? 'the requester and other teams' : 'the support teams'}" required maxlength="5000"></textarea>
            <div class="actions"><button class="btn primary" type="submit">Add comment</button></div>
          </form></div></div>
      </div>
      <aside class="card"><div class="card-head"><h2>Details</h2></div><div class="card-body">
        <dl class="fields">
          <dt>Number</dt><dd class="mono">${esc(ticket.number)}</dd>
          <dt>Requester</dt><dd>${esc(ticket.requester_name)}</dd>
          <dt>Priority</dt><dd>${prio(ticket.priority)}</dd>
          ${details.map(([k, v]) => `<dt>${esc(FIELD_LABELS[k] || k)}</dt><dd>${fieldValue(k, v)}</dd>`).join('')}
          <dt>Updated</dt><dd>${fmtDate(ticket.updated_at)}</dd>
        </dl></div></aside>
    </div>`;

  const reload = () => viewTicket(type, id);
  $('#comment').addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button', e.target), async () => {
      await api(`${type}/tickets/${id}/comments`, { method: 'POST', body: { body: e.target.body.value } });
      await reload();
    });
  });
  const task = (wf?.tasks || []).find((t) => ['open', 'in_progress'].includes(t.status));
  $$('#actions [data-act]').forEach((btn) => btn.addEventListener('click', () => guarded(btn, async () => {
    const act = btn.dataset.act, note = $('#note')?.value || '';
    if (act === 'cancel') {
      if (!confirm('Cancel this ticket?')) return;
      await api(`${type}/tickets/${id}/cancel`, { method: 'POST' });
      toast(`${ticket.number} cancelled`);
    } else if (act === 'start') {
      await api(`workflow/tasks/${task.id}/start`, { method: 'POST' });
      toast(`You're now working on ${ticket.number}`);
    } else {
      if (act === 'reject' && !note.trim()) { $('#note').focus(); throw new Error('Please give a reason for the rejection'); }
      await api(`workflow/tasks/${task.id}/decision`, { method: 'POST', body: { action: act, note } });
      toast({ approve: `${ticket.number} approved and sent to the Network team`, reject: `${ticket.number} rejected`,
              complete: `${ticket.number} implemented and resolved` }[act]);
    }
    await reload();
  })));
}

let meCache;
async function api_me() {
  if (!meCache) {
    const res = await fetch('/auth/me');
    if (!res.ok) { location.href = '/login'; throw new Error('Signed out'); }
    meCache = await res.json();
  }
  return meCache;
}

// ── Knowledge ────────────────────────────────────────────────────────────────

function kbList(items) {
  if (!items.length) return '<div class="empty">No articles found.</div>';
  return items.map((a) => `<a class="kb-item" href="#/kb/${a.id}">
    <div style="display:flex;gap:8px;align-items:center;margin-bottom:2px"><span class="mono muted small">${esc(a.number)}</span>
      <span class="tag">${esc(optionLabel('kb_category', a.category))}</span>${a.status === 'draft' ? '<span class="tag">Draft</span>' : ''}</div>
    <div style="font-weight:600">${esc(a.title)}</div>
    <div class="muted small">${esc((a.excerpt || '').replace(/\s+/g, ' '))}…</div></a>`).join('');
}

async function viewKb() {
  main.innerHTML = `
    <div class="page-head"><div><h1>Knowledge base</h1><p class="muted">Answers and how-tos from the Security and Network teams.</p></div>
      ${can('knowledge.write') ? '<a class="btn primary" href="#/kb/new">New article</a>' : ''}</div>
    <div class="card"><div class="toolbar">
        <input type="search" id="q" placeholder="Search articles" style="max-width:360px">
        <select id="cat"><option value="">All categories</option>${options('kb_category', '')}</select></div>
      <div id="list"><div class="empty"><span class="spin"></span></div></div></div>`;
  const load = async () => {
    const qs = new URLSearchParams();
    if ($('#q').value.trim()) qs.set('q', $('#q').value.trim());
    if ($('#cat').value) qs.set('category', $('#cat').value);
    $('#list').innerHTML = kbList(await api(`knowledge/articles?${qs}`));
  };
  $('#q').addEventListener('input', debounce(load));
  $('#cat').addEventListener('change', load);
  await load();
}

async function viewArticle(id) {
  const a = await api(`knowledge/articles/${id}`);
  main.innerHTML = `
    <div class="page-head" style="display:block"><a href="#/kb" class="small">← Knowledge base</a></div>
    <article class="card"><div class="card-body">
      <div style="display:flex;gap:8px;align-items:center;margin-bottom:8px"><span class="mono muted">${esc(a.number)}</span>
        <span class="tag">${esc(optionLabel('kb_category', a.category))}</span>${a.status === 'draft' ? '<span class="tag">Draft</span>' : ''}</div>
      <div class="ticket-head"><h1>${esc(a.title)}</h1>${can('knowledge.write') ? `<a class="btn small" href="#/kb/${a.id}/edit">Edit</a>` : ''}</div>
      <div class="muted small" style="margin:6px 0 18px">By ${esc(a.author_name)} · updated ${fmtDate(a.updated_at)} · ${a.views} views</div>
      <div class="prose-blocks">${a.body.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`).join('')}</div>
      ${a.tags.length ? `<div class="actions" style="margin-top:8px">${a.tags.map((t) => `<span class="tag">#${esc(t)}</span>`).join('')}</div>` : ''}
      ${can('ticket.create') && !STAFF ? `<div class="muted small" style="margin-top:20px">Didn't solve it? <a href="#/new">Raise a ticket</a>.</div>` : ''}
    </div></article>`;
}

async function viewKbForm(id) {
  const a = id ? await api(`knowledge/articles/${id}`) : { title: '', body: '', category: ['security', 'network'].includes(ROLE) ? ROLE : 'how-to', tags: [], status: 'published' };
  main.innerHTML = `
    <div class="page-head"><div><a href="#/kb${id ? `/${id}` : ''}" class="small">← Back</a>
      <h1 style="margin-top:6px">${id ? 'Edit article' : 'New article'}</h1></div></div>
    <form class="card card-body form" id="kb-form">
      <label>Title <input name="title" required minlength="3" maxlength="200" value="${esc(a.title)}"></label>
      <div class="row"><label>Category <select name="category">${options('kb_category', a.category)}</select></label>
        <label>Status <select name="status"><option value="published"${a.status === 'published' ? ' selected' : ''}>Published</option>
          <option value="draft"${a.status === 'draft' ? ' selected' : ''}>Draft (staff only)</option></select></label></div>
      <label>Tags <span class="hint">comma separated</span><input name="tags" value="${esc(a.tags.join(', '))}"></label>
      <label>Body <span class="hint">plain text; blank lines separate paragraphs</span>
        <textarea name="body" required minlength="10" style="min-height:260px">${esc(a.body)}</textarea></label>
      <div class="actions"><button class="btn primary" type="submit">${id ? 'Save changes' : 'Publish'}</button></div>
    </form>`;
  const form = $('#kb-form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button[type=submit]', form), async () => {
      const d = formData(form);
      const body = { ...d, tags: (d.tags || '').split(',').map((t) => t.trim()).filter(Boolean) };
      const saved = await api(id ? `knowledge/articles/${id}` : 'knowledge/articles', { method: id ? 'PUT' : 'POST', body });
      toast(`${saved.number} saved`);
      go(`kb/${saved.id}`);
    });
  });
}

// ── Admin portal ─────────────────────────────────────────────────────────────

const TEAM_LABEL = { user: 'Employee portal', security: 'Security portal', network: 'Network portal', admin: 'Admin portal' };
let ADMIN_META = null;
async function adminMeta() { return (ADMIN_META ||= await api('admin/meta')); }

function showSecret(title, text, note) {
  const dlg = document.createElement('dialog');
  dlg.className = 'card';
  dlg.style.cssText = 'max-width:440px;width:calc(100% - 32px);padding:0;border:1px solid var(--border);color:var(--text);background:var(--surface)';
  dlg.innerHTML = `<div class="card-head"><h2>${esc(title)}</h2></div><div class="card-body form">
    <div class="secret-box">${esc(text)}</div><div class="muted small">${esc(note)}</div>
    <div class="actions"><button class="btn" data-copy>Copy</button><button class="btn primary" data-close>Done</button></div></div>`;
  document.body.append(dlg);
  $('[data-copy]', dlg).onclick = () => navigator.clipboard?.writeText(text).then(() => toast('Copied'));
  $('[data-close]', dlg).onclick = () => { dlg.close(); dlg.remove(); };
  dlg.showModal();
}

async function viewUsers() {
  const [users, roles] = await Promise.all([api('admin/users'), api('admin/roles')]);
  const roleOpts = (sel) => roles.map((r) => `<option value="${esc(r.key)}"${r.key === sel ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
  main.innerHTML = `
    <div class="page-head"><div><h1>Users</h1><p class="muted">Accounts, their roles and how they sign in. Role changes apply within seconds.</p></div>
      <button class="btn primary" id="add">Add user</button></div>
    <form class="card card-body form" id="new-user" style="display:none;margin-bottom:16px">
      <div class="row"><label>Username <input name="username" required pattern="[a-z0-9][a-z0-9._@-]{1,59}" placeholder="e.g. j.smith"></label>
        <label>Full name <input name="name" required></label></div>
      <div class="row"><label>Email <span class="hint">optional</span><input name="email" type="email"></label>
        <label>Role <select name="role">${roleOpts('user')}</select></label></div>
      <div class="muted small">A password is generated and shown once. People who sign in with Microsoft Entra ID or another provider are created automatically instead.</div>
      <div class="actions"><button class="btn primary" type="submit">Create user</button><button class="btn" type="button" id="cancel">Cancel</button></div>
    </form>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Signs in with</th><th>Last sign-in</th><th>Status</th><th></th></tr></thead><tbody>
      ${users.map((u) => `<tr data-user="${esc(u.username)}">
        <td><div style="font-weight:600">${esc(u.name)}</div><div class="muted small">${esc(u.username)}${u.email && u.email !== u.username ? ` · ${esc(u.email)}` : ''}</div></td>
        <td><select data-role style="width:auto">${roleOpts(u.role)}</select><div class="muted small">${esc(TEAM_LABEL[u.team] || '')}</div></td>
        <td>${u.auth_source === 'local' ? 'ITSM password' : `<span class="tag">${esc(u.auth_source)}</span>`}</td>
        <td class="muted">${u.last_login ? ago(u.last_login) : 'never'}</td>
        <td><span class="dot-status ${u.disabled ? 'off' : 'on'}"></span>${u.disabled ? 'Disabled' : 'Active'}</td>
        <td class="actions" style="justify-content:flex-end">
          ${u.auth_source === 'local' ? '<button class="btn small" data-reset>Reset password</button>' : ''}
          ${u.username === ME.username ? '' : `<button class="btn small ${u.disabled ? '' : 'danger'}" data-toggle>${u.disabled ? 'Enable' : 'Disable'}</button>`}
        </td></tr>`).join('')}
    </tbody></table></div></div>`;
  const form = $('#new-user');
  $('#add').onclick = () => { form.style.display = 'grid'; form.username.focus(); };
  $('#cancel').onclick = () => { form.style.display = 'none'; };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button[type=submit]', form), async () => {
      const res = await api('admin/users', { method: 'POST', body: formData(form) });
      await viewUsers();
      showSecret(`Password for ${res.username}`, res.password, 'Shown only once. Ask them to keep it safe.');
    });
  });
  $$('tr[data-user]').forEach((tr) => {
    const username = tr.dataset.user;
    $('[data-role]', tr).addEventListener('change', async (e) => {
      try { await api(`admin/users/${username}`, { method: 'PATCH', body: { role: e.target.value } }); toast(`${username} is now ${e.target.selectedOptions[0].text}`); await viewUsers(); }
      catch (err) { toast(err.message, 'error'); await viewUsers(); }
    });
    $('[data-reset]', tr)?.addEventListener('click', (e) => guarded(e.target, async () => {
      if (!confirm(`Generate a new password for ${username}? The old one stops working.`)) return;
      const res = await api(`admin/users/${username}/reset-password`, { method: 'POST' });
      showSecret(`New password for ${username}`, res.password, 'Shown only once.');
    }));
    $('[data-toggle]', tr)?.addEventListener('click', (e) => guarded(e.target, async () => {
      const disable = e.target.textContent === 'Disable';
      await api(`admin/users/${username}`, { method: 'PATCH', body: { disabled: disable } });
      toast(`${username} ${disable ? 'disabled' : 'enabled'}`);
      await viewUsers();
    }));
  });
}

async function viewRoles() {
  const [roles, meta] = await Promise.all([api('admin/roles'), adminMeta()]);
  const perms = Object.entries(meta.permissions);
  main.innerHTML = `
    <div class="page-head"><div><h1>Roles</h1><p class="muted">What each role may do. The team decides which portal its members use and which queue they work.</p></div>
      <button class="btn primary" id="add">New role</button></div>
    <form class="card card-body form" id="new-role" style="display:none;margin-bottom:16px">
      <div class="row"><label>Name <input name="name" required placeholder="e.g. Security lead"></label>
        <label>Key <span class="hint">lowercase, used in mappings</span><input name="key" required pattern="[a-z][a-z0-9-]{1,39}" placeholder="security-lead"></label></div>
      <div class="row"><label>Team <select name="team">${Object.entries(meta.teams).map(([k, d]) => `<option value="${k}">${esc(TEAM_LABEL[k])}: ${esc(d.split(':')[1] || d)}</option>`).join('')}</select></label>
        <label>Description <input name="description"></label></div>
      <div class="grid cols-3" style="gap:6px">${perms.map(([p, d]) => `<label class="inline" title="${esc(d)}"><input type="checkbox" name="perm" value="${p}"> ${esc(p)}</label>`).join('')}</div>
      <div class="actions"><button class="btn primary" type="submit">Create role</button><button class="btn" type="button" id="cancel">Cancel</button></div>
    </form>
    <div class="card"><div class="table-wrap"><table class="matrix"><thead><tr><th class="perm">Permission</th>
      ${roles.map((r) => `<th class="c" title="${esc(r.description)}"><div style="text-transform:none;color:var(--text);font-size:13px">${esc(r.name)}</div>
        <div style="text-transform:none;font-weight:400">${esc(TEAM_LABEL[r.team])} · ${r.users} user${r.users === 1 ? '' : 's'}</div>
        ${r.builtin ? '<span class="tag">built-in</span>' : `<button class="btn small danger" data-del="${esc(r.key)}" style="margin-top:4px">Delete</button>`}</th>`).join('')}
    </tr></thead><tbody>
      ${perms.map(([p, d]) => `<tr><th class="perm">${esc(p)}<small>${esc(d)}</small></th>
        ${roles.map((r) => `<td class="c"><input type="checkbox" data-role="${esc(r.key)}" data-perm="${p}"${r.permissions.includes(p) ? ' checked' : ''}
          aria-label="${esc(r.name)}: ${esc(p)}"></td>`).join('')}</tr>`).join('')}
    </tbody></table></div></div>`;
  const form = $('#new-role');
  $('#add').onclick = () => { form.style.display = 'grid'; form.name.focus(); };
  $('#cancel').onclick = () => { form.style.display = 'none'; };
  form.name.addEventListener('input', () => { if (!form.key.dataset.touched) form.key.value = form.name.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40); });
  form.key.addEventListener('input', () => { form.key.dataset.touched = '1'; });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button[type=submit]', form), async () => {
      const d = formData(form);
      await api('admin/roles', { method: 'POST', body: { key: d.key, name: d.name, team: d.team, description: d.description || '',
        permissions: $$('input[name=perm]:checked', form).map((c) => c.value) } });
      toast(`Role ${d.name} created`);
      await viewRoles();
    });
  });
  $$('input[data-perm]').forEach((cb) => cb.addEventListener('change', async () => {
    const r = roles.find((x) => x.key === cb.dataset.role);
    const permissions = cb.checked ? [...r.permissions, cb.dataset.perm] : r.permissions.filter((p) => p !== cb.dataset.perm);
    try {
      await api(`admin/roles/${r.key}`, { method: 'PUT', body: { key: r.key, name: r.name, description: r.description, team: r.team, permissions } });
      r.permissions = permissions;
      toast(`${r.name}: ${cb.checked ? 'granted' : 'removed'} ${cb.dataset.perm}`);
    } catch (err) { cb.checked = !cb.checked; toast(err.message, 'error'); }
  }));
  $$('[data-del]').forEach((b) => b.addEventListener('click', () => guarded(b, async () => {
    if (!confirm(`Delete role ${b.dataset.del}?`)) return;
    await api(`admin/roles/${b.dataset.del}`, { method: 'DELETE' });
    toast('Role deleted'); await viewRoles();
  })));
}

const IDP_KINDS = {
  entra: { label: 'Microsoft Entra ID', claim: 'groups' },
  google: { label: 'Google Workspace', claim: 'hd' },
  okta: { label: 'Okta', claim: 'groups' },
  oidc: { label: 'Other OpenID Connect provider', claim: 'groups' },
};

async function viewIdps() {
  const { providers } = await api('admin/idps');
  main.innerHTML = `
    <div class="page-head"><div><h1>Sign-in providers</h1><p class="muted">Let people sign in with Microsoft Entra ID, Google, Okta or any OpenID Connect provider. ITSM passwords keep working alongside.</p></div>
      <a class="btn primary" href="#/idp/new">Add provider</a></div>
    ${providers.length ? `<div class="grid">${providers.map((p) => `
      <div class="card"><div class="card-head"><div><h2>${esc(p.name)}</h2><div class="muted small">${esc(IDP_KINDS[p.kind]?.label || p.kind)} · id <span class="mono">${esc(p.id)}</span></div></div>
        <div class="actions"><span><span class="dot-status ${p.enabled ? 'on' : 'off'}"></span>${p.enabled ? 'Enabled' : 'Disabled'}</span>
          <a class="btn small" href="#/idp/${esc(p.id)}">Edit</a></div></div>
        <div class="card-body"><dl class="fields">
          <dt>Discovery URL</dt><dd class="mono small">${esc(p.discovery_url)}</dd>
          <dt>Client ID</dt><dd class="mono small">${esc(p.client_id)}</dd>
          <dt>Redirect URI</dt><dd class="mono small">${esc(p.redirect_uri)}</dd>
          <dt>New users</dt><dd>${p.auto_provision ? `Created automatically as <strong>${esc(p.default_role)}</strong>${p.allowed_domains.length ? ` (only ${esc(p.allowed_domains.join(', '))})` : ''}` : 'Must already exist'}</dd>
          <dt>Role mapping</dt><dd>${p.role_mappings.length ? `${p.role_mappings.length} rule${p.role_mappings.length > 1 ? 's' : ''} on claim <span class="mono">${esc(p.role_claim)}</span>` : 'None'}</dd>
        </dl></div></div>`).join('')}</div>`
    : '<div class="card empty">No sign-in providers yet. Add Microsoft Entra ID to let people use their work account.</div>'}`;
}

function discoveryFor(kind, v) {
  if (kind === 'entra') return v ? `https://login.microsoftonline.com/${v}/v2.0/.well-known/openid-configuration` : '';
  if (kind === 'google') return 'https://accounts.google.com/.well-known/openid-configuration';
  if (kind === 'okta') return v ? `https://${v.replace(/^https?:\/\//, '').replace(/\/$/, '')}/.well-known/openid-configuration` : '';
  return v;
}

async function viewIdpForm(id) {
  const isNew = id === 'new';
  const [roles, list] = await Promise.all([api('admin/roles'), isNew ? null : api('admin/idps')]);
  const p = isNew ? { id: 'entra', name: 'Microsoft Entra ID', kind: 'entra', discovery_url: '', client_id: '', scopes: 'openid profile email',
    enabled: true, auto_provision: true, default_role: 'user', allowed_domains: [], role_claim: 'groups', role_mappings: [] }
    : list.providers.find((x) => x.id === id);
  if (!p) throw new Error('Provider not found');
  const tenant = p.kind === 'entra' ? (p.discovery_url.match(/microsoftonline\.com\/([^/]+)\//) || [])[1] || '' : '';
  const oktaDomain = p.kind === 'okta' ? (p.discovery_url.match(/^https?:\/\/([^/]+)/) || [])[1] || '' : '';
  const roleOpts = (sel) => roles.map((r) => `<option value="${esc(r.key)}"${r.key === sel ? ' selected' : ''}>${esc(r.name)}</option>`).join('');
  main.innerHTML = `
    <div class="page-head"><div><a href="#/idp" class="small">← Sign-in providers</a><h1 style="margin-top:6px">${isNew ? 'Add sign-in provider' : `Edit ${esc(p.name)}`}</h1></div></div>
    <div class="split">
    <form class="card card-body form" id="idp-form">
      <div class="row"><label>Provider <select name="kind" ${isNew ? '' : 'disabled'}>${Object.entries(IDP_KINDS).map(([k, c]) => `<option value="${k}"${k === p.kind ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select></label>
        <label>Button label <input name="name" required value="${esc(p.name)}"></label></div>
      <label>Id <span class="hint">lowercase; part of the redirect URI</span><input name="id" required pattern="[a-z][a-z0-9-]{1,30}" value="${esc(p.id)}" ${isNew ? '' : 'readonly'}></label>
      <label data-kind="entra">Directory (tenant) ID <span class="hint">Entra admin centre → Overview</span><input name="tenant" value="${esc(tenant)}" placeholder="00000000-0000-0000-0000-000000000000"></label>
      <label data-kind="okta">Okta domain <input name="okta_domain" value="${esc(oktaDomain)}" placeholder="yourorg.okta.com"></label>
      <label data-kind="oidc">Discovery URL <span class="hint">…/.well-known/openid-configuration</span><input name="discovery" value="${esc(p.kind === 'oidc' ? p.discovery_url : '')}"></label>
      <div class="muted small mono" id="disc"></div>
      <div class="row"><label>Client (application) ID <input name="client_id" required value="${esc(p.client_id)}"></label>
        <label>Client secret <span class="hint">${isNew ? '' : 'leave empty to keep the current one'}</span><input name="client_secret" type="password" autocomplete="new-password" ${isNew ? 'required' : ''}></label></div>
      <label>Scopes <input name="scopes" value="${esc(p.scopes)}"></label>
      <h3 style="margin-top:6px">Accounts and roles</h3>
      <label class="inline"><input type="checkbox" name="auto_provision" ${p.auto_provision ? 'checked' : ''}> Create an ITSM account the first time someone signs in</label>
      <div class="row"><label>Role for new accounts <select name="default_role">${roleOpts(p.default_role)}</select></label>
        <label>Allowed email domains <span class="hint">comma separated; empty = any</span><input name="allowed_domains" value="${esc(p.allowed_domains.join(', '))}" placeholder="dge.gov.ae"></label></div>
      <label>Role claim <span class="hint">Entra: "groups" (group object IDs) or "roles" (app roles)</span><input name="role_claim" value="${esc(p.role_claim)}"></label>
      <div><div style="font-weight:600;font-size:13px;margin-bottom:6px">Role mapping <span class="hint" style="font-weight:400;color:var(--muted)">first match wins; applied at every sign-in</span></div>
        <div id="maps" class="grid" style="gap:6px"></div>
        <button class="btn small" type="button" id="add-map" style="margin-top:6px">Add mapping</button></div>
      <label class="inline"><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''}> Show this provider on the sign-in page</label>
      <div class="actions"><button class="btn primary" type="submit">${isNew ? 'Add provider' : 'Save changes'}</button>
        <button class="btn" type="button" id="test">Test discovery</button>
        ${isNew ? '' : '<button class="btn danger" type="button" id="delete">Delete</button>'}</div>
    </form>
    <aside class="grid">
      <div class="card"><div class="card-head"><h3>Redirect URI</h3></div><div class="card-body form">
        <div class="secret-box small" id="redirect"></div>
        <div class="muted small">Register this in the provider's app registration (Entra: Authentication → Web → Redirect URIs).</div></div></div>
      <div class="card" data-kind="entra"><div class="card-head"><h3>Microsoft Entra ID setup</h3></div><div class="card-body small prose">1. Entra admin centre → App registrations → New registration.
2. Redirect URI: platform "Web", value from above.
3. Certificates &amp; secrets → New client secret; paste it here.
4. Token configuration → Add groups claim (Security groups → Group ID) to map groups to roles.
5. Copy the Application (client) ID and Directory (tenant) ID here.</div></div>
    </aside></div>`;
  const form = $('#idp-form');
  const mapRow = (m = { value: '', role: 'security' }) => {
    const row = document.createElement('div');
    row.className = 'mapping-row';
    row.innerHTML = `<input data-v placeholder="claim value, e.g. group object ID" value="${esc(m.value)}"><select data-r>${roleOpts(m.role)}</select><button class="btn small" type="button">Remove</button>`;
    $('button', row).onclick = () => row.remove();
    $('#maps').append(row);
  };
  p.role_mappings.forEach(mapRow);
  $('#add-map').onclick = () => mapRow();
  const kind = () => form.kind.value;
  const discovery = () => discoveryFor(kind(), { entra: form.tenant.value.trim(), okta: form.okta_domain.value.trim(), oidc: form.discovery.value.trim(), google: '' }[kind()]);
  const refresh = () => {
    $$('[data-kind]').forEach((el) => { el.style.display = el.dataset.kind === kind() ? '' : 'none'; });
    $('#disc').textContent = discovery() ? `Discovery: ${discovery()}` : '';
    $('#redirect').textContent = `${location.origin}/auth/oidc/${form.id.value || '<id>'}/callback`;
  };
  form.kind.addEventListener('change', () => {
    if (isNew) { form.name.value = IDP_KINDS[kind()].label; form.id.value = kind() === 'oidc' ? 'sso' : kind(); form.role_claim.value = IDP_KINDS[kind()].claim; }
    refresh();
  });
  form.addEventListener('input', refresh);
  refresh();
  $('#test').onclick = (e) => guarded(e.target, async () => {
    const r = await api('admin/idps/test', { method: 'POST', body: { discovery_url: discovery() } });
    r.ok ? toast(`Reachable. Issuer: ${r.issuer}`) : toast(`Not reachable: ${r.error}`, 'error');
  });
  $('#delete')?.addEventListener('click', (e) => guarded(e.target, async () => {
    if (!confirm(`Delete ${p.name}?`)) return;
    await api(`admin/idps/${p.id}`, { method: 'DELETE' }); toast('Provider deleted'); go('idp');
  }));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button[type=submit]', form), async () => {
      const body = {
        id: form.id.value.trim(), name: form.name.value.trim(), kind: kind(), discovery_url: discovery(),
        client_id: form.client_id.value.trim(), client_secret: form.client_secret.value || null, scopes: form.scopes.value.trim(),
        enabled: form.enabled.checked, auto_provision: form.auto_provision.checked, default_role: form.default_role.value,
        allowed_domains: form.allowed_domains.value.split(',').map((d) => d.trim()).filter(Boolean),
        role_claim: form.role_claim.value.trim() || 'groups',
        role_mappings: $$('#maps .mapping-row').map((r) => ({ value: $('[data-v]', r).value.trim(), role: $('[data-r]', r).value })).filter((m) => m.value),
      };
      if (!body.discovery_url) throw new Error(kind() === 'entra' ? 'Enter the tenant ID' : 'Enter the discovery URL');
      await api(isNew ? 'admin/idps' : `admin/idps/${p.id}`, { method: isNew ? 'POST' : 'PUT', body });
      toast(`${body.name} saved`); go('idp');
    });
  });
}

async function viewTemplates() {
  const list = await api('request/templates?include_inactive=true');
  main.innerHTML = `
    <div class="page-head"><div><h1>Request templates</h1><p class="muted">The forms employees choose from when they raise a request.</p></div>
      <div class="actions"><a class="btn primary" href="#/templates/assistant">✦ Create with AI assistant</a><a class="btn" href="#/templates/new">Blank form</a></div></div>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Form</th><th>Category</th><th>Fields</th><th>Source</th><th>Status</th><th>Updated</th></tr></thead><tbody>
      ${list.map((t) => `<tr class="rowlink" data-href="templates/${esc(t.key)}">
        <td><div style="font-weight:600">${esc(t.name)}</div><div class="muted small mono">${esc(t.key)}</div></td>
        <td style="text-transform:capitalize">${esc(t.category)}</td><td>${t.fields.length}</td>
        <td>${t.source === 'assistant' ? '<span class="tag">✦ AI assistant</span>' : esc(t.source)}</td>
        <td><span class="dot-status ${t.active ? 'on' : 'off'}"></span>${t.active ? 'Active' : 'Hidden'}</td>
        <td class="muted">${ago(t.updated_at)}</td></tr>`).join('')}
    </tbody></table></div></div>`;
  bindRowLinks();
}

const DRAFT_KEY = 'itsm_template_draft';
function readDraft() { try { const d = sessionStorage.getItem(DRAFT_KEY); sessionStorage.removeItem(DRAFT_KEY); return d ? JSON.parse(d) : null; } catch { return null; } }
function saveDraft(t) { try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(t)); } catch { /* ignore */ } }

function templatePreview(t) {
  if (!t) return '<div class="card-body muted">The proposed form appears here.</div>';
  return `<div class="card-body"><div class="muted small mono">${esc(t.key)} · ${esc(t.category)}</div>
    <h2 style="margin:4px 0">${esc(t.name)}</h2><p class="muted" style="margin:0 0 14px">${esc(t.description || '')}</p>
    <div class="form preview-form" aria-hidden="true">${t.fields.map(templateField).join('')}</div></div>`;
}

async function viewTemplateForm(key) {
  const isNew = key === 'new';
  const t = isNew ? (readDraft() || { key: '', name: '', description: '', category: 'other', active: true,
    fields: [{ key: 'details', label: 'Details', type: 'textarea', required: true, options: [], help: '', placeholder: '' }] })
    : await api(`request/templates/${key}`);
  const fromAssistant = isNew && t.source === 'assistant';
  t.fields = t.fields.map((f) => ({ options: [], help: '', placeholder: '', ...f }));
  main.innerHTML = `
    <div class="page-head"><div><a href="#/templates" class="small">← Request templates</a><h1 style="margin-top:6px">${isNew ? 'New request template' : esc(t.name)}</h1></div></div>
    <div class="split" style="grid-template-columns:minmax(0,1.4fr) minmax(0,1fr)">
      <form class="card card-body form" id="tpl-form">
        <div class="row"><label>Name <input name="name" required minlength="3" maxlength="80" value="${esc(t.name)}"></label>
          <label>Key <input name="key" required pattern="[a-z][a-z0-9-]{1,47}" value="${esc(t.key)}" ${isNew ? '' : 'readonly'}></label></div>
        <div class="row"><label>Category <select name="category">${['network', 'security', 'access', 'hardware', 'software', 'other'].map((c) => `<option${c === t.category ? ' selected' : ''}>${c}</option>`).join('')}</select></label>
          <label class="inline" style="align-self:end"><input type="checkbox" name="active" ${t.active !== false ? 'checked' : ''}> Visible to employees</label></div>
        <label>Description <input name="description" maxlength="300" value="${esc(t.description || '')}"></label>
        <h3>Fields</h3><div class="field-list" id="fields"></div>
        <div class="actions"><button class="btn small" type="button" id="add-field">Add field</button></div>
        <div class="actions" style="margin-top:6px"><button class="btn primary" type="submit">${isNew ? 'Create template' : 'Save changes'}</button></div>
      </form>
      <aside class="card" style="position:sticky;top:76px"><div class="card-head"><h3>Preview</h3></div><div id="preview"></div></aside>
    </div>`;
  const form = $('#tpl-form');
  const types = ['text', 'textarea', 'select', 'number', 'date', 'checkbox', 'email'];
  const collect = () => ({
    key: form.key.value.trim(), name: form.name.value.trim(), description: form.description.value.trim(), category: form.category.value,
    active: form.active.checked,
    fields: $$('#fields .field-row').map((r) => ({
      key: $('[data-k]', r).value.trim(), label: $('[data-l]', r).value.trim(), type: $('[data-t]', r).value,
      required: $('[data-req]', r).checked, help: $('[data-h]', r).value.trim(), placeholder: '',
      options: $('[data-t]', r).value === 'select' ? $('[data-o]', r).value.split(/[\n,]/).map((o) => o.trim()).filter(Boolean) : [],
    })),
  });
  const renderPreview = () => { $('#preview').innerHTML = templatePreview(collect()); };
  const addRow = (f) => {
    const row = document.createElement('div');
    row.className = 'field-row';
    row.innerHTML = `<input data-l placeholder="Label" value="${esc(f.label)}"><input data-k placeholder="key" value="${esc(f.key)}" class="mono">
      <select data-t>${types.map((x) => `<option${x === f.type ? ' selected' : ''}>${x}</option>`).join('')}</select>
      <label class="inline small"><input type="checkbox" data-req ${f.required ? 'checked' : ''}> Required</label>
      <div class="actions"><button class="btn small" type="button" data-up title="Move up">↑</button><button class="btn small" type="button" data-rm>Remove</button></div>
      <textarea class="opts" data-o placeholder="Options, one per line" style="min-height:60px">${esc(f.options.join('\n'))}</textarea>
      <input class="opts" data-h placeholder="Help text (optional)" value="${esc(f.help)}">`;
    const sync = () => { $('[data-o]', row).style.display = $('[data-t]', row).value === 'select' ? '' : 'none'; };
    $('[data-t]', row).addEventListener('change', sync); sync();
    $('[data-l]', row).addEventListener('input', () => {
      if (!$('[data-k]', row).dataset.touched) $('[data-k]', row).value = $('[data-l]', row).value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'f_$1').slice(0, 40);
    });
    $('[data-k]', row).addEventListener('input', () => { $('[data-k]', row).dataset.touched = '1'; });
    $('[data-rm]', row).onclick = () => { row.remove(); renderPreview(); };
    $('[data-up]', row).onclick = () => { row.previousElementSibling?.before(row); renderPreview(); };
    $('#fields').append(row);
  };
  t.fields.forEach(addRow);
  $('#add-field').onclick = () => { addRow({ key: '', label: '', type: 'text', required: false, options: [], help: '' }); renderPreview(); };
  form.addEventListener('input', renderPreview);
  form.addEventListener('change', renderPreview);
  renderPreview();
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button[type=submit]', form), async () => {
      const body = { ...collect(), source: fromAssistant ? 'assistant' : 'manual' };
      await api(isNew ? 'request/templates' : `request/templates/${t.key}`, { method: isNew ? 'POST' : 'PUT', body });
      toast(`${body.name} saved`); go('templates');
    });
  });
}

async function viewAssistant() {
  const status = await api('assistant/status').catch(() => ({ configured: false }));
  const state = { messages: [], draft: null, existing: false, busy: false };
  const intentOn = status.intent?.enabled;
  const examples = [
    'A form to request a new laptop: model choice, reason, delivery location, and when it is needed',
    'Access to a shared network drive, with read-only or read-write and a manager approval checkbox',
    'Request to whitelist a website through the web proxy',
  ];
  main.innerHTML = `
    <div class="page-head"><div><a href="#/templates" class="small">← Request templates</a><h1 style="margin-top:6px">✦ Template assistant</h1>
      <p class="muted">Describe the request; the assistant drafts the form. Nothing is saved until you choose to.</p></div>
      <div class="small muted" style="text-align:right">${status.configured ? `<span class="dot-status ${status.reachable ? 'on' : 'off'}"></span>${esc(status.model)}${status.reachable ? '' : ' (unreachable)'}` : '<span class="dot-status off"></span>No model configured'}
        <div style="margin-top:4px">${intentOn
          ? `<span class="dot-status ${status.intent.error ? 'off' : 'on'}"></span>Intent search: ${esc(status.intent.model)} over ${status.intent.templates} forms, ${status.intent.tickets} tickets${status.intent.error ? ' (sync failed)' : ''}`
          : '<span class="dot-status off"></span>Intent search off (no embedding model)'}</div></div></div>
    <div class="assistant">
      <div class="card chat"><div class="chat-log" id="log"><div class="msg assistant">Hi ${esc(ME.name.split(' ')[0])}. What should people be able to request? Describe it in a sentence or two, and I'll draft the form.</div></div>
        <div class="chips" id="chips">${examples.map((x) => `<button class="chip" type="button">${esc(x)}</button>`).join('')}</div>
        <form class="chat-input" id="chat"><textarea name="q" placeholder="e.g. Request access to the finance VLAN" required ${status.configured ? '' : 'disabled'}></textarea>
          <button class="btn primary" type="submit" ${status.configured ? '' : 'disabled'}>Send</button></form></div>
      <div class="card"><div class="card-head"><h3>Proposed form</h3><div class="actions" id="draft-actions" style="display:none">
          <button class="btn small" id="edit">Edit before saving</button><button class="btn small primary" id="save">Save template</button></div></div>
        <div id="intent"></div>
        <div id="preview">${templatePreview(null)}</div></div>
    </div>`;
  const log = $('#log'), form = $('#chat');
  const push = (role, text) => { const el = document.createElement('div'); el.className = `msg ${role}`; el.textContent = text; log.append(el); log.scrollTop = log.scrollHeight; return el; };
  const send = async (text) => {
    if (state.busy || !text.trim()) return;
    state.busy = true; $('#chips').style.display = 'none';
    state.messages.push({ role: 'user', content: text.trim() }); push('user', text.trim());
    form.q.value = ''; $('button', form).disabled = true;
    const thinking = push('note', 'Drafting…');
    try {
      const res = await api('assistant/template-chat', { method: 'POST', body: { messages: state.messages, draft: state.draft } });
      thinking.remove();
      state.messages.push({ role: 'assistant', content: res.reply }); push('assistant', res.reply);
      if (res.template) {
        state.draft = res.template; state.existing = res.existing;
        $('#preview').innerHTML = templatePreview(res.template);
        $('#draft-actions').style.display = 'flex';
        $('#save').textContent = res.existing ? 'Update existing template' : 'Save template';
      }
      if (res.intent) $('#intent').innerHTML = intentPanel(res.intent, state.draft, res.existing);
      if (res.errors?.length) push('note', `Couldn't validate: ${res.errors.slice(0, 3).join('; ')}`);
    } catch (e) { thinking.remove(); push('note', e.message); state.messages.pop(); }
    finally { state.busy = false; $('button', form).disabled = false; form.q.focus(); }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); send(form.q.value); });
  form.q.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(form.q.value); } });
  $$('#chips .chip').forEach((c) => c.addEventListener('click', () => send(c.textContent)));
  $('#save').onclick = (e) => guarded(e.target, async () => {
    const body = { ...state.draft, active: true, source: 'assistant' };
    const saved = state.existing
      ? await api(`request/templates/${state.draft.key}`, { method: 'PUT', body })
      : await api('request/templates', { method: 'POST', body });
    toast(state.existing ? `${saved.name} updated` : `${saved.name} is now available to employees`); go('templates');
  });
  $('#edit').onclick = () => {
    if (state.existing) { toast('Opening the existing template; apply the changes there'); go(`templates/${state.draft.key}`); return; }
    saveDraft({ ...state.draft, active: true, source: 'assistant' }); go('templates/new');
  };
}

// What the embedding search understood: closest existing forms and similar past tickets.
function intentPanel(intent, draft, existing) {
  if (intent.available === false) return '';
  const pct = (s) => `${Math.round(s * 100)}%`;
  const used = (x) => (x.used ? ' <span class="tag">used</span>' : '');
  const dup = intent.duplicate_of && intent.templates.find((t) => t.key === intent.duplicate_of);
  return `<div class="intent">
    ${intent.summary ? `<div class="small"><strong>Intent:</strong> ${esc(intent.summary)}</div>` : ''}
    ${dup && !existing ? `<div class="callout warn">“${esc(dup.name)}” already covers this (${pct(dup.score)} match). <a href="#/templates/${esc(dup.key)}">Open it</a>, or ask me to extend it.</div>` : ''}
    ${existing && draft ? `<div class="callout">This draft changes the existing “${esc(draft.name)}” form; saving updates it.</div>` : ''}
    <div class="intent-cols">
      <div><div class="small muted">Closest existing forms</div>${intent.templates.length
        ? intent.templates.map((t) => `<div class="small"><a href="#/templates/${esc(t.key)}">${esc(t.name)}</a> <span class="muted">${pct(t.score)}${t.active ? '' : ', inactive'}</span>${used(t)}</div>`).join('')
        : '<div class="small muted">None: new to the catalogue</div>'}</div>
      <div><div class="small muted">Similar past tickets</div>${intent.tickets.length
        ? intent.tickets.map((t) => `<div class="small"><a href="#/ticket/${esc(t.type)}/${t.id}">${esc(t.number)}</a> ${esc(t.title)} <span class="muted">${pct(t.score)}</span>${used(t)}</div>`).join('')
        : '<div class="small muted">None found</div>'}</div>
    </div></div>`;
}

async function viewAudit() {
  const rows = await api('admin/audit?limit=300');
  main.innerHTML = `
    <div class="page-head"><div><h1>Audit log</h1><p class="muted">Every change to users, roles and sign-in providers.</p></div></div>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td class="muted" title="${esc(fmtDate(r.at))}">${ago(r.at)}</td><td>${esc(r.actor)}</td><td class="mono small">${esc(r.action)}</td>
        <td>${esc(r.target || '')}</td><td class="mono small muted" style="max-width:420px;word-break:break-word">${esc(Object.keys(r.detail).length ? JSON.stringify(r.detail) : '')}</td></tr>`).join('')
      || '<tr><td colspan="5" class="empty">No admin changes yet.</td></tr>'}
    </tbody></table></div></div>`;
}

// ── Support (user): product picker, assistant chat, support request ─────────

const INDEX_LABEL = { never: 'Not indexed yet', running: 'Indexing…', ready: 'Ready', failed: 'Indexing failed' };

async function viewSupportProducts() {
  const products = await api('support/products');
  main.innerHTML = `
    <div class="page-head"><div><h1>Get support</h1>
      <p class="muted">Pick the application. The assistant checks its documentation first, and if that doesn't solve it,
        it prepares a support request for the team.</p></div></div>
    <div class="grid cols-3">${products.map((p) => `
      <a class="card type-card" href="#/support/${esc(p.key)}" style="text-decoration:none">
        <div class="icon support">?</div><h2>${esc(p.name)}</h2><div class="muted small">${esc(p.description || '')}</div>
        ${p.index_status === 'ready' ? '' : `<div class="small muted" style="margin-top:8px">${esc(INDEX_LABEL[p.index_status] || '')}</div>`}
      </a>`).join('') || '<div class="card empty">No applications are set up for support yet.</div>'}
    </div>`;
}

function sourceLinks(sources) {
  if (!sources?.length) return '';
  return `<div class="sources">${sources.map((s) => s.url
    ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">[${s.n}] ${esc(s.title)}${s.heading ? ` · ${esc(s.heading)}` : ''}</a>`
    : `<span>[${s.n}] ${esc(s.title)}</span>`).join('')}</div>`;
}

async function viewSupportChat(key) {
  const product = await api(`support/products/${key}`);
  const state = { sessionId: null, draft: null, busy: false, closed: false };
  const examples = {
    chatgpt: ['How do I create an agent?', 'How can I share a GPT with my team?', 'I can\'t see the Codex option in my workspace'],
  }[key] || [];
  main.innerHTML = `
    <div class="page-head"><div><a href="#/support" class="small">← All applications</a>
      <h1 style="margin-top:6px">${esc(product.name)} support</h1>
      <p class="muted">Describe what you're trying to do or what went wrong. Answers come from the ${esc(product.name)} documentation.</p></div></div>
    <div class="assistant">
      <div class="card chat"><div class="chat-log" id="log">
          <div class="msg assistant">Hi ${esc(ME.name.split(' ')[0])}. What do you need help with in ${esc(product.name)}?</div></div>
        <div class="chips" id="chips">${examples.map((x) => `<button class="chip" type="button">${esc(x)}</button>`).join('')}</div>
        <form class="chat-input" id="chat"><textarea name="q" placeholder="e.g. How do I create an agent?" required maxlength="4000"></textarea>
          <button class="btn primary" type="submit">Send</button></form></div>
      <div class="card" id="side"></div>
    </div>`;
  const log = $('#log'), form = $('#chat'), side = $('#side');
  const scroll = () => { log.scrollTop = log.scrollHeight; };
  const push = (role, text, extra = '') => {
    const el = document.createElement('div'); el.className = `msg ${role}`;
    el.textContent = text;
    if (extra) el.insertAdjacentHTML('beforeend', extra);
    log.append(el); scroll(); return el;
  };
  const lock = (msg) => {
    state.closed = true; form.q.disabled = true; $('button', form).disabled = true;
    if (msg) push('note', msg);
  };

  const sideIntro = () => {
    side.innerHTML = `<div class="card-head"><h3>How this works</h3></div><div class="card-body">
      <ol class="steps-list">
        <li>The assistant searches the ${esc(product.name)} documentation for your question.</li>
        <li>If the documentation answers it, you get the steps with links to the sources.</li>
        <li>If not, or if someone needs to act (access, licences, settings, a fault), it prepares a support request with your conversation attached.</li>
      </ol>
      <p class="small muted">Prefer to skip the assistant? <a href="#" id="direct">Raise a support request directly</a>.</p></div>`;
    $('#direct').onclick = (e) => { e.preventDefault(); ticketForm(null, 'direct'); };
  };

  const ticketForm = (draft, why) => {
    const d = draft || { title: '', description: '', category: 'how-to', urgency: 'medium' };
    const intro = {
      escalate: 'The documentation doesn\'t cover this, or someone needs to act on it. Check the request below and submit it.',
      unsolved: 'Sorry that didn\'t solve it. The assistant drafted a request for the support team; edit anything that\'s off.',
      direct: 'Describe the problem for the support team.',
    }[why];
    side.innerHTML = `<div class="card-head"><h3>Support request</h3></div>
      <form class="card-body form" id="sup-form">
        <div class="callout">${esc(intro)}</div>
        <label>Short summary <input name="title" required minlength="3" maxlength="200" value="${esc(d.title)}"></label>
        <div class="row">
          <label>Type of problem <select name="category">${SUPPORT_CATEGORIES.map(([v, l]) => `<option value="${v}"${v === d.category ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
          <label>Urgency <select name="urgency">${options('urgency', d.urgency)}</select></label>
        </div>
        <label>Details <textarea name="description" maxlength="10000" style="min-height:140px">${esc(d.description)}</textarea></label>
        ${state.sessionId && why !== 'direct' ? '<div class="small muted">Your conversation with the assistant is attached to the request.</div>' : ''}
        <div class="actions"><button class="btn primary" type="submit">Submit support request</button>
          ${why === 'direct' ? '<button class="btn" type="button" id="back">Back</button>' : ''}</div>
      </form>`;
    $('#back')?.addEventListener('click', sideIntro);
    const f = $('#sup-form');
    f.addEventListener('submit', (e) => {
      e.preventDefault();
      guarded($('button[type=submit]', f), async () => {
        const details = { product: key, urgency: f.urgency.value, category: f.category.value };
        if (state.sessionId && why !== 'direct') details.session_id = state.sessionId;
        const t = await api('support/tickets', { method: 'POST', body: { title: f.title.value, description: f.description.value, details } });
        toast(`${t.number} submitted. It's now with the support workflow.`);
        go(`ticket/support/${t.id}`);
      });
    });
    f.title.focus();
  };

  const feedback = () => {
    const el = push('note', '');
    el.innerHTML = `<div class="actions" style="justify-content:center">
      <button class="btn small primary" data-fb="yes">✓ This solved it</button>
      <button class="btn small" data-fb="no">I still need help</button></div>`;
    $$('[data-fb]', el).forEach((b) => b.addEventListener('click', () => guarded(b, async () => {
      if (b.dataset.fb === 'yes') {
        await api(`support/sessions/${state.sessionId}/resolve`, { method: 'POST' });
        el.remove();
        lock('Glad that helped. Nothing was raised.');
        side.innerHTML = `<div class="card-body"><h3 style="margin-top:0">Resolved</h3>
          <p class="muted">No ticket was needed.</p><a class="btn" href="#/support/${esc(key)}" onclick="setTimeout(render)">Ask something else</a></div>`;
      } else {
        el.remove();
        ticketForm(state.draft, 'unsolved');
      }
    })));
  };

  const send = async (text) => {
    text = text.trim();
    if (state.busy || state.closed || !text) return;
    state.busy = true; $('#chips').style.display = 'none';
    $$('[data-fb]', log).forEach((b) => b.closest('.msg')?.remove());
    push('user', text);
    form.q.value = ''; $('button', form).disabled = true;
    const thinking = push('note', 'Checking the documentation…');
    try {
      const res = await api('support/chat', { method: 'POST', body: { product: key, message: text, session_id: state.sessionId } });
      thinking.remove();
      state.sessionId = res.session_id; state.draft = res.ticket_draft;
      push('assistant', res.message, sourceLinks(res.sources));
      if (res.decision === 'answer') feedback();
      else if (res.decision === 'escalate') ticketForm(res.ticket_draft, 'escalate');
    } catch (e) { thinking.remove(); push('note', e.message); }
    finally { state.busy = false; if (!state.closed) { $('button', form).disabled = false; form.q.focus(); } }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); send(form.q.value); });
  form.q.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(form.q.value); } });
  $$('#chips .chip').forEach((c) => c.addEventListener('click', () => send(c.textContent)));
  sideIntro();
}

function triageCard(t) {
  const verdict = { answer: 'Answered from the documentation, but the requester still needed help',
                    escalate: 'Not covered by the documentation, or needs action', clarify: 'Stopped while clarifying' }[t.assistant_verdict] || '';
  return `<div class="card"><div class="card-head"><h2>Support assistant conversation</h2>
      ${verdict ? `<span class="tag">${esc(verdict)}</span>` : ''}</div>
    <div class="card-body chat-log" style="max-height:none">
      ${(t.conversation || []).map((m) => `<div class="msg ${m.role === 'user' ? 'user' : 'assistant'}">${esc(m.content)}${sourceLinks(m.sources)}</div>`).join('')}
    </div></div>`;
}

// ── Support products (admin) ─────────────────────────────────────────────────

async function viewSupportAdmin() {
  const [products, stats, status] = await Promise.all([
    api('support/products?include_inactive=true'), api('support/stats'), api('support/status').catch(() => ({})),
  ]);
  const st = Object.fromEntries(stats.map((s) => [s.key, s]));
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');
  main.innerHTML = `
    <div class="page-head"><div><h1>Support products</h1>
      <p class="muted">Applications employees can get support for. The assistant answers from each one's documentation before a ticket is raised.</p></div>
      <a class="btn primary" href="#/support/new">New product</a></div>
    <div class="callout" style="margin-bottom:16px">
      Chat model: <b>${esc(status.chat_model || 'not configured')}</b> ·
      Embeddings: <b>${esc(status.embedding_model || 'not configured')}</b> ·
      Vector store: <span class="dot-status ${status.vector_store_reachable ? 'on' : 'off'}"></span><b>${esc(status.vector_store || 'not configured')}</b>${status.vector_store && !status.vector_store_reachable ? ' (unreachable)' : ''}
    </div>
    <div class="card"><div class="table-wrap"><table><thead><tr>
      <th>Product</th><th>Documentation</th><th>Conversations (30 days)</th><th>Solved by assistant</th><th>Became tickets</th><th>Status</th></tr></thead><tbody>
      ${products.map((p) => { const s = st[p.key] || {}; return `<tr class="rowlink" data-href="support/${esc(p.key)}">
        <td><div style="font-weight:600">${esc(p.name)}</div><div class="muted small mono">${esc(p.key)}</div></td>
        <td><span class="dot-status ${p.index_status === 'ready' ? 'on' : p.index_status === 'failed' ? 'off' : ''}"></span>${esc(INDEX_LABEL[p.index_status])}
          <div class="muted small">${p.doc_count} pages · ${p.chunk_count} passages${p.indexed_at ? ` · ${ago(p.indexed_at)}` : ''}</div></td>
        <td>${s.conversations ?? 0}</td><td>${s.resolved_by_ai ?? 0} <span class="muted small">${pct(s.resolved_by_ai, s.conversations)}</span></td>
        <td>${s.escalated ?? 0} <span class="muted small">${pct(s.escalated, s.conversations)}</span></td>
        <td><span class="dot-status ${p.active ? 'on' : 'off'}"></span>${p.active ? 'Visible' : 'Hidden'}</td></tr>`; }).join('')
      || '<tr><td colspan="6" class="empty">No products yet.</td></tr>'}
    </tbody></table></div></div>`;
  bindRowLinks();
}

async function viewSupportProductForm(key) {
  const isNew = key === 'new';
  const p = isNew ? { key: '', name: '', description: '', seed_urls: [], scope: '', max_pages: 40, guidance: '', active: true, documents: [] }
    : await api(`support/products/${key}`);
  main.innerHTML = `
    <div class="page-head"><div><a href="#/support" class="small">← Support products</a>
      <h1 style="margin-top:6px">${isNew ? 'New support product' : esc(p.name)}</h1></div></div>
    <div class="split" style="grid-template-columns:minmax(0,1.3fr) minmax(0,1fr)">
      <form class="card card-body form" id="prod-form">
        <div class="row"><label>Name <input name="name" required minlength="2" maxlength="80" value="${esc(p.name)}"></label>
          <label>Key <input name="key" required pattern="[a-z][a-z0-9-]{1,47}" value="${esc(p.key)}" ${isNew ? '' : 'readonly'}></label></div>
        <label>Description <span class="hint">shown to employees</span><input name="description" maxlength="300" value="${esc(p.description)}"></label>
        <label>Documentation URLs <span class="hint">one per line; the crawler starts here and follows links</span>
          <textarea name="seed_urls" style="min-height:140px" class="mono small">${esc(p.seed_urls.join('\n'))}</textarea></label>
        <div class="row">
          <label>Only follow links under <span class="hint">URL prefix; empty = site + first path segment</span>
            <input name="scope" maxlength="300" value="${esc(p.scope)}" placeholder="https://help.example.com/en/articles/"></label>
          <label>Max pages <input type="number" name="max_pages" min="1" max="300" value="${p.max_pages}"></label></div>
        <label>Service desk guidance <span class="hint">your organisation's rules; they override the public documentation (e.g. who gets licences, what is disabled)</span>
          <textarea name="guidance" maxlength="20000" style="min-height:120px">${esc(p.guidance)}</textarea></label>
        <label class="inline"><input type="checkbox" name="active" ${p.active ? 'checked' : ''}> Visible to employees</label>
        <div class="actions"><button class="btn primary" type="submit">${isNew ? 'Create product' : 'Save changes'}</button></div>
        <div class="small muted">Changes to URLs or guidance take effect after re-indexing.</div>
      </form>
      <aside class="grid" style="align-content:start">
        ${isNew ? '<div class="card card-body muted">Save the product, then index its documentation.</div>' : `
        <div class="card"><div class="card-head"><h3>Documentation index</h3><button class="btn small primary" id="reindex">Re-index now</button></div>
          <div class="card-body" id="idx"></div></div>
        <div class="card"><div class="card-head"><h3>Indexed pages</h3><span class="muted small">${p.documents.length}</span></div>
          <div style="max-height:420px;overflow:auto">${p.documents.map((d) => `<div class="kb-item">
            ${d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener noreferrer" style="font-weight:600">${esc(d.title)}</a>` : `<b>${esc(d.title)}</b>`}
            <div class="muted small">${d.chunks} passages · ${Math.round(d.chars / 1000)}k characters</div></div>`).join('') || '<div class="empty">Nothing indexed yet.</div>'}</div></div>`}
      </aside>
    </div>`;
  const form = $('#prod-form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    guarded($('button[type=submit]', form), async () => {
      const body = { key: form.key.value.trim(), name: form.name.value.trim(), description: form.description.value.trim(),
        seed_urls: form.seed_urls.value.split('\n').map((u) => u.trim()).filter(Boolean), scope: form.scope.value.trim(),
        max_pages: +form.max_pages.value, guidance: form.guidance.value, active: form.active.checked };
      await api(isNew ? 'support/products' : `support/products/${p.key}`, { method: isNew ? 'POST' : 'PUT', body });
      toast(`${body.name} saved`);
      if (isNew) go(`support/${body.key}`); else render();
    });
  });
  if (isNew) return;
  const here = location.hash;
  const showIdx = (q) => {
    $('#idx').innerHTML = `<div><span class="dot-status ${q.index_status === 'ready' ? 'on' : q.index_status === 'failed' ? 'off' : ''}"></span>
      <b>${esc(INDEX_LABEL[q.index_status])}</b> ${q.index_status === 'running' ? '<span class="spin"></span>' : ''}</div>
      <div class="muted small" style="margin-top:6px">${esc(q.index_message || '')}</div>
      ${q.indexed_at ? `<div class="muted small">Last indexed ${fmtDate(q.indexed_at)}</div>` : ''}`;
    $('#reindex').disabled = q.index_status === 'running';
  };
  showIdx(p);
  const poll = async () => {
    if (location.hash !== here) return;
    const q = await api(`support/products/${p.key}`);
    if (location.hash !== here) return;
    if (q.index_status === 'running') { showIdx(q); setTimeout(poll, 3000); } else render();
  };
  if (p.index_status === 'running') setTimeout(poll, 3000);
  $('#reindex').onclick = (e) => guarded(e.target, async () => {
    await api(`support/products/${p.key}/reindex`, { method: 'POST' });
    toast('Indexing started. It takes a minute or two.');
    showIdx({ ...p, index_status: 'running', index_message: 'Starting' });
    setTimeout(poll, 2000);
  });
}

// ── Boot ─────────────────────────────────────────────────────────────────────

(async function boot() {
  const portal = PORTALS[ROLE];
  if (!portal) { location.href = '/'; return; }
  const me = await api_me();
  ME = me; STAFF = can('ticket.view_all');
  portal.nav = portal.nav.filter(([, , perm]) => !perm || can(perm));
  if (!portal.nav.some(([r]) => r === portal.home) && portal.nav.length) portal.home = portal.nav[0][0];
  document.body.classList.add(`portal-${ROLE}`);
  document.title = `${portal.name} · ITSM`;
  $('#portal-name').textContent = portal.name;
  $('#nav').innerHTML = portal.nav.map(([r, l]) => `<a href="#/${r}" data-route="${r}">${l}</a>`).join('');
  $('#me-name').textContent = me.name;
  $('#me-role').textContent = me.role_name;
  $('#me-avatar').textContent = initials(me.name);
  $('#logout').addEventListener('click', async () => {
    await fetch('/auth/logout', { method: 'POST' });
    location.href = '/login';
  });
  window.addEventListener('hashchange', render);
  render();
})();
