import { optionLabel } from '../lib/constants.js';

export default function KbList({ items }) {
  if (!items.length) return <div className="empty">No articles found.</div>;
  return items.map((a) => (
    <a key={a.id} className="kb-item" href={`#/kb/${a.id}`}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 2 }}>
        <span className="mono muted small">{a.number}</span>
        <span className="tag">{optionLabel('kb_category', a.category)}</span>
        {a.status === 'draft' && <span className="tag">Draft</span>}
      </div>
      <div style={{ fontWeight: 600 }}>{a.title}</div>
      <div className="muted small">{(a.excerpt || '').replace(/\s+/g, ' ')}…</div>
    </a>
  ));
}
