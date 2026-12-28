// Request templates (admin): list, editor with live preview, and the AI template assistant.
import { useEffect, useRef, useState } from 'react';
import { TemplatePreview } from '../components/TemplateField.jsx';
import { toast } from '../components/toasts.jsx';
import { ActionButton, Dot, PageHead, Pending, RowLink, SubmitButton } from '../components/ui.jsx';
import { api } from '../lib/api.js';
import { ago, pct, slug } from '../lib/format.js';
import { useAction, useAsync, useSession } from '../lib/hooks.js';
import { go } from '../lib/router.js';

export function TemplateList() {
  const { data: list, error } = useAsync(() => api('request/templates?include_inactive=true'));
  if (list === undefined) return <Pending error={error} />;
  return <>
    <PageHead title="Request templates" sub="The forms employees choose from when they raise a request.">
      <div className="actions"><a className="btn primary" href="#/templates/assistant">✦ Create with AI assistant</a>
        <a className="btn" href="#/templates/new">Blank form</a></div>
    </PageHead>
    <div className="card"><div className="table-wrap"><table>
      <thead><tr><th>Form</th><th>Category</th><th>Fields</th><th>Source</th><th>Status</th><th>Updated</th></tr></thead>
      <tbody>
        {list.map((t) => (
          <RowLink key={t.key} to={`templates/${t.key}`}>
            <td><div style={{ fontWeight: 600 }}>{t.name}</div><div className="muted small mono">{t.key}</div></td>
            <td style={{ textTransform: 'capitalize' }}>{t.category}</td><td>{t.fields.length}</td>
            <td>{t.source === 'assistant' ? <span className="tag">✦ AI assistant</span> : t.source}</td>
            <td><Dot on={t.active} />{t.active ? 'Active' : 'Hidden'}</td>
            <td className="muted">{ago(t.updated_at)}</td>
          </RowLink>
        ))}
      </tbody>
    </table></div></div>
  </>;
}

// A draft handed from the assistant to the editor ("Edit before saving").
const DRAFT_KEY = 'itsm_template_draft';
function readDraft() {
  try { const d = sessionStorage.getItem(DRAFT_KEY); sessionStorage.removeItem(DRAFT_KEY); return d ? JSON.parse(d) : null; } catch { return null; }
}
function saveDraft(t) { try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(t)); } catch { /* ignore */ } }

const FIELD_TYPES = ['text', 'textarea', 'select', 'number', 'date', 'checkbox', 'email'];
const CATEGORIES = ['network', 'security', 'access', 'hardware', 'software', 'other'];
const BLANK = { key: '', name: '', description: '', category: 'other', active: true,
  fields: [{ key: 'details', label: 'Details', type: 'textarea', required: true, options: [], help: '', placeholder: '' }] };

export function TemplateForm({ tkey }) {
  const isNew = tkey === 'new';
  const { data, error } = useAsync(() => (isNew ? Promise.resolve(readDraft() || BLANK) : api(`request/templates/${tkey}`)), [tkey]);
  if (data === undefined) return <Pending error={error} />;
  return <TemplateEditor t={data} isNew={isNew} />;
}

let rowId = 0;
const toRow = (f) => ({ options: [], help: '', placeholder: '', ...f, _id: rowId++, _optsText: (f.options || []).join('\n'), _touched: !!f.key });

