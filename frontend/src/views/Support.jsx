// Support: the employee's assistant chat (documentation first, then a support request),
// and the admin's support products with their documentation index.
import { useEffect, useRef, useState } from 'react';
import { toast } from '../components/toasts.jsx';
import { ActionButton, Dot, Options, PageHead, Pending, RowLink, Spinner, SubmitButton } from '../components/ui.jsx';
import { api } from '../lib/api.js';
import { INDEX_LABEL, SUPPORT_CATEGORIES } from '../lib/constants.js';
import { ago, fmtDate } from '../lib/format.js';
import { useAction, useAsync, useSession } from '../lib/hooks.js';
import { go } from '../lib/router.js';

export function SourceLinks({ sources }) {
  if (!sources?.length) return null;
  return (
    <div className="sources">
      {sources.map((s) => (s.url
        ? <a key={s.n} href={s.url} target="_blank" rel="noopener noreferrer">[{s.n}] {s.title}{s.heading ? ` · ${s.heading}` : ''}</a>
        : <span key={s.n}>[{s.n}] {s.title}</span>))}
    </div>
  );
}

export function TriageCard({ t }) {
  const verdict = { answer: 'Answered from the documentation, but the requester still needed help',
    escalate: 'Not covered by the documentation, or needs action', clarify: 'Stopped while clarifying' }[t.assistant_verdict] || '';
  return (
    <div className="card">
      <div className="card-head"><h2>Support assistant conversation</h2>{verdict && <span className="tag">{verdict}</span>}</div>
      <div className="card-body chat-log" style={{ maxHeight: 'none' }}>
        {(t.conversation || []).map((m, i) => (
          <div key={i} className={`msg ${m.role === 'user' ? 'user' : 'assistant'}`}>{m.content}<SourceLinks sources={m.sources} /></div>
        ))}
      </div>
    </div>
  );
}

// ── Employee ─────────────────────────────────────────────────────────────────

export function SupportProducts() {
  const { data: products, error } = useAsync(() => api('support/products'));
  if (products === undefined) return <Pending error={error} />;
  return <>
    <PageHead title="Get support" sub="Pick the application. The assistant checks its documentation first, and if that doesn't solve it, it prepares a support request for the team." />
    <div className="grid cols-3">
      {products.length ? products.map((p) => (
        <a key={p.key} className="card type-card" href={`#/support/${p.key}`} style={{ textDecoration: 'none' }}>
          <div className="icon support">?</div><h2>{p.name}</h2><div className="muted small">{p.description || ''}</div>
          {p.index_status !== 'ready' && <div className="small muted" style={{ marginTop: 8 }}>{INDEX_LABEL[p.index_status] || ''}</div>}
        </a>
      )) : <div className="card empty">No applications are set up for support yet.</div>}
    </div>
  </>;
}

const EXAMPLES = { chatgpt: ['How do I create an agent?', 'How can I share a GPT with my team?', 'I can\'t see the Codex option in my workspace'] };
const INTRO = {
  escalate: 'The documentation doesn\'t cover this, or someone needs to act on it. Check the request below and submit it.',
  unsolved: 'Sorry that didn\'t solve it. The assistant drafted a request for the support team; edit anything that\'s off.',
  direct: 'Describe the problem for the support team.',
};

