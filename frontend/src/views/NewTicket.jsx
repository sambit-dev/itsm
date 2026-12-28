// Raise a ticket (user portal): type picker, request catalogue, the ticket form.
import { useEffect, useRef, useState } from 'react';
import KbList from '../components/KbList.jsx';
import TemplateField from '../components/TemplateField.jsx';
import { toast } from '../components/toasts.jsx';
import { Options, PageHead, Pending, SubmitButton } from '../components/ui.jsx';
import { api, formValues } from '../lib/api.js';
import { OPEN_STATUSES, TYPES } from '../lib/constants.js';
import { useAction, useAsync, useDebounced } from '../lib/hooks.js';
import { go } from '../lib/router.js';

export function NewTicket() {
  const open = useAsync(() => Promise.all(Object.keys(TYPES).map((t) => api(`${t}/tickets?mine=true&status=${OPEN_STATUSES}`)))
    .then((lists) => lists.flat()));
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim());
  const kb = useAsync(() => (dq.length < 3 ? Promise.resolve(null) : api(`knowledge/articles?q=${encodeURIComponent(dq)}&limit=5`)), [dq]);
  if (open.data === undefined) return <Pending error={open.error} />;
  const n = open.data.length;
  return <>
    <PageHead title="How can we help?" sub="Every ticket is reviewed by Security and then implemented by the Network team.">
      {n > 0 && <a className="btn" href="#/mine">{n} open ticket{n > 1 ? 's' : ''} →</a>}
    </PageHead>
    <div className="grid cols-4">
      {Object.entries(TYPES).map(([t, c]) => (
        <button key={t} className="card type-card" onClick={() => go(`new/${t}`)}>
          <div className={`icon ${t}`}>{c.icon}</div>
          <h2>{t === 'support' ? 'Get support' : `Report ${t === 'incident' ? 'an' : 'a'} ${c.label.toLowerCase()}`}</h2>
          <div className="muted">{c.blurb}</div>
        </button>
      ))}
    </div>
    <div className="card" style={{ marginTop: 20 }}>
      <div className="card-head"><h2>Search the knowledge base first</h2><a href="#/kb" className="small">Browse all articles</a></div>
      <div className="card-body"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. VPN keeps disconnecting" /></div>
      <div>{kb.data && <KbList items={kb.data} />}</div>
    </div>
  </>;
}

export function Catalogue() {
  const { data, error } = useAsync(() => api('request/templates'));
  if (data === undefined) return <Pending error={error} />;
  const groups = {};
  for (const t of data) (groups[t.category] ||= []).push(t);
  return <>
    <PageHead back="new" backLabel="All ticket types" title="What do you need?" sub="Pick the form that fits; Security reviews every request." />
    {Object.keys(groups).length ? Object.entries(groups).map(([cat, list]) => (
      <div key={cat}>
        <h3 className="muted" style={{ margin: '18px 0 10px', textTransform: 'capitalize' }}>{cat}</h3>
        <div className="grid cols-3">
          {list.map((t) => (
            <a key={t.key} className="card type-card" href={`#/new/request/${t.key}`} style={{ textDecoration: 'none' }}>
              <h2 style={{ fontSize: 15 }}>{t.name}</h2><div className="muted small">{t.description || ''}</div>
            </a>
          ))}
        </div>
      </div>
    )) : <div className="card empty">No request forms are available yet.</div>}
  </>;
}

