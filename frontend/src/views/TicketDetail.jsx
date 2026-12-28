// One ticket: progress stepper, actions for the team that holds it, activity, details.
import { useState } from 'react';
import { toast } from '../components/toasts.jsx';
import { ActionButton, Pending, Pill, Prio, SubmitButton } from '../components/ui.jsx';
import { api } from '../lib/api.js';
import { FIELD_LABELS, OPTIONS, SUPPORT_CATEGORIES, optionLabel } from '../lib/constants.js';
import { fmtDate, initials } from '../lib/format.js';
import { useAction, useAsync, useSession } from '../lib/hooks.js';
import { TriageCard } from './Support.jsx';

function Stepper({ wf, ticket }) {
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
  return (
    <div className="stepper">
      {steps.map((s, i) => (
        <div key={i} className={`step ${s.state}`}><div className="dot">{s.icon}</div><div className="label">{s.label}</div><div className="sub">{s.sub}</div></div>
      ))}
    </div>
  );
}

function FieldValue({ k, value }) {
  if (value === null || value === undefined || value === '') return <span className="muted">—</span>;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (k === 'impact') return optionLabel('impact', value);
  if (k === 'urgency' && typeof value === 'number') return optionLabel('urgency_num', value);
  if (k in OPTIONS) return optionLabel(k, value);
  if (k === 'planned_start' || k === 'planned_end') return fmtDate(value);
  return <span className="prose">{typeof value === 'object' ? JSON.stringify(value) : String(value)}</span>;
}

function Activity({ wf, comments }) {
  const items = [];
  for (const e of wf?.events || []) {
    const who = e.actor_name, step = e.step_name || '';
    const map = {
      submitted: ['↑', '', `${who} submitted the ticket`],
      step_opened: ['→', '', `${step} started: ${e.note || ''}`],
      started: ['▶', '', `${who} started work on ${step}`],
      approved: ['✓', 'ok', `${who} approved (${step})`],
      completed: e.step_name ? ['✓', 'ok', `${who} completed ${step}`] : ['✓', 'ok', 'Workflow complete. Ticket resolved'],
      rejected: ['✕', 'bad', `${who} rejected the ticket (${step})`],
      cancelled: ['–', '', `${who} cancelled the ticket`],
    }[e.action] || ['•', '', `${who}: ${e.action}`];
    const showNote = e.note && e.action !== 'step_opened';
    items.push({ at: e.at, key: `e${e.id ?? items.length}`, el: <>
      <div className={`tl-icon ${map[1]}`}>{map[0]}</div>
      <div><div>{map[2]}</div>{showNote && <div className="tl-note">{e.note}</div>}<div className="muted small">{fmtDate(e.at)}</div></div>
    </> });
  }
  for (const c of comments) {
    items.push({ at: c.created_at, key: `c${c.id ?? items.length}`, el: <>
      <div className="tl-icon chat">{initials(c.author_name)}</div>
      <div>
        <div><strong>{c.author_name}</strong> <span className="muted small">{c.author_role}</span></div>
        <div className="tl-note">{c.body}</div><div className="muted small">{fmtDate(c.created_at)}</div>
      </div>
    </> });
  }
  items.sort((a, b) => new Date(a.at) - new Date(b.at));
  return <ul className="timeline">{items.map((i) => <li key={i.key}>{i.el}</li>)}</ul>;
}

function ActionPanel({ type, id, wf, ticket, me, reload }) {
  const { role, staff, can } = useSession();
  const [note, setNote] = useState('');
  const task = (wf?.tasks || []).find((t) => ['open', 'in_progress'].includes(t.status));

  const decide = async (action) => {
    if (action === 'reject' && !note.trim()) throw new Error('Please give a reason for the rejection');
    await api(`workflow/tasks/${task.id}/decision`, { method: 'POST', body: { action, note } });
    toast({ approve: `${ticket.number} approved and sent to the Network team`, reject: `${ticket.number} rejected`,
      complete: `${ticket.number} implemented and resolved` }[action]);
    await reload();
  };

  if (task && task.team === role && can(task.kind === 'approval' ? 'workflow.approve' : 'workflow.implement')) {
    if (task.kind === 'approval') return (
      <div className="card action-panel">
        <div className="card-head"><h2>Security review</h2><Prio p={ticket.priority} /></div>
        <div className="card-body form">
          <label>Decision note <span className="hint">required when rejecting; visible to the requester</span>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Approved for 90 days, restricted to the listed source range" /></label>
          <div className="actions">
            <ActionButton className="btn ok" onClick={() => decide('approve')}>Approve for implementation</ActionButton>
            <ActionButton className="btn danger" onClick={() => decide('reject')}>Reject</ActionButton>
          </div>
        </div>
      </div>
    );
    return (
      <div className="card action-panel">
        <div className="card-head"><h2>Implementation</h2>
          {task.status === 'in_progress' && <span className="muted small">Assigned to {task.assignee_name}</span>}</div>
        <div className="card-body form">
          {task.status === 'open' && <div className="actions">
            <ActionButton onClick={async () => {
              await api(`workflow/tasks/${task.id}/start`, { method: 'POST' });
              toast(`You're now working on ${ticket.number}`);
              await reload();
            }}>Start work (assign to me)</ActionButton>
          </div>}
          <label>Implementation notes <span className="hint">what was done, visible to the requester</span>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Rule added on fw-core-01, verified with the requester" /></label>
          <div className="actions"><ActionButton className="btn ok" onClick={() => decide('complete')}>Mark as implemented</ActionButton></div>
        </div>
      </div>
    );
  }
  if (!staff && ticket.requester === me.username && ticket.status === 'pending_approval') return (
    <div className="card card-body actions" style={{ justifyContent: 'space-between' }}>
      <span className="muted">Changed your mind? You can cancel until Security has reviewed it.</span>
      <ActionButton className="btn danger" onClick={async () => {
        if (!confirm('Cancel this ticket?')) return;
        await api(`${type}/tickets/${id}/cancel`, { method: 'POST' });
        toast(`${ticket.number} cancelled`);
        await reload();
      }}>Cancel ticket</ActionButton>
    </div>
  );
  return null;
}