export function SupportChat({ pkey }) {
  const { me, refresh } = useSession();
  const product = useAsync(() => api(`support/products/${pkey}`), [pkey]);
  const [log, setLog] = useState([]);       // { role, text, sources } and { role: 'feedback' }
  const [sessionId, setSessionId] = useState(null);
  const [draft, setDraft] = useState(null);
  const [side, setSide] = useState({ mode: 'intro' }); // intro | form (draft, why) | resolved
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState(false);
  const [q, setQ] = useState('');
  const logRef = useRef(null);
  const inputRef = useRef(null);
  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [log, busy]);
  if (product.data === undefined) return <Pending error={product.error} />;
  const p = product.data;
  const examples = EXAMPLES[pkey] || [];

  const send = async (text) => {
    text = text.trim();
    if (busy || closed || !text) return;
    setBusy(true); setQ('');
    setLog((l) => [...l.filter((m) => m.role !== 'feedback'), { role: 'user', text }]);
    try {
      const res = await api('support/chat', { method: 'POST', body: { product: pkey, message: text, session_id: sessionId } });
      setSessionId(res.session_id); setDraft(res.ticket_draft);
      setLog((l) => [...l, { role: 'assistant', text: res.message, sources: res.sources },
        ...(res.decision === 'answer' ? [{ role: 'feedback' }] : [])]);
      if (res.decision === 'escalate') setSide({ mode: 'form', draft: res.ticket_draft, why: 'escalate' });
    } catch (e) {
      setLog((l) => [...l, { role: 'note', text: e.message }]);
    } finally {
      setBusy(false); setTimeout(() => inputRef.current?.focus());
    }
  };
  const solved = async () => {
    await api(`support/sessions/${sessionId}/resolve`, { method: 'POST' });
    setClosed(true);
    setLog((l) => [...l.filter((m) => m.role !== 'feedback'), { role: 'note', text: 'Glad that helped. Nothing was raised.' }]);
    setSide({ mode: 'resolved' });
  };
  const unsolved = () => {
    setLog((l) => l.filter((m) => m.role !== 'feedback'));
    setSide({ mode: 'form', draft, why: 'unsolved' });
  };

  return <>
    <PageHead back="support" backLabel="All applications" title={`${p.name} support`}
      sub={`Describe what you're trying to do or what went wrong. Answers come from the ${p.name} documentation.`} />
    <div className="assistant">
      <div className="card chat">
        <div className="chat-log" ref={logRef}>
          <div className="msg assistant">Hi {me.name.split(' ')[0]}. What do you need help with in {p.name}?</div>
          {log.map((m, i) => (m.role === 'feedback' ? (
            <div key={i} className="msg note"><div className="actions" style={{ justifyContent: 'center' }}>
              <ActionButton className="btn small primary" onClick={solved}>✓ This solved it</ActionButton>
              <button className="btn small" onClick={unsolved}>I still need help</button>
            </div></div>
          ) : <div key={i} className={`msg ${m.role}`}>{m.text}<SourceLinks sources={m.sources} /></div>))}
          {busy && <div className="msg note">Checking the documentation…</div>}
        </div>
        {log.length === 0 && <div className="chips">{examples.map((x) => <button key={x} className="chip" type="button" onClick={() => send(x)}>{x}</button>)}</div>}
        <form className="chat-input" onSubmit={(e) => { e.preventDefault(); send(q); }}>
          <textarea ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="e.g. How do I create an agent?" required maxLength={4000}
            disabled={closed} onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(q); } }} />
          <button className="btn primary" type="submit" disabled={busy || closed}>Send</button>
        </form>
      </div>
      <div className="card">
        {side.mode === 'intro' && <>
          <div className="card-head"><h3>How this works</h3></div>
          <div className="card-body">
            <ol className="steps-list">
              <li>The assistant searches the {p.name} documentation for your question.</li>
              <li>If the documentation answers it, you get the steps with links to the sources.</li>
              <li>If not, or if someone needs to act (access, licences, settings, a fault), it prepares a support request with your conversation attached.</li>
            </ol>
            <p className="small muted">Prefer to skip the assistant? <a href="#" onClick={(e) => { e.preventDefault(); setSide({ mode: 'form', draft: null, why: 'direct' }); }}>Raise a support request directly</a>.</p>
          </div>
        </>}
        {side.mode === 'form' && <SupportRequestForm key={`${side.why}-${sessionId}`} pkey={pkey} draft={side.draft} why={side.why}
          sessionId={sessionId} onBack={() => setSide({ mode: 'intro' })} />}
        {side.mode === 'resolved' && <div className="card-body">
          <h3 style={{ marginTop: 0 }}>Resolved</h3><p className="muted">No ticket was needed.</p>
          <button className="btn" onClick={refresh}>Ask something else</button>
        </div>}
      </div>
    </div>
  </>;
}

function SupportRequestForm({ pkey, draft, why, sessionId, onBack }) {
  const d = draft || { title: '', description: '', category: 'how-to', urgency: 'medium' };
  const formRef = useRef(null);
  const [busy, run] = useAction();
  const attach = sessionId && why !== 'direct';
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const f = formRef.current;
      const details = { product: pkey, urgency: f.urgency.value, category: f.category.value };
      if (attach) details.session_id = sessionId;
      const t = await api('support/tickets', { method: 'POST', body: { title: f.title.value, description: f.description.value, details } });
      toast(`${t.number} submitted. It's now with the support workflow.`);
      go(`ticket/support/${t.id}`);
    });
  };
  return <>
    <div className="card-head"><h3>Support request</h3></div>
    <form className="card-body form" ref={formRef} onSubmit={submit}>
      <div className="callout">{INTRO[why]}</div>
      <label>Short summary <input name="title" required minLength={3} maxLength={200} defaultValue={d.title} autoFocus /></label>
      <div className="row">
        <label>Type of problem <select name="category" defaultValue={d.category}>
          {SUPPORT_CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        <label>Urgency <select name="urgency" defaultValue={d.urgency}><Options name="urgency" /></select></label>
      </div>
      <label>Details <textarea name="description" maxLength={10000} style={{ minHeight: 140 }} defaultValue={d.description} /></label>
      {attach && <div className="small muted">Your conversation with the assistant is attached to the request.</div>}
      <div className="actions"><SubmitButton busy={busy}>Submit support request</SubmitButton>
        {why === 'direct' && <button className="btn" type="button" onClick={onBack}>Back</button>}</div>
    </form>
  </>;
}

