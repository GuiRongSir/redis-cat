/**
 * Connections that were moved out of the tab strip into a window of their own.
 *
 * Only the tabbed window writes this list. A detached window owns one
 * connection and nothing else, and every window is gone by the next launch —
 * so the list is what turns "moved out" back into an ordinary tab when the app
 * starts again, instead of a session nobody can reach.
 */
const STORE_KEY = 'rediscat.detached';

function read(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function write(ids: string[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(ids));
  } catch {
    // Storage unavailable: the list is rebuilt from the windows themselves.
  }
}

export function detachedIds(): string[] {
  return read();
}

export function markDetached(id: string): void {
  const ids = read();
  if (!ids.includes(id)) {
    write([...ids, id]);
  }
}

export function unmarkDetached(id: string): void {
  const ids = read();
  if (ids.includes(id)) {
    write(ids.filter((entry) => entry !== id));
  }
}

/** Reads the list and forgets it: the windows it named are gone by now. */
export function takeDetached(): string[] {
  const ids = read();
  if (ids.length > 0) {
    write([]);
  }
  return ids;
}
