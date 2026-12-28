// Toasts and the one-time secret dialog, callable from anywhere (toast('Saved')).
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

function store(initial) {
  let value = initial;
  const subs = new Set();
  return {
    get: () => value,
    set: (fn) => { value = fn(value); subs.forEach((s) => s()); },
    subscribe: (s) => { subs.add(s); return () => subs.delete(s); },
  };
}

const toasts = store([]);
let nextId = 1;

export function toast(msg, kind = '') {
  const id = nextId++;
  toasts.set((list) => [...list, { id, msg, kind }]);
  setTimeout(() => toasts.set((list) => list.filter((t) => t.id !== id)), kind === 'error' ? 7000 : 4000);
}

export function Toasts() {
  const list = useSyncExternalStore(toasts.subscribe, toasts.get);
  return (
    <div id="toasts" aria-live="polite">
      {list.map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.msg}</div>)}
    </div>
  );
}

const secrets = store(null);

/** Shows a value (e.g. a generated password) once, with a copy button. */
export function showSecret(title, text, note) { secrets.set(() => ({ title, text, note })); }

export function SecretDialog() {
  const s = useSyncExternalStore(secrets.subscribe, secrets.get);
  const ref = useRef(null);
  useEffect(() => { if (s && !ref.current.open) ref.current.showModal(); }, [s]);
  const close = () => { ref.current.close(); secrets.set(() => null); };
  return (
    <dialog ref={ref} className="card" onCancel={() => secrets.set(() => null)}
      style={{ maxWidth: 440, width: 'calc(100% - 32px)', padding: 0, border: '1px solid var(--border)', color: 'var(--text)', background: 'var(--surface)' }}>
      {s && <>
        <div className="card-head"><h2>{s.title}</h2></div>
        <div className="card-body form">
          <div className="secret-box">{s.text}</div>
          <div className="muted small">{s.note}</div>
          <div className="actions">
            <button className="btn" onClick={() => navigator.clipboard?.writeText(s.text).then(() => toast('Copied'))}>Copy</button>
            <button className="btn primary" onClick={close}>Done</button>
          </div>
        </div>
      </>}
    </dialog>
  );
}

/** Small helper for a value that is toggled by a button, e.g. "Add user" forms. */
export function useToggle(initial = false) {
  const [on, setOn] = useState(initial);
  return [on, () => setOn(true), () => setOn(false)];
}
