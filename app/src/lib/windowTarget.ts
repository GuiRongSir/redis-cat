import type { EditableRowKind } from './rowDraft';
import type { TabView } from '../store/workspace';

/**
 * The connection a detached window was opened for. A new web view inherits
 * nothing but its URL: its store starts empty, so the connection and the page
 * to land on both travel in the query string.
 */
export interface DetachedTarget {
  connectionId: string;
  view: TabView;
}

/**
 * The page a detached page window was opened for. A page window sits beside
 * the connection it belongs to: the connection and the page travel in the query
 * string, and so does the database, so the keys page opens where it was.
 */
export interface DetachedView {
  connectionId: string;
  view: TabView;
  db: number;
}

/**
 * The key a detached key window was opened for. A key window sits beside the
 * tabbed one and holds a single inspector, so the database and the name of the
 * key both travel in the query string.
 */
export interface DetachedKey {
  connectionId: string;
  db: number;
  key: string;
}

/**
 * The row a detached row window was opened for. A row is named the way the grid
 * that owns it names it — a list position, a member's bytes, a hash field — and
 * the page it sat on travels with it, because the window reads the collection
 * one window at a time just as the grid does.
 */
export interface DetachedRow {
  connectionId: string;
  db: number;
  key: string;
  kind: EditableRowKind;
  address: string;
  offset: number;
}

/** The key types whose rows open in a window of their own. Kept in step with
 *  the list the Rust side checks before it builds the window's URL. */
export const ROW_KINDS: readonly EditableRowKind[] = ['list', 'set', 'zset', 'hash', 'stream'];

/** Kept in step with the `TabView` union in `store/workspace.ts`, and with the
 *  list the Rust side checks before it builds the window's URL. */
const VIEWS: readonly TabView[] = [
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

const FALLBACK: TabView = 'status';

/** The event a detached window posts on its way back to the tab strip. */
export const RETURN_EVENT = 'workspace://return';

/** What that event carries: the connection and the page it was showing, and —
 *  for the window of a key or a row — the key, or the row, it was holding; and
 *  for a page's own window the page going back on its connection's strip. */
export interface ReturnRequest {
  id: string;
  view: TabView;
  key?: { db: number; key: string };
  row?: ReturnedRow;
  alone?: TabView;
}

/** The row a row window hands back, so the tab it returns to can reopen it. */
export interface ReturnedRow {
  db: number;
  key: string;
  kind: EditableRowKind;
  address: string;
  offset: number;
}

/** The connection this window stands for, or null in the tabbed window. */
export function detachedTarget(search: string = window.location.search): DetachedTarget | null {
  const params = new URLSearchParams(search);
  const connectionId = params.get('conn')?.trim() ?? '';
  if (connectionId.length === 0) {
    return null;
  }
  const asked = params.get('view') as TabView | null;
  return {
    connectionId,
    view: asked && VIEWS.includes(asked) ? asked : FALLBACK,
  };
}

/**
 * The page this window stands for, or null in every other window. A page's
 * window names the same connection and page a connection's window does, so the
 * query carries a marker of its own — read before `detachedTarget`, which would
 * otherwise take the two for one.
 */
export function detachedView(search: string = window.location.search): DetachedView | null {
  const params = new URLSearchParams(search);
  const connectionId = params.get('conn')?.trim() ?? '';
  if (connectionId.length === 0 || params.get('alone') !== '1') {
    return null;
  }
  // A key's window carries the same connection, and its query is the narrower
  // one, so a key is never read as a page.
  if (params.get('key') !== null) {
    return null;
  }
  const asked = params.get('view') as TabView | null;
  if (asked === null || !VIEWS.includes(asked)) {
    return null;
  }
  const rawDb = params.get('db');
  const db = rawDb === null ? Number.NaN : Number(rawDb);
  if (!Number.isInteger(db) || db < 0) {
    return null;
  }
  return { connectionId, view: asked, db };
}

/**
 * The key this window stands for, or null in every other window. A key name may
 * be empty in Redis, so its presence is judged by the query carrying it at all
 * rather than by the name having characters.
 */
export function detachedKey(search: string = window.location.search): DetachedKey | null {
  const params = new URLSearchParams(search);
  const connectionId = params.get('conn')?.trim() ?? '';
  const key = params.get('key');
  const rawDb = params.get('db');
  const db = rawDb === null ? Number.NaN : Number(rawDb);
  if (connectionId.length === 0 || key === null || !Number.isInteger(db) || db < 0) {
    return null;
  }
  return { connectionId, db, key };
}

/**
 * The row this window stands for, or null in every other window. A row window's
 * query carries a connection, a database and a key too, so it has to be read
 * before the key's own — a row is the narrower thing.
 *
 * An address is judged by the query carrying it rather than by its characters:
 * a set may hold an empty member, and its base64 is empty as well.
 */
export function detachedRow(search: string = window.location.search): DetachedRow | null {
  const params = new URLSearchParams(search);
  const connectionId = params.get('conn')?.trim() ?? '';
  const key = params.get('key');
  const rawDb = params.get('db');
  const db = rawDb === null ? Number.NaN : Number(rawDb);
  if (connectionId.length === 0 || key === null || !Number.isInteger(db) || db < 0) {
    return null;
  }
  const address = params.get('row');
  const kind = params.get('rowKind') as EditableRowKind | null;
  if (address === null || kind === null || !ROW_KINDS.includes(kind)) {
    return null;
  }
  const rawOffset = params.get('offset');
  const offset = rawOffset === null ? 0 : Number(rawOffset);
  if (!Number.isInteger(offset) || offset < 0) {
    return null;
  }
  return { connectionId, db, key, kind, address, offset };
}
