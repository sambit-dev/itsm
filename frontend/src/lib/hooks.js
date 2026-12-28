import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { toast } from '../components/toasts.jsx';

/** The portal session: { me, role, staff, can(perm), refresh() }. */
export const Session = createContext(null);
export const useSession = () => useContext(Session);

/**
 * Runs an async loader when deps change. Keeps the previous data while reloading, so lists
 * don't flash. Errors after the first load are shown as a toast.
 */
export function useAsync(load, deps = []) {
  const [state, setState] = useState({ data: undefined, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    loadRef.current().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (error) => live && setState((s) => ({ ...s, error, loading: false })),
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const hadData = state.data !== undefined;
  useEffect(() => {
    if (state.error && hadData) toast(state.error.message, 'error');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.error]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { ...state, reload };
}

export function useDebounced(value, ms = 350) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/** Wraps an async action: busy flag while it runs, errors become toasts. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const run = useCallback(async (fn) => {
    setBusy(true);
    try { await fn(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(false); }
  }, []);
  return [busy, run];
}