function TemplateEditor({ t, isNew }) {
  const fromAssistant = isNew && t.source === 'assistant';
  const [v, setV] = useState({ key: t.key, name: t.name, description: t.description || '', category: t.category, active: t.active !== false });
  const [rows, setRows] = useState(() => t.fields.map(toRow));
  const [busy, run] = useAction();
  const set = (k) => (e) => setV((s) => ({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const setRow = (id, patch) => setRows((list) => list.map((r) => (r._id === id ? { ...r, ...patch } : r)));

  const collect = () => ({
    key: v.key.trim(), name: v.name.trim(), description: v.description.trim(), category: v.category, active: v.active,
    fields: rows.map((r) => ({
      key: r.key.trim(), label: r.label.trim(), type: r.type, required: r.required, help: r.help.trim(), placeholder: '',
      options: r.type === 'select' ? r._optsText.split(/[\n,]/).map((o) => o.trim()).filter(Boolean) : [],
    })),
  });
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const body = { ...collect(), source: fromAssistant ? 'assistant' : 'manual' };
      await api(isNew ? 'request/templates' : `request/templates/${t.key}`, { method: isNew ? 'POST' : 'PUT', body });
      toast(`${body.name} saved`); go('templates');
    });
  };
  const moveUp = (i) => setRows((list) => { if (i === 0) return list; const l = [...list]; [l[i - 1], l[i]] = [l[i], l[i - 1]]; return l; });

  return <>
    <PageHead back="templates" backLabel="Request templates" title={isNew ? 'New request template' : t.name} />
    <div className="split" style={{ gridTemplateColumns: 'minmax(0,1.4fr) minmax(0,1fr)' }}>
      <form className="card card-body form" onSubmit={submit}>
        <div className="row">
          <label>Name <input required minLength={3} maxLength={80} value={v.name} onChange={set('name')} /></label>
          <label>Key <input required pattern="[a-z][a-z0-9\-]{1,47}" value={v.key} onChange={set('key')} readOnly={!isNew} /></label>
        </div>
        <div className="row">
          <label>Category <select value={v.category} onChange={set('category')}>{CATEGORIES.map((c) => <option key={c}>{c}</option>)}</select></label>
          <label className="inline" style={{ alignSelf: 'end' }}><input type="checkbox" checked={v.active} onChange={set('active')} /> Visible to employees</label>
        </div>
        <label>Description <input maxLength={300} value={v.description} onChange={set('description')} /></label>
        <h3>Fields</h3>
        <div className="field-list">
          {rows.map((r, i) => (
            <div key={r._id} className="field-row">
              <input placeholder="Label" value={r.label} onChange={(e) => {
                const label = e.target.value;
                setRow(r._id, r._touched ? { label } : { label, key: slug(label, '_', 40).replace(/^(\d)/, 'f_$1') });
              }} />
              <input placeholder="key" className="mono" value={r.key} onChange={(e) => setRow(r._id, { key: e.target.value, _touched: true })} />
              <select value={r.type} onChange={(e) => setRow(r._id, { type: e.target.value })}>{FIELD_TYPES.map((x) => <option key={x}>{x}</option>)}</select>
              <label className="inline small"><input type="checkbox" checked={!!r.required} onChange={(e) => setRow(r._id, { required: e.target.checked })} /> Required</label>
              <div className="actions">
                <button className="btn small" type="button" title="Move up" onClick={() => moveUp(i)}>↑</button>
                <button className="btn small" type="button" onClick={() => setRows((l) => l.filter((x) => x._id !== r._id))}>Remove</button>
              </div>
              <textarea className="opts" placeholder="Options, one per line" style={{ minHeight: 60, display: r.type === 'select' ? undefined : 'none' }}
                value={r._optsText} onChange={(e) => setRow(r._id, { _optsText: e.target.value })} />
              <input className="opts" placeholder="Help text (optional)" value={r.help} onChange={(e) => setRow(r._id, { help: e.target.value })} />
            </div>
          ))}
        </div>
        <div className="actions"><button className="btn small" type="button"
          onClick={() => setRows((l) => [...l, toRow({ key: '', label: '', type: 'text', required: false })])}>Add field</button></div>
        <div className="actions" style={{ marginTop: 6 }}><SubmitButton busy={busy}>{isNew ? 'Create template' : 'Save changes'}</SubmitButton></div>
      </form>
      <aside className="card" style={{ position: 'sticky', top: 76 }}>
        <div className="card-head"><h3>Preview</h3></div>
        <TemplatePreview t={collect()} />
      </aside>
    </div>
  </>;
}

const EXAMPLES = [
  'A form to request a new laptop: model choice, reason, delivery location, and when it is needed',
  'Access to a shared network drive, with read-only or read-write and a manager approval checkbox',
  'Request to whitelist a website through the web proxy',
];

