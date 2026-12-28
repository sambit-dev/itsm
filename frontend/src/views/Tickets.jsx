// Ticket lists (my tickets, all tickets) and the Security / Network work queues.
import { useState } from 'react';
import { PageHead, Pending, Pill, Prio, RowLink, Spinner } from '../components/ui.jsx';
import { api } from '../lib/api.js';
import { CLOSED_STATUSES, OPEN_STATUSES, TYPES } from '../lib/constants.js';
import { ago, fmtDate } from '../lib/format.js';
import { useAsync, useDebounced, useSession } from '../lib/hooks.js';

async function fetchTickets({ mine, status, q, type }) {
  const qs = new URLSearchParams();
  if (mine) qs.set('mine', 'true');
  if (status) qs.set('status', status);
  if (q) qs.set('q', q);
  const types = type ? [type] : Object.keys(TYPES);
  const lists = await Promise.all(types.map((t) => api(`${t}/tickets?${qs}`)));
  return lists.flat().sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));
}

export function TicketTable({ rows, showRequester }) {
  if (!rows.length) return <div className="empty">No tickets match.</div>;
  return (
    <div className="table-wrap"><table>
      <thead><tr><th>Number</th><th>Summary</th><th>Type</th><th>Priority</th><th>Status</th>
        {showRequester && <th>Requester</th>}<th>Updated</th></tr></thead>
      <tbody>
        {rows.map((t) => (
          <RowLink key={`${t.type}-${t.id}`} to={`ticket/${t.type}/${t.id}`}>
            <td className="mono">{t.number}</td>
            <td className="title-cell"><div>{t.title}</div></td>
            <td>{t.type_label}</td><td><Prio p={t.priority} /></td><td><Pill status={t.status} /></td>
            {showRequester && <td>{t.requester_name}</td>}
            <td className="muted" title={fmtDate(t.updated_at)}>{ago(t.updated_at)}</td>
          </RowLink>
        ))}
      </tbody>
    </table></div>
  );
}

function Seg({ options, value, onChange }) {
  return (
    <div className="seg">
      {options.map(([v, l]) => <button key={l} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>{l}</button>)}
    </div>
  );
}

export function TicketList({ which }) {
  const mine = which === 'mine';
  const [status, setStatus] = useState(OPEN_STATUSES);
  const [type, setType] = useState('');
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim());
  const { data, error } = useAsync(() => fetchTickets({ mine, status, q: dq, type }), [mine, status, dq, type]);
  return <>
    <PageHead title={mine ? 'My tickets' : 'All tickets'} sub={mine ? 'Everything you have raised.' : 'Every incident, request and change.'}>
      {mine && <a className="btn primary" href="#/new">Raise a ticket</a>}
    </PageHead>
    <div className="card">
      <div className="toolbar">
        <Seg value={status} onChange={setStatus} options={[[OPEN_STATUSES, 'Open'], [CLOSED_STATUSES, 'Closed'], ['', 'All']]} />
        <select value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          {Object.entries(TYPES).map(([t, c]) => <option key={t} value={t}>{c.label}s</option>)}
        </select>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search number or text" />
      </div>
      <div>{data === undefined ? <Pending error={error} /> : <TicketTable rows={data} showRequester={!mine} />}</div>
    </div>
  </>;
}

export function Queue() {
  const { role } = useSession();
  const isSec = role === 'security';
  const [mineOnly, setMineOnly] = useState(false);
  const stats = useAsync(() => api('workflow/stats'));
  const tasks = useAsync(() => api(`workflow/tasks${mineOnly ? '?mine=true' : ''}`), [mineOnly]);
  if (stats.data === undefined) return <Pending error={stats.error} />;
  const s = stats.data;
  return <>
    <PageHead title={isSec ? 'Approval queue' : 'Implementation queue'}
      sub={isSec ? 'Review each ticket and approve it for implementation, or reject it with a reason.'
        : 'Tickets approved by Security, ready for the Network team to implement.'} />
    <div className="grid cols-4" style={{ marginBottom: 18 }}>
      <div className="card stat"><div className="muted small">{isSec ? 'Awaiting review' : 'Ready to start'}</div><div className="value">{s.open}</div></div>
      <div className="card stat"><div className="muted small">In progress</div><div className="value">{s.in_progress}</div></div>
      <div className="card stat"><div className="muted small">{isSec ? 'Approved' : 'Implemented'}, last 7 days</div><div className="value">{s.done_7d}</div></div>
      <div className="card stat"><div className="muted small">Rejected, last 7 days</div><div className="value">{s.rejected_7d}</div></div>
    </div>
    <div className="card">
      {!isSec && <div className="toolbar"><Seg value={mineOnly} onChange={setMineOnly} options={[[false, 'Whole team'], [true, 'Assigned to me']]} /></div>}
      <div>
        {tasks.data === undefined ? (tasks.error ? <Pending error={tasks.error} /> : <div className="empty"><Spinner /></div>)
          : !tasks.data.length ? <div className="empty">Nothing waiting. Nice work.</div> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Number</th><th>Summary</th><th>Type</th><th>Priority</th><th>Requester</th><th>Waiting</th><th>State</th></tr></thead>
              <tbody>
                {tasks.data.map((t) => (
                  <RowLink key={t.id} to={`ticket/${t.ticket_type}/${t.ticket_id}`}>
                    <td className="mono">{t.ticket_number}</td><td className="title-cell"><div>{t.title}</div></td>
                    <td>{TYPES[t.ticket_type]?.label}</td><td><Prio p={t.priority} /></td><td>{t.requester_name}</td>
                    <td className="muted" title={fmtDate(t.created_at)}>{ago(t.created_at)}</td>
                    <td>{t.status === 'in_progress' ? <span className="pill s-in_progress">{t.assignee_name}</span>
                      : <span className="pill s-new">Unassigned</span>}</td>
                  </RowLink>
                ))}
              </tbody>
            </table></div>
          )}
      </div>
    </div>
  </>;
}