// ── Admin ────────────────────────────────────────────────────────────────────

const ratio = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : '—');
const indexDot = (s) => (s === 'ready' ? true : s === 'failed' ? false : undefined);

export function SupportAdmin() {
  const { data, error } = useAsync(() => Promise.all([
    api('support/products?include_inactive=true'), api('support/stats'), api('support/status').catch(() => ({})),
  ]));
  if (data === undefined) return <Pending error={error} />;
  const [products, stats, status] = data;
  const st = Object.fromEntries(stats.map((s) => [s.key, s]));
  return <>
    <PageHead title="Support products" sub="Applications employees can get support for. The assistant answers from each one's documentation before a ticket is raised.">
      <a className="btn primary" href="#/support/new">New product</a>
    </PageHead>
    <div className="callout" style={{ marginBottom: 16 }}>
      Chat model: <b>{status.chat_model || 'not configured'}</b> ·{' '}
      Embeddings: <b>{status.embedding_model || 'not configured'}</b> ·{' '}
      Vector store: <Dot on={!!status.vector_store_reachable} /><b>{status.vector_store || 'not configured'}</b>
      {status.vector_store && !status.vector_store_reachable ? ' (unreachable)' : ''}
    </div>
    <div className="card"><div className="table-wrap"><table>
      <thead><tr><th>Product</th><th>Documentation</th><th>Conversations (30 days)</th><th>Solved by assistant</th><th>Became tickets</th><th>Status</th></tr></thead>
      <tbody>
        {products.length ? products.map((p) => { const s = st[p.key] || {}; return (
          <RowLink key={p.key} to={`support/${p.key}`}>
            <td><div style={{ fontWeight: 600 }}>{p.name}</div><div className="muted small mono">{p.key}</div></td>
            <td><Dot on={indexDot(p.index_status)} />{INDEX_LABEL[p.index_status]}
              <div className="muted small">{p.doc_count} pages · {p.chunk_count} passages{p.indexed_at ? ` · ${ago(p.indexed_at)}` : ''}</div></td>
            <td>{s.conversations ?? 0}</td>
            <td>{s.resolved_by_ai ?? 0} <span className="muted small">{ratio(s.resolved_by_ai, s.conversations)}</span></td>
            <td>{s.escalated ?? 0} <span className="muted small">{ratio(s.escalated, s.conversations)}</span></td>
            <td><Dot on={p.active} />{p.active ? 'Visible' : 'Hidden'}</td>
          </RowLink>); })
          : <tr><td colSpan={6} className="empty">No products yet.</td></tr>}
      </tbody>
    </table></div></div>
  </>;
}

const NEW_PRODUCT = { key: '', name: '', description: '', seed_urls: [], scope: '', max_pages: 40, guidance: '', active: true, documents: [] };

