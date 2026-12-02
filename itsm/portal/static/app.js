// ITSM portal front end: one script for the user, security and network portals.
'use strict';

const ROLE = location.pathname.split('/')[2];          // user | security | network
const STAFF = ROLE === 'security' || ROLE === 'network';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const main = $('#main');

const PORTALS = {
  user:     { name: 'Self-service portal', home: 'new',
              nav: [['new', 'Raise a ticket'], ['mine', 'My tickets'], ['kb', 'Knowledge']] },
  security: { name: 'Security portal', home: 'queue',
              nav: [['queue', 'Approval queue'], ['all', 'All tickets'], ['kb', 'Knowledge']] },
  network:  { name: 'Network portal', home: 'queue',
              nav: [['queue', 'Implementation queue'], ['all', 'All tickets'], ['kb', 'Knowledge']] },
};
const TYPES = {
  incident: { label: 'Incident', icon: '!', blurb: 'Something is broken or not working as it should.' },
  request:  { label: 'Request',  icon: '+', blurb: 'You need access, a firewall rule, a port or something new.' },
  change:   { label: 'Change',   icon: '⇄', blurb: 'A planned change to network or systems.' },
};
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
  rollback_plan: 'Rollback plan', planned_start: 'Planned start', planned_end: 'Planned end',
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
  [/^new\/(incident|request|change)$/, (m) => viewNewForm(m[1])],
  [/^(mine|all)$/, (m) => viewList(m[1])],
  [/^queue$/, () => viewQueue()],
  [/^ticket\/(incident|request|change)\/(\d+)$/, (m) => viewTicket(m[1], +m[2])],
  [/^kb$/, () => viewKb()],
  [/^kb\/new$/, () => viewKbForm()],
  [/^kb\/(\d+)$/, (m) => viewArticle(+m[1])],
  [/^kb\/(\d+)\/edit$/, (m) => viewKbForm(+m[1])],
];

async function render() {
  const path = location.hash.replace(/^#\/?/, '') || PORTALS[ROLE].home;
  const top = path.split('/')[0] === 'ticket' ? (STAFF ? 'all' : 'mine') : path.split('/')[0];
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
    <div class="grid cols-3">
      ${Object.entries(TYPES).map(([t, c]) => `
        <button class="card type-card" data-type="${t}">
          <div class="icon ${t}">${c.icon}</div>
          <h2>Report ${t === 'incident' ? 'an' : 'a'} ${c.label.toLowerCase()}</h2>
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
  if (type === 'request') return `
    <div class="row">
      <label>What do you need? <select name="item">${options('item', 'firewall_rule')}</select></label>
      <label>Urgency <select name="urgency">${options('urgency', 'medium')}</select></label>
    </div>
    <div class="row">
      <label>Needed by <span class="hint">optional</span><input type="date" name="needed_by"></label><div></div>
    </div>
    <label>Business justification <textarea name="justification" maxlength="2000" placeholder="Why is this needed, and for how long?"></textarea></label>`;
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

function viewNewForm(type) {
  const c = TYPES[type];
  main.innerHTML = `
    <div class="page-head"><div><a href="#/new" class="small">← All ticket types</a>
      <h1 style="margin-top:6px">New ${c.label.toLowerCase()}</h1><p class="muted">${c.blurb}</p></div></div>
    <div class="split">
      <form class="card card-body form" id="ticket-form">
        <label>Short summary <input name="title" required minlength="3" maxlength="200" autofocus></label>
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
  if (STAFF && task && task.team === ROLE) {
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
  const details = Object.entries(ticket.details || {});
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
      ${STAFF ? '<a class="btn primary" href="#/kb/new">New article</a>' : ''}</div>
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
      <div class="ticket-head"><h1>${esc(a.title)}</h1>${STAFF ? `<a class="btn small" href="#/kb/${a.id}/edit">Edit</a>` : ''}</div>
      <div class="muted small" style="margin:6px 0 18px">By ${esc(a.author_name)} · updated ${fmtDate(a.updated_at)} · ${a.views} views</div>
      <div class="prose-blocks">${a.body.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`).join('')}</div>
      ${a.tags.length ? `<div class="actions" style="margin-top:8px">${a.tags.map((t) => `<span class="tag">#${esc(t)}</span>`).join('')}</div>` : ''}
      ${STAFF ? '' : `<div class="muted small" style="margin-top:20px">Didn't solve it? <a href="#/new">Raise a ticket</a>.</div>`}
    </div></article>`;
}

async function viewKbForm(id) {
  const a = id ? await api(`knowledge/articles/${id}`) : { title: '', body: '', category: ROLE, tags: [], status: 'published' };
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

// ── Boot ─────────────────────────────────────────────────────────────────────

(async function boot() {
  const portal = PORTALS[ROLE];
  if (!portal) { location.href = '/'; return; }
  const me = await api_me();
  document.body.classList.add(`portal-${ROLE}`);
  document.title = `${portal.name} · ITSM`;
  $('#portal-name').textContent = portal.name;
  $('#nav').innerHTML = portal.nav.map(([r, l]) => `<a href="#/${r}" data-route="${r}">${l}</a>`).join('');
  $('#me-name').textContent = me.name;
  $('#me-role').textContent = { user: 'Employee', security: 'Security team', network: 'Network team' }[me.role];
  $('#me-avatar').textContent = initials(me.name);
  $('#logout').addEventListener('click', async () => {
    await fetch('/auth/logout', { method: 'POST' });
    location.href = '/login';
  });
  window.addEventListener('hashchange', render);
  render();
})();