function TypeFields({ type }) {
  if (type === 'incident') return <>
    <div className="row">
      <label>Category <select name="category" defaultValue="network"><Options name="category" /></select></label>
      <label>Affected service <span className="hint">e.g. VPN, Wi-Fi floor 3, email</span><input name="affected_service" maxLength={200} /></label>
    </div>
    <div className="row">
      <label>Who is affected? <select name="impact" defaultValue="3"><Options name="impact" /></select></label>
      <label>How urgent is it? <select name="urgency" defaultValue="3"><Options name="urgency_num" /></select></label>
    </div>
  </>;
  if (type === 'request') return <label>Urgency <select name="urgency" defaultValue="medium"><Options name="urgency" /></select></label>;
  return <>
    <div className="row">
      <label>Change type <select name="change_type" defaultValue="normal"><Options name="change_type" /></select></label>
      <label>Risk <select name="risk" defaultValue="medium"><Options name="risk" /></select></label>
    </div>
    <label>Affected system <span className="hint">device, service or site</span><input name="affected_ci" maxLength={200} /></label>
    <div className="row">
      <label>Planned start <input type="datetime-local" name="planned_start" /></label>
      <label>Planned end <input type="datetime-local" name="planned_end" /></label>
    </div>
    <label>Implementation plan <textarea name="implementation_plan" maxLength={5000} required /></label>
    <label>Rollback plan <textarea name="rollback_plan" maxLength={5000} required /></label>
  </>;
}

export function NewTicketForm({ type, templateKey }) {
  const c = TYPES[type];
  const tpl = useAsync(() => (templateKey ? api(`request/templates/${templateKey}`) : Promise.resolve(null)), [templateKey]);
  const formRef = useRef(null);
  const [text, setText] = useState('');
  const q = useDebounced(text, 450);
  const [suggestions, setSuggestions] = useState(null);
  const [busy, run] = useAction();

  useEffect(() => {
    if (q.length < 3) return;
    let live = true;
    api(`knowledge/suggest?q=${encodeURIComponent(q.slice(0, 300))}`).then((items) => live && setSuggestions(items), () => {});
    return () => { live = false; };
  }, [q]);

  if (tpl.data === undefined) return <Pending error={tpl.error} />;
  const t = tpl.data;
  const onInput = () => { const f = formRef.current; setText(`${f.title.value} ${f.description.value}`.trim()); };
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const { title, description = '', ...details } = formValues(formRef.current);
      if (details.impact) details.impact = +details.impact;
      if (type === 'incident') details.urgency = +details.urgency;
      if (t) {
        const fields = {};
        for (const [k, v] of Object.entries(details)) if (k.startsWith('f_')) { fields[k.slice(2)] = v; delete details[k]; }
        Object.assign(details, { template: t.key, fields });
      }
      const created = await api(`${type}/tickets`, { method: 'POST', body: { title, description, details } });
      toast(`${created.number} submitted. It's now waiting for security approval.`);
      go(`ticket/${type}/${created.id}`);
    });
  };

  return <>
    <PageHead back={t ? 'new/request' : 'new'} backLabel={t ? 'All request forms' : 'All ticket types'}
      title={t ? t.name : `New ${c.label.toLowerCase()}`} sub={t ? (t.description || c.blurb) : c.blurb} />
    <div className="split">
      <form className="card card-body form" ref={formRef} onSubmit={submit} onInput={onInput}>
        <label>Short summary <input name="title" required minLength={3} maxLength={200} autoFocus defaultValue={t ? `${t.name}: ` : ''} /></label>
        {t && t.fields.map((f) => <TemplateField key={f.key} f={f} />)}
        <TypeFields type={type} />
        <label>Description <span className="hint">what happened, what you expected, anything you&apos;ve tried</span>
          <textarea name="description" maxLength={10000} /></label>
        <div className="actions">
          <SubmitButton busy={busy}>Submit {c.label.toLowerCase()}</SubmitButton>
          <a className="btn" href="#/new">Cancel</a>
        </div>
      </form>
      <aside className="card suggest">
        <div className="card-head"><h3>These articles may help</h3></div>
        <div>
          {suggestions === null ? <div className="card-body muted small">Start typing a summary to see related articles.</div>
            : suggestions.length ? <KbList items={suggestions} />
              : <div className="card-body muted small">No matching articles. Go ahead and submit.</div>}
        </div>
      </aside>
    </div>
  </>;
}
