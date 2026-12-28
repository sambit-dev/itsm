// Small building blocks shared by the views.
import { Component } from 'react';
import { OPTIONS, STATUS, optionLabel } from '../lib/constants.js';
import { useAction } from '../lib/hooks.js';
import { go } from '../lib/router.js';

export const Spinner = () => <span className="spin" />;

/** Placeholder while a page loads, or its error. */
export function Pending({ error }) {
  return error ? <div className="card empty">{error.message}</div> : <div className="empty"><Spinner /></div>;
}

export const Pill = ({ status }) => <span className={`pill s-${status}`}>{STATUS[status] || status}</span>;
export const Prio = ({ p }) => <span className={`prio ${p}`}>{p}</span>;
export const Dot = ({ on }) => <span className={`dot-status ${on === undefined ? '' : on ? 'on' : 'off'}`} />;

export function Options({ name }) {
  return OPTIONS[name].map(([v, l]) => <option key={v} value={v}>{l}</option>);
}
export const label = optionLabel;

/** A button that runs an async action, showing a spinner and turning errors into toasts. */
export function ActionButton({ onClick, children, className = 'btn', ...rest }) {
  const [busy, run] = useAction();
  return (
    <button type="button" {...rest} className={className} disabled={busy || rest.disabled} onClick={() => run(onClick)}>
      {busy ? <Spinner /> : children}
    </button>
  );
}

export const SubmitButton = ({ busy, children, className = 'btn primary', ...rest }) => (
  <button type="submit" className={className} disabled={busy} {...rest}>{busy ? <Spinner /> : children}</button>
);

export function PageHead({ back, backLabel, title, sub, children, style }) {
  return (
    <div className="page-head" style={style}>
      <div>
        {back !== undefined && <a href={`#/${back}`} className="small">← {backLabel}</a>}
        {title && <h1 style={back !== undefined ? { marginTop: 6 } : undefined}>{title}</h1>}
        {sub && <p className="muted">{sub}</p>}
      </div>
      {children}
    </div>
  );
}

/** A table row that opens a route when clicked. */
export const RowLink = ({ to, children }) => <tr className="rowlink" onClick={() => go(to)}>{children}</tr>;

export class ErrorBoundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  render() { return this.state.error ? <div className="card empty">{this.state.error.message}</div> : this.props.children; }
}
