/** Sub-pages a restored tab may point at. Kept in sync with `TabView`. */
const VIEWS = [
  'info',
  'status',
  'keys',
  'console',
  'pubsub',
  'notify',
  'monitor',
  'slowlog',
  'acl',
  'cluster',
  'sentinel',
] as const;

export type SessionView = (typeof VIEWS)[number];

/** The workspace as it was when the app last closed. */
export interface SavedSession {
  /** Open connections, in tab order. */
  tabs: string[];
  /** Connection that had focus. */
  active: string | null;
  /** Sub-page per connection. */
  views: Record<string, SessionView>;
}

const STORE_KEY = 'rediscat.session';
const TAB_LIMIT = 12;

function isView(value: unknown): value is SessionView {
  return typeof value === 'string' && (VIEWS as readonly string[]).includes(value);
}

export function readSession(): SavedSession | null {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return null;
    }
    const candidate = parsed as Partial<SavedSession>;
    const tabs = Array.isArray(candidate.tabs)
      ? candidate.tabs.filter((id): id is string => typeof id === 'string').slice(0, TAB_LIMIT)
      : [];
    if (tabs.length === 0) {
      return null;
    }
    const views: Record<string, SessionView> = {};
    if (typeof candidate.views === 'object' && candidate.views !== null) {
      for (const [id, view] of Object.entries(candidate.views)) {
        if (tabs.includes(id) && isView(view)) {
          views[id] = view;
        }
      }
    }
    const active = typeof candidate.active === 'string' && tabs.includes(candidate.active)
      ? candidate.active
      : tabs[0];
    return { tabs, active, views };
  } catch {
    return null;
  }
}

export function writeSession(session: SavedSession): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(session));
  } catch {
    // Storage can be unavailable in locked-down webviews.
  }
}

/** Forgets the saved workspace, e.g. when every tab is closed on purpose. */
export function clearSession(): void {
  try {
    localStorage.removeItem(STORE_KEY);
  } catch {
    // Storage can be unavailable in locked-down webviews.
  }
}
