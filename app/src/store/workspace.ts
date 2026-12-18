import { create } from 'zustand';

export type TabView =
  | 'info'
  | 'status'
  | 'keys'
  | 'console'
  | 'pubsub'
  | 'notify'
  | 'monitor'
  | 'slowlog'
  | 'acl'
  | 'cluster'
  | 'sentinel';

/** The pages a strip starts with. A session that cannot show one of them
 *  leaves it out while painting, so the same four also serve an idle
 *  connection — where only `info` survives. */
export const DEFAULT_STRIP: TabView[] = ['info', 'status', 'keys', 'console'];

/** Where a connection lands the first time it opens: the server's own readings.
 *  A connection opened again resumes the page it was left on instead. */
export const DEFAULT_VIEW: TabView = 'status';

const STRIP_KEY = 'rediscat.subTabStrips';

const TAB_VIEWS: readonly TabView[] = [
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
];

function isTabView(value: unknown): value is TabView {
  return typeof value === 'string' && (TAB_VIEWS as readonly string[]).includes(value);
}

/** A strip is a preference rather than session state: it outlives its tab, is
 *  read back on launch, and is kept per connection. A stored strip that names
 *  nothing readable is dropped instead of trusted. */
function detectStrips(): Record<string, TabView[]> {
  try {
    const raw = localStorage.getItem(STRIP_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const strips: Record<string, TabView[]> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) {
        continue;
      }
      const views = [...new Set(value.filter(isTabView))];
      if (views.length > 0) {
        strips[id] = views;
      }
    }
    return strips;
  } catch {
    return {};
  }
}

function persistStrips(strips: Record<string, TabView[]>): void {
  if (!preferencesWritable) {
    return;
  }
  try {
    localStorage.setItem(STRIP_KEY, JSON.stringify(strips));
  } catch {
    // Storage unavailable; the strip still applies for the session.
  }
}

const PAGE_KEY = 'rediscat.subTabPages';

/**
 * The page an opened connection comes back to. The info page is left out: it is
 * what a tab without a session shows, so it records where the reader was *not*;
 * remembering it would open every connection back on the info page.
 */
function rememberView(view: TabView | undefined): TabView | null {
  return view && view !== 'info' ? view : null;
}

/** The page a connection was left on. Like the strip this is a preference: it
 *  outlives the tab, so reopening the connection lands where it was left. */
function detectPages(): Record<string, TabView> {
  try {
    const raw = localStorage.getItem(PAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const pages: Record<string, TabView> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const page = isTabView(value) ? rememberView(value) : null;
      if (page) {
        pages[id] = page;
      }
    }
    return pages;
  } catch {
    return {};
  }
}

function persistPages(pages: Record<string, TabView>): void {
  if (!preferencesWritable) {
    return;
  }
  try {
    localStorage.setItem(PAGE_KEY, JSON.stringify(pages));
  } catch {
    // Storage unavailable; the page still applies for the session.
  }
}

/**
 * Whether this window writes the strip and page preferences down. Both live in
 * localStorage, which every window shares: a detached connection's window reads
 * them but never writes, or its own — older — copy of the maps would undo what
 * the tabbed window has changed for other connections meanwhile. Nothing is
 * lost by it: the page it is left on travels back with the tab itself.
 */
let preferencesWritable = true;

export function setPreferencesWritable(writable: boolean): void {
  preferencesWritable = writable;
}

/**
 * The workspace tab strip. Each tab maps to a live connection session id and
 * is therefore unique per connection — reopening a connection just focuses its
 * existing tab. Closing a tab disconnects through the connection store.
 *
 * Each tab also remembers which sub-page it was showing (info / status /
 * keys / console / pubsub / notify / monitor / slowlog / acl /
 * cluster / sentinel); the map defaults to `keys` and is pruned when
 * a tab closes. `info` is reachable in any
 * session state, whereas every other page needs a live connection — App forces
 * `info` whenever a tab's session is idle. The server pages (slowlog / acl) are
 * instance-wide and share one live session regardless of the database being
 * browsed; the client list is a tab of the status page, not a page.
 * The cluster page is reachable only on a cluster connection, the sentinel page
 * only on a sentinel one.
 *
 * A tab's sub-pages are not all on its strip at once. `strips` holds the pages
 * the reader put there — the rest wait in the strip's own menu — and each
 * connection keeps its own set across launches. A stored page the session
 * cannot show is only hidden while painting, never dropped, so a disconnect and
 * the reconnect that follows leave the strip as it was.
 *
 * The page in front is a preference as well: `pages` keeps the page each
 * connection was left on, so closing the tab and opening the connection again
 * resumes where it was left.
 *
 * Every sub-page a tab has opened stays mounted (`visited`), so switching
 * between tabs or sub-pages shows the data already on screen instead of
 * refetching it: only a bump of that page's own refresh ticket, or the live
 * machinery, is allowed to reload a page.
 */
