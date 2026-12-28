// One field of a request template, as employees see it (also used for previews).

export default function TemplateField({ f }) {
  const name = `f_${f.key}`;
  const req = !!f.required;
  const hint = f.help ? <span className="hint">{f.help}</span> : null;
  const ph = f.placeholder || undefined;
  let control;
  switch (f.type) {
    case 'textarea': control = <textarea name={name} required={req} placeholder={ph} maxLength={5000} />; break;
    case 'select': control = (
      <select name={name} required={req} defaultValue="">
        <option value="">Choose…</option>
        {(f.options || []).map((o, i) => <option key={i}>{o}</option>)}
      </select>); break;
    case 'number': control = <input type="number" step="any" name={name} required={req} placeholder={ph} />; break;
    case 'date': control = <input type="date" name={name} required={req} />; break;
    case 'email': control = <input type="email" name={name} required={req} placeholder={ph} />; break;
    case 'checkbox': control = <input type="checkbox" name={name} value="true" required={req} />; break;
    default: control = <input name={name} required={req} placeholder={ph} maxLength={1000} />;
  }
  if (f.type === 'checkbox') return <label className="inline">{control} {f.label}{f.required ? ' *' : ''} {hint}</label>;
  return <label>{f.label}{f.required ? ' *' : ''} {hint}{control}</label>;
}

export function TemplatePreview({ t }) {
  if (!t) return <div className="card-body muted">The proposed form appears here.</div>;
  return (
    <div className="card-body">
      <div className="muted small mono">{t.key} · {t.category}</div>
      <h2 style={{ margin: '4px 0' }}>{t.name}</h2>
      <p className="muted" style={{ margin: '0 0 14px' }}>{t.description || ''}</p>
      <div className="form preview-form" aria-hidden="true">
        {t.fields.map((f, i) => <TemplateField key={`${i}-${f.key}-${f.type}`} f={f} />)}
      </div>
    </div>
  );
}
