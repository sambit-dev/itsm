// Knowledge base: search, read, write.
import { useRef, useState } from 'react';
import KbList from '../components/KbList.jsx';
import { toast } from '../components/toasts.jsx';
import { Options, PageHead, Pending, SubmitButton } from '../components/ui.jsx';
import { api, formValues } from '../lib/api.js';
import { optionLabel } from '../lib/constants.js';
import { fmtDate } from '../lib/format.js';
import { useAction, useAsync, useDebounced, useSession } from '../lib/hooks.js';
import { go } from '../lib/router.js';

export function KnowledgeList() {
  const { can } = useSession();
  const [q, setQ] = useState('');
  const [cat, setCat] = useState('');
  const dq = useDebounced(q.trim());
  const { data, error } = useAsync(() => {
    const qs = new URLSearchParams();
    if (dq) qs.set('q', dq);
    if (cat) qs.set('category', cat);
    return api(`knowledge/articles?${qs}`);
  }, [dq, cat]);
  return <>
    <PageHead title="Knowledge base" sub="Answers and how-tos from the Security and Network teams.">
      {can('knowledge.write') && <a className="btn primary" href="#/kb/new">New article</a>}
    </PageHead>
    <div className="card">
      <div className="toolbar">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search articles" style={{ maxWidth: 360 }} />
        <select value={cat} onChange={(e) => setCat(e.target.value)}><option value="">All categories</option><Options name="kb_category" /></select>
      </div>
      <div>{data === undefined ? <Pending error={error} /> : <KbList items={data} />}</div>
    </div>
  </>;
}

export function Article({ id }) {
  const { can, staff } = useSession();
  const { data: a, error } = useAsync(() => api(`knowledge/articles/${id}`), [id]);
  if (a === undefined) return <Pending error={error} />;
  return <>
    <div className="page-head" style={{ display: 'block' }}><a href="#/kb" className="small">← Knowledge base</a></div>
    <article className="card"><div className="card-body">
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
        <span className="mono muted">{a.number}</span>
        <span className="tag">{optionLabel('kb_category', a.category)}</span>
        {a.status === 'draft' && <span className="tag">Draft</span>}
      </div>
      <div className="ticket-head"><h1>{a.title}</h1>{can('knowledge.write') && <a className="btn small" href={`#/kb/${a.id}/edit`}>Edit</a>}</div>
      <div className="muted small" style={{ margin: '6px 0 18px' }}>By {a.author_name} · updated {fmtDate(a.updated_at)} · {a.views} views</div>
      <div className="prose-blocks">{a.body.split(/\n{2,}/).map((p, i) => <p key={i}>{p}</p>)}</div>
      {a.tags.length > 0 && <div className="actions" style={{ marginTop: 8 }}>{a.tags.map((t) => <span key={t} className="tag">#{t}</span>)}</div>}
      {can('ticket.create') && !staff && <div className="muted small" style={{ marginTop: 20 }}>Didn&apos;t solve it? <a href="#/new">Raise a ticket</a>.</div>}
    </div></article>
  </>;
}

export function ArticleForm({ id }) {
  const { role } = useSession();
  const { data: a, error } = useAsync(() => (id ? api(`knowledge/articles/${id}`)
    : Promise.resolve({ title: '', body: '', category: ['security', 'network'].includes(role) ? role : 'how-to', tags: [], status: 'published' })), [id]);
  const formRef = useRef(null);
  const [busy, run] = useAction();
  if (a === undefined) return <Pending error={error} />;
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const d = formValues(formRef.current);
      const body = { ...d, tags: (d.tags || '').split(',').map((t) => t.trim()).filter(Boolean) };
      const saved = await api(id ? `knowledge/articles/${id}` : 'knowledge/articles', { method: id ? 'PUT' : 'POST', body });
      toast(`${saved.number} saved`);
      go(`kb/${saved.id}`);
    });
  };
  return <>
    <PageHead back={`kb${id ? `/${id}` : ''}`} backLabel="Back" title={id ? 'Edit article' : 'New article'} />
    <form className="card card-body form" ref={formRef} onSubmit={submit}>
      <label>Title <input name="title" required minLength={3} maxLength={200} defaultValue={a.title} /></label>
      <div className="row">
        <label>Category <select name="category" defaultValue={a.category}><Options name="kb_category" /></select></label>
        <label>Status <select name="status" defaultValue={a.status}>
          <option value="published">Published</option><option value="draft">Draft (staff only)</option></select></label>
      </div>
      <label>Tags <span className="hint">comma separated</span><input name="tags" defaultValue={a.tags.join(', ')} /></label>
      <label>Body <span className="hint">plain text; blank lines separate paragraphs</span>
        <textarea name="body" required minLength={10} style={{ minHeight: 260 }} defaultValue={a.body} /></label>
      <div className="actions"><SubmitButton busy={busy}>{id ? 'Save changes' : 'Publish'}</SubmitButton></div>
    </form>
  </>;
}