export function TemplateAssistant() {
  const { me } = useSession();
  const status = useAsync(() => api('assistant/status').catch(() => ({ configured: false })));
  const [log, setLog] = useState([]);           // what the admin sees: { role, text }
  const [messages, setMessages] = useState([]); // what the model gets
  const [draft, setDraft] = useState(null);
  const [existing, setExisting] = useState(false);
  const [intent, setIntent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [q, setQ] = useState('');
  const logRef = useRef(null);
  const inputRef = useRef(null);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [log, busy]);
  if (status.data === undefined) return <Pending error={status.error} />;
  const s = status.data;
  const intentOn = s.intent?.enabled;

  const send = async (text) => {
    text = text.trim();
    if (busy || !text) return;
    const msgs = [...messages, { role: 'user', content: text }];
    setBusy(true); setQ('');
    setLog((l) => [...l, { role: 'user', text }]);
    try {
      const res = await api('assistant/template-chat', { method: 'POST', body: { messages: msgs, draft } });
      setMessages([...msgs, { role: 'assistant', content: res.reply }]);
      const add = [{ role: 'assistant', text: res.reply }];
      if (res.template) { setDraft(res.template); setExisting(res.existing); }
      if (res.intent) setIntent({ ...res.intent, _draft: res.template || draft, _existing: res.existing });
      if (res.errors?.length) add.push({ role: 'note', text: `Couldn't validate: ${res.errors.slice(0, 3).join('; ')}` });
      setLog((l) => [...l, ...add]);
    } catch (e) {
      setLog((l) => [...l, { role: 'note', text: e.message }]);
    } finally {
      setBusy(false); inputRef.current?.focus();
    }
  };

  return <>
    <PageHead back="templates" backLabel="Request templates" title="✦ Template assistant"
      sub="Describe the request; the assistant drafts the form. Nothing is saved until you choose to.">
      <div className="small muted" style={{ textAlign: 'right' }}>
        {s.configured ? <><Dot on={s.reachable} />{s.model}{s.reachable ? '' : ' (unreachable)'}</> : <><Dot on={false} />No model configured</>}
        <div style={{ marginTop: 4 }}>{intentOn
          ? <><Dot on={!s.intent.error} />Intent search: {s.intent.model} over {s.intent.templates} forms, {s.intent.tickets} tickets{s.intent.error ? ' (sync failed)' : ''}</>
          : <><Dot on={false} />Intent search off (no embedding model)</>}</div>
      </div>
    </PageHead>
    <div className="assistant">
      <div className="card chat">
        <div className="chat-log" ref={logRef}>
          <div className="msg assistant">Hi {me.name.split(' ')[0]}. What should people be able to request? Describe it in a sentence or two, and I&apos;ll draft the form.</div>
          {log.map((m, i) => <div key={i} className={`msg ${m.role}`}>{m.text}</div>)}
          {busy && <div className="msg note">Drafting…</div>}
        </div>
        {log.length === 0 && <div className="chips">{EXAMPLES.map((x) => <button key={x} className="chip" type="button" onClick={() => send(x)}>{x}</button>)}</div>}
        <form className="chat-input" onSubmit={(e) => { e.preventDefault(); send(q); }}>
          <textarea ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. Request access to the finance VLAN" required disabled={!s.configured}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(q); } }} />
          <button className="btn primary" type="submit" disabled={!s.configured || busy}>Send</button>
        </form>
      </div>
      <div className="card">
        <div className="card-head"><h3>Proposed form</h3>
          {draft && <div className="actions" style={{ display: 'flex' }}>
            <button className="btn small" onClick={() => {
              if (existing) { toast('Opening the existing template; apply the changes there'); go(`templates/${draft.key}`); return; }
              saveDraft({ ...draft, active: true, source: 'assistant' }); go('templates/new');
            }}>Edit before saving</button>
            <ActionButton className="btn small primary" onClick={async () => {
              const body = { ...draft, active: true, source: 'assistant' };
              const saved = existing ? await api(`request/templates/${draft.key}`, { method: 'PUT', body })
                : await api('request/templates', { method: 'POST', body });
              toast(existing ? `${saved.name} updated` : `${saved.name} is now available to employees`); go('templates');
            }}>{existing ? 'Update existing template' : 'Save template'}</ActionButton>
          </div>}
        </div>
        {intent && <IntentPanel intent={intent} draft={intent._draft} existing={intent._existing} />}
        <TemplatePreview t={draft} />
      </div>
    </div>
  </>;
}

// What the embedding search understood: closest existing forms and similar past tickets.
function IntentPanel({ intent, draft, existing }) {
  if (intent.available === false) return null;
  const Used = ({ x }) => (x.used ? <> <span className="tag">used</span></> : null);
  const dup = intent.duplicate_of && intent.templates.find((t) => t.key === intent.duplicate_of);
  return (
    <div className="intent">
      {intent.summary && <div className="small"><strong>Intent:</strong> {intent.summary}</div>}
      {dup && !existing && <div className="callout warn">“{dup.name}” already covers this ({pct(dup.score)} match). <a href={`#/templates/${dup.key}`}>Open it</a>, or ask me to extend it.</div>}
      {existing && draft && <div className="callout">This draft changes the existing “{draft.name}” form; saving updates it.</div>}
      <div className="intent-cols">
        <div><div className="small muted">Closest existing forms</div>
          {intent.templates.length ? intent.templates.map((t) => (
            <div key={t.key} className="small"><a href={`#/templates/${t.key}`}>{t.name}</a> <span className="muted">{pct(t.score)}{t.active ? '' : ', inactive'}</span><Used x={t} /></div>
          )) : <div className="small muted">None: new to the catalogue</div>}</div>
        <div><div className="small muted">Similar past tickets</div>
          {intent.tickets.length ? intent.tickets.map((t) => (
            <div key={`${t.type}-${t.id}`} className="small"><a href={`#/ticket/${t.type}/${t.id}`}>{t.number}</a> {t.title} <span className="muted">{pct(t.score)}</span><Used x={t} /></div>
          )) : <div className="small muted">None found</div>}</div>
      </div>
    </div>
  );
}
