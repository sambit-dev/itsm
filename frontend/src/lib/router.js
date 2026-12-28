// Hash routing (#/path), so links and bookmarks from the previous portal keep working.
import { useEffect, useState } from 'react';

const current = () => location.hash.replace(/^#\/?/, '');

export function useHashPath() {
  const [path, setPath] = useState(current);
  useEffect(() => {
    const onChange = () => setPath(current());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return path;
}

export const go = (path) => { location.hash = `#/${path}`; };