export function SupportProductForm({ pkey }) {
  const isNew = pkey === 'new';
  const { data: p, error, reload } = useAsync(() => (isNew ? Promise.resolve(NEW_PRODUCT) : api(`support/products/${pkey}`)), [pkey]);
  const [idx, setIdx] = useState(null);   // live index status while a run is in progress
  const formRef = useRef(null);
  const [busy, run] = useAction();
  const running = (idx || p)?.index_status === 'running';

  // Poll while indexing; reload the whole page when it finishes.
  useEffect(() => {
    if (isNew || !running) return;
    let live = true;
    const t = setTimeout(async () => {
      try {
        const q = await api(`support/products/${pkey}`);
        if (!live) return;
        if (q.index_status === 'running') setIdx(q); else { setIdx(null); reload(); }
      } catch { if (live) setIdx((s) => ({ ...(s || p), _tick: Date.now() })); }
    }, 3000);
    return () => { live = false; clearTimeout(t); };
  }, [isNew, running, idx, p, pkey, reload]);

  if (p === undefined) return <Pending error={error} />;
  const q = idx || p;
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const f = formRef.current;
      const body = { key: f.key.value.trim(), name: f.name.value.trim(), description: f.description.value.trim(),
        seed_urls: f.seed_urls.value.split('\n').map((u) => u.trim()).filter(Boolean), scope: f.scope.value.trim(),
        max_pages: +f.max_pages.value, guidance: f.guidance.value, active: f.active.checked };
      await api(isNew ? 'support/products' : `support/products/${p.key}`, { method: isNew ? 'POST' : 'PUT', body });
      toast(`${body.name} saved`);
      if (isNew) go(`support/${body.key}`); else reload();
    });
  };

  return <>
    <PageHead back="support" backLabel="Support products" title={isNew ? 'New support product' : p.name} />
    <div className="split" style={{ gridTemplateColumns: 'minmax(0,1.3fr) minmax(0,1fr)' }}>
      <form className="card card-body form" ref={formRef} onSubmit={submit} key={p.updated_at || 'new'}>
        <div className="row">
          <label>Name <input name="name" required minLength={2} maxLength={80} defaultValue={p.name} /></label>
          <label>Key <input name="key" required pattern="[a-z][a-z0-9\-]{1,47}" defaultValue={p.key} readOnly={!isNew} /></label>
        </div>
        <label>Description <span className="hint">shown to employees</span><input name="description" maxLength={300} defaultValue={p.description} /></label>
        <label>Documentation URLs <span className="hint">one per line; the crawler starts here and follows links</span>
          <textarea name="seed_urls" style={{ minHeight: 140 }} className="mono small" defaultValue={p.seed_urls.join('\n')} /></label>
        <div className="row">
          <label>Only follow links under <span className="hint">URL prefix; empty = site + first path segment</span>
            <input name="scope" maxLength={300} defaultValue={p.scope} placeholder="https://help.example.com/en/articles/" /></label>
          <label>Max pages <input type="number" name="max_pages" min={1} max={300} defaultValue={p.max_pages} /></label>
        </div>
        <label>Service desk guidance <span className="hint">your organisation&apos;s rules; they override the public documentation (e.g. who gets licences, what is disabled)</span>
          <textarea name="guidance" maxLength={20000} style={{ minHeight: 120 }} defaultValue={p.guidance} /></label>
        <label className="inline"><input type="checkbox" name="active" defaultChecked={p.active} /> Visible to employees</label>
        <div className="actions"><SubmitButton busy={busy}>{isNew ? 'Create product' : 'Save changes'}</SubmitButton></div>
        <div className="small muted">Changes to URLs or guidance take effect after re-indexing.</div>
      </form>
      <aside className="grid" style={{ alignContent: 'start' }}>
        {isNew ? <div className="card card-body muted">Save the product, then index its documentation.</div> : <>
          <div className="card">
            <div className="card-head"><h3>Documentation index</h3>
              <ActionButton className="btn small primary" disabled={running} onClick={async () => {
                await api(`support/products/${p.key}/reindex`, { method: 'POST' });
                toast('Indexing started. It takes a minute or two.');
                setIdx({ ...p, index_status: 'running', index_message: 'Starting' });
              }}>Re-index now</ActionButton>
            </div>
            <div className="card-body">
              <div><Dot on={indexDot(q.index_status)} /><b>{INDEX_LABEL[q.index_status]}</b> {q.index_status === 'running' && <Spinner />}</div>
              <div className="muted small" style={{ marginTop: 6 }}>{q.index_message || ''}</div>
              {q.indexed_at && <div className="muted small">Last indexed {fmtDate(q.indexed_at)}</div>}
            </div>
          </div>
          <div className="card">
            <div className="card-head"><h3>Indexed pages</h3><span className="muted small">{p.documents.length}</span></div>
            <div style={{ maxHeight: 420, overflow: 'auto' }}>
              {p.documents.length ? p.documents.map((d, i) => (
                <div key={d.url || i} className="kb-item">
                  {d.url ? <a href={d.url} target="_blank" rel="noopener noreferrer" style={{ fontWeight: 600 }}>{d.title}</a> : <b>{d.title}</b>}
                  <div className="muted small">{d.chunks} passages · {Math.round(d.chars / 1000)}k characters</div>
                </div>
              )) : <div className="empty">Nothing indexed yet.</div>}
            </div>
          </div>
        </>}
      </aside>
    </div>
  </>;
}