interface WorkspaceState {
  tabIds: string[];
  activeId: string | null;
  /** Per-tab sub-page view; absent entries fall back to `'keys'`. */
  views: Record<string, TabView>;
  /** Per-tab pages kept on the sub-tab strip; absent entries fall back to
   *  `DEFAULT_STRIP`. */
  strips: Record<string, TabView[]>;
  /** The page each connection was left on; a tab opened again comes back to it.
   *  Unlike `views` this survives the tab closing. */
  pages: Record<string, TabView>;
  /** Sub-pages a tab has opened, in visit order; these stay mounted. */
  visited: Record<string, TabView[]>;
  /** Per-tab, per-page refresh ticket; a page reloads only on its own bump. */
  refreshes: Record<string, Partial<Record<TabView, number>>>;
  openTab: (id: string) => void;
  closeTab: (id: string) => void;
  setActive: (id: string) => void;
  setView: (id: string, view: TabView) => void;
  /** Put a page on the strip and bring it to the front. */
  openView: (id: string, view: TabView) => void;
  /** Take a page off the strip. The page in front always keeps its place. */
  closeView: (id: string, view: TabView) => void;
  /** Take every page but `view` off the strip; the pages stay mounted. */
  closeOtherViews: (id: string, view: TabView) => void;
  /** Move a page so it lands at `toIndex` in the strip. */
  moveView: (id: string, view: TabView, toIndex: number) => void;
  /** Signal one page of a tab to reload its content. */
  requestRefresh: (id: string, view: TabView) => void;
  /** Move the tab `id` so it lands at `toIndex` in the strip. */
  moveTab: (id: string, toIndex: number) => void;
  /** Drops tabs whose sessions are no longer live, keeping order intact. */
  syncTabs: (aliveIds: string[]) => void;
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  tabIds: [],
  activeId: null,
  views: {},
  strips: detectStrips(),
  pages: detectPages(),
  visited: {},
  refreshes: {},
  openTab: (id) =>
    set((state) => ({
      tabIds: state.tabIds.includes(id) ? state.tabIds : [...state.tabIds, id],
      activeId: id,
      // A tab opened again after a close comes back to the page it was left
      // on; a tab that is already open keeps the page it has in front.
      views:
        state.views[id] || !state.pages[id]
          ? state.views
          : { ...state.views, [id]: state.pages[id] },
    })),
  closeTab: (id) => {
    set((state) => {
      const tabIds = state.tabIds.filter((tabId) => tabId !== id);
      let activeId = state.activeId;
      if (activeId === id) {
        const index = state.tabIds.indexOf(id);
        activeId = tabIds[index] ?? tabIds[index - 1] ?? tabIds[0] ?? null;
      }
      const { [id]: _dropped, ...views } = state.views;
      const { [id]: _closed, ...visited } = state.visited;
      const { [id]: _gone, ...refreshes } = state.refreshes;
      // Closing is when the page in front is written down: until now the strip
      // held it in `views`, which goes with the tab, while `pages` is what an
      // opened connection comes back to.
      const page = rememberView(state.views[id]);
      const pages =
        page && state.pages[id] !== page ? { ...state.pages, [id]: page } : state.pages;
      return { tabIds, activeId, views, visited, refreshes, pages };
    });
    persistPages(get().pages);
  },
  setActive: (id) => set({ activeId: id }),
  setView: (id, view) => {
    set((state) => {
      const seen = state.visited[id] ?? [];
      const remembered = rememberView(view);
      return {
        views: { ...state.views, [id]: view },
        pages:
          remembered && state.pages[id] !== remembered
            ? { ...state.pages, [id]: remembered }
            : state.pages,
        // The first visit is what mounts the page; it never unmounts after.
        visited: seen.includes(view)
          ? state.visited
          : { ...state.visited, [id]: [...seen, view] },
      };
    });
    persistPages(get().pages);
  },
  requestRefresh: (id, view) =>
    set((state) => {
      const pages = state.refreshes[id] ?? {};
      return {
        refreshes: {
          ...state.refreshes,
          [id]: { ...pages, [view]: (pages[view] ?? 0) + 1 },
        },
      };
    }),
  openView: (id, view) => {
    set((state) => {
      const strip = state.strips[id] ?? DEFAULT_STRIP;
      const seen = state.visited[id] ?? [];
      const remembered = rememberView(view);
      return {
        strips: strip.includes(view)
          ? state.strips
          : { ...state.strips, [id]: [...strip, view] },
        views: { ...state.views, [id]: view },
        pages:
          remembered && state.pages[id] !== remembered
            ? { ...state.pages, [id]: remembered }
            : state.pages,
        // Opening a page mounts it, exactly as switching to it does.
        visited: seen.includes(view)
          ? state.visited
          : { ...state.visited, [id]: [...seen, view] },
      };
    });
    persistStrips(get().strips);
    persistPages(get().pages);
  },
  closeView: (id, view) => {
    const state = get();
    const strip = state.strips[id] ?? DEFAULT_STRIP;
    if (!strip.includes(view)) {
      return;
    }
    // The page in front is the strip's last hold on the workspace: taking it
    // off would leave the bar empty, so it keeps its place.
    const current = state.views[id] ?? DEFAULT_VIEW;
    if (current === view && strip.length === 1) {
      return;
    }
    const next = strip.filter((entry) => entry !== view);
    const stays = current !== view;
    const stepped = stays ? null : rememberView(next[0]);
    set({
      strips: { ...state.strips, [id]: next },
      views: stays ? state.views : { ...state.views, [id]: next[0] },
      // Stepping back is a move of the page in front, so it is remembered too.
      pages: stepped ? { ...state.pages, [id]: stepped } : state.pages,
    });
    persistStrips(get().strips);
    persistPages(get().pages);
  },
  closeOtherViews: (id, view) => {
    const state = get();
    const strip = state.strips[id] ?? DEFAULT_STRIP;
    if (strip.length === 1 && strip[0] === view) {
      return;
    }
    // Only the strip is narrowed: the pages taken off it stay mounted, so
    // reopening one shows what it held rather than a fresh panel.
    set({ strips: { ...state.strips, [id]: [view] } });
    persistStrips(get().strips);
  },
  moveView: (id, view, toIndex) => {
    const state = get();
    const strip = state.strips[id] ?? DEFAULT_STRIP;
    const from = strip.indexOf(view);
    if (from === -1) {
      return;
    }
    // The page is lifted out first, so the target is an index among the pages
    // that stay — the same reading `moveTab` gives the connection strip.
    const next = strip.filter((entry) => entry !== view);
    const target = Math.max(0, Math.min(toIndex, next.length));
    if (target === from) {
      return;
    }
    next.splice(target, 0, view);
    set({ strips: { ...state.strips, [id]: next } });
    persistStrips(get().strips);
  },
  moveTab: (id, toIndex) =>
    set((state) => {
      const from = state.tabIds.indexOf(id);
      if (from === -1) {
        return state;
      }
      const tabIds = [...state.tabIds];
      tabIds.splice(from, 1);
      const target = Math.max(0, Math.min(toIndex, tabIds.length));
      tabIds.splice(target, 0, id);
      return { tabIds };
    }),
  syncTabs: (aliveIds) =>
    set((state) => {
      const alive = new Set(aliveIds);
      const tabIds = state.tabIds.filter((tabId) => alive.has(tabId));
      const activeId =
        state.activeId && tabIds.includes(state.activeId)
          ? state.activeId
          : tabIds[tabIds.length - 1] ?? null;
      const views = Object.fromEntries(
        Object.entries(state.views).filter(([id]) => alive.has(id)),
      );
      const visited = Object.fromEntries(
        Object.entries(state.visited).filter(([id]) => alive.has(id)),
      );
      const refreshes = Object.fromEntries(
        Object.entries(state.refreshes).filter(([id]) => alive.has(id)),
      );
      return { tabIds, activeId, views, visited, refreshes };
    }),
}));

