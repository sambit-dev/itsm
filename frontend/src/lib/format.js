export const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');

export function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'just now';
  for (const [n, u] of [[86400, 'd'], [3600, 'h'], [60, 'm']]) if (s >= n) return `${Math.floor(s / n)}${u} ago`;
  return '';
}

export const initials = (name = '') => name.split(/\s+/).map((w) => w[0] || '').join('').slice(0, 2).toUpperCase();
export const pct = (s) => `${Math.round(s * 100)}%`;
export const slug = (text, sep, max) => text.toLowerCase().replace(/[^a-z0-9]+/g, sep)
  .replace(new RegExp(`^\\${sep}+|\\${sep}+$`, 'g'), '').slice(0, max);