export default function TicketDetail({ type, id }) {
  const { me, staff } = useSession();
  const { data, error, reload } = useAsync(() => Promise.all([
    api(`${type}/tickets/${id}`), api(`${type}/tickets/${id}/comments`),
    api(`workflow/instances/by-ticket/${type}/${id}`).catch(() => null),
  ]), [type, id]);
  const [comment, setComment] = useState('');
  const [busy, run] = useAction();
  if (data === undefined) return <Pending error={error} />;
  const [ticket, comments, wf] = data;

  const raw = { ...(ticket.details || {}) };
  const answers = Array.isArray(raw.answers) ? raw.answers : [];
  const triage = raw.ai_triage;
  delete raw.answers; delete raw.template; delete raw.ai_triage; delete raw.product;
  if (raw.template_name) { raw.form = raw.template_name; delete raw.template_name; }
  if (type === 'support' && raw.category) raw.category = SUPPORT_CATEGORIES.find(([v]) => v === raw.category)?.[1] ?? raw.category;
  const details = [...Object.entries(raw), ...answers.map((a) => [a.label, a.value])];

  const addComment = (e) => {
    e.preventDefault();
    run(async () => {
      await api(`${type}/tickets/${id}/comments`, { method: 'POST', body: { body: comment } });
      setComment('');
      reload();
    });
  };

  return <>
    <div className="page-head" style={{ display: 'block' }}>
      <a href={`#/${staff ? 'all' : 'mine'}`} className="small"
        onClick={(e) => { if (history.length > 1) { e.preventDefault(); history.back(); } }}>← Back</a>
    </div>
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-body ticket-head">
        <div>
          <div className="meta"><span className="mono muted">{ticket.number}</span><span className="tag">{ticket.type_label}</span>
            <Prio p={ticket.priority} /> <Pill status={ticket.status} /></div>
          <h1>{ticket.title}</h1>
          <div className="muted small" style={{ marginTop: 4 }}>Raised by {ticket.requester_name} · {fmtDate(ticket.created_at)}</div>
        </div>
      </div>
      <Stepper wf={wf} ticket={ticket} />
    </div>
    <div className="split">
      <div className="grid">
        <div><ActionPanel key={`${ticket.status}-${ticket.updated_at}`} type={type} id={id} wf={wf} ticket={ticket} me={me} reload={reload} /></div>
        <div className="card"><div className="card-head"><h2>Description</h2></div>
          <div className="card-body prose">{ticket.description || <span className="muted">No description.</span>}</div></div>
        {triage && <TriageCard t={triage} />}
        <div className="card"><div className="card-head"><h2>Activity</h2></div><div className="card-body">
          <Activity wf={wf} comments={comments} />
          <form className="form" style={{ marginTop: 12 }} onSubmit={addComment}>
            <textarea value={comment} onChange={(e) => setComment(e.target.value)} required maxLength={5000}
              placeholder={`Add a comment for ${staff ? 'the requester and other teams' : 'the support teams'}`} />
            <div className="actions"><SubmitButton busy={busy}>Add comment</SubmitButton></div>
          </form>
        </div></div>
      </div>
      <aside className="card"><div className="card-head"><h2>Details</h2></div><div className="card-body">
        <dl className="fields">
          <dt>Number</dt><dd className="mono">{ticket.number}</dd>
          <dt>Requester</dt><dd>{ticket.requester_name}</dd>
          <dt>Priority</dt><dd><Prio p={ticket.priority} /></dd>
          {details.map(([k, v], i) => [
            <dt key={`t${i}`}>{FIELD_LABELS[k] || k}</dt>, <dd key={`d${i}`}><FieldValue k={k} value={v} /></dd>,
          ])}
          <dt>Updated</dt><dd>{fmtDate(ticket.updated_at)}</dd>
        </dl>
      </div></aside>
    </div>
  </>;
}
