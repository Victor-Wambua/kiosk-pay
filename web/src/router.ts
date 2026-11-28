import { useEffect, useState } from 'preact/hooks';

/** Hash routes (#/sale/new, #/dashboard?day=...) so the static host needs no rewrites. */
export interface Route {
  path: string;
  query: URLSearchParams;
}

function read(): Route {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, q] = raw.split('?');
  return { path: path || '/', query: new URLSearchParams(q ?? '') };
}

export function go(path: string, replace = false): void {
  const target = `#${path}`;
  if (replace) history.replaceState(null, '', target);
  else location.hash = path;
  if (replace) dispatchEvent(new HashChangeEvent('hashchange'));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const on = () => setRoute(read());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return route;
}
