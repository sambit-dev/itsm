// Calls to the portal's API gateway (/api/<service>/...). A 401 sends the browser to sign-in.

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api/${path}`, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { location.href = '/login'; throw new Error('Signed out'); }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const d = data?.detail;
    const msg = Array.isArray(d) ? d.map((e) => `${e.loc?.slice(-1)[0] ?? ''}: ${e.msg}`).join('; ') : d;
    throw new Error(msg || `Request failed (${res.status})`);
  }
  return data;
}

let mePromise;
/** The signed-in user (/auth/me): name, role, team, permissions. Fetched once per page load. */
export function fetchMe() {
  mePromise ||= fetch('/auth/me').then((res) => {
    if (!res.ok) { location.href = '/login'; throw new Error('Signed out'); }
    return res.json();
  });
  return mePromise;
}

/** Non-empty values of a form, like the original formData() helper. */
export function formValues(form) {
  const out = {};
  for (const [k, v] of new FormData(form)) if (v !== '') out[k] = v;
  return out;
}