/**
 * Reload ticket for one page of one tab. Subscribing pages re-read only when
 * their own ticket moves, so refreshing the status page never touches the keys
 * page kept mounted beside it.
 */
export function useViewRefresh(tabId: string, view: TabView): number {
  return useWorkspaceStore((state) => state.refreshes[tabId]?.[view] ?? 0);
}

/** The pages one connection keeps on its strip, defaulting to the starter set. */
export function useSubTabStrip(tabId: string): TabView[] {
  return useWorkspaceStore((state) => state.strips[tabId] ?? DEFAULT_STRIP);
}

/**
 * Take a page off the strip once it has a window of its own. The neighbour that
 * would have stepped up when it was closed takes the front first, so the strip
 * does not jump back to its first page; the panel itself stays mounted, exactly
 * as it does when a page is closed.
 */
export function releaseView(tabId: string, view: TabView): void {
  const state = useWorkspaceStore.getState();
  const strip = state.strips[tabId] ?? DEFAULT_STRIP;
  const index = strip.indexOf(view);
  if (index === -1) {
    return;
  }
  const neighbour = strip[index + 1] ?? strip[index - 1];
  // Only the page in front needs somewhere else to look; a background page is
  // taken off the strip without moving the reader away from their work.
  if (neighbour && state.views[tabId] === view) {
    state.setView(tabId, neighbour);
  }
  state.closeView(tabId, view);
}
