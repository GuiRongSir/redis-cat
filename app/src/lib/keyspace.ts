import type { ConnectionProfile, KeySummary, KeyType, TreeNodeView } from './types';

/**
 * The highest database number this app can address. A server may number more
 * than 16 databases, and the app carries the index as a `u8`, so 255 is where
 * its own arithmetic ends: a `SELECT` past it is passed through rather than
 * tracked, and the server words the refusal.
 */
export const MAX_DB = 255;

/**
 * Databases a picker draws at a time. Redis ships sixteen, but a server may be
 * told to number far more, and a menu that opens on all of them is a wall of
 * rows nobody reads. One page at a time keeps the first answer short.
 */
export const DB_PAGE = 16;

export interface DbMenu {
  /** The numbers drawn, the deepest held one first when it lies past them. */
  numbers: number[];
  /** How many numbers from zero the drawn page covers. */
  shown: number;
  /** Numbers the server keeps that the menu has not drawn yet. */
  more: number;
  /** Whether another page is still to be had. */
  extend: boolean;
}

/**
 * What a database menu holds once `asked` numbers have been asked for: a page at
 * a time, never past the server's last number or `MAX_DB`, and with the number
 * the form already carries named even when it lies past the drawn page — a
 * remembered choice has to stay readable, or choosing again would silently
 * change what is about to be written.
 */
export function dbMenu(max: number, held: number | number[], asked: number): DbMenu {
  const last = Math.min(MAX_DB, Math.max(0, Math.floor(max) || 0));
  const shown = Math.min(last + 1, Math.max(1, Math.floor(asked) || 1));
  const deepest = Math.max(0, ...(Array.isArray(held) ? held : [held]));
  const numbers = Array.from({ length: shown }, (_, db) => db);
  if (deepest >= shown) {
    numbers.unshift(deepest);
  }
  return { numbers, shown, more: last + 1 - shown, extend: shown <= last };
}

/**
 * The name a database row shows. When a per-connection alias is set it leads,
 * followed by the real index in brackets (`测试库1[0]`), so the friendly name
 * never hides which database it stands for. With no alias (or a blank one,
 * which is treated as none) the row falls back to the plain `db{index}`.
 */
export function dbLabel(
  profile: Pick<ConnectionProfile, 'dbAliases'>,
  db: number,
): string {
  const alias = profile.dbAliases?.[String(db)]?.trim();
  return alias ? `${alias}[${db}]` : `db${db}`;
}

/**
 * The database indexes the keyspace sidebar should list, given a connection's
 * filter and the server's total database count. `include` keeps only the
 * selected indexes, `exclude` drops them, and `all` (or a missing mode) lists
 * every database from 0 to `total - 1`.
 */
export function visibleDatabases(
  profile: Pick<ConnectionProfile, 'dbFilterMode' | 'dbFilterList'>,
  total: number,
): number[] {
  const all = Array.from({ length: Math.max(total, 1) }, (_, index) => index);
  const picked = new Set(profile.dbFilterList ?? []);
  switch (profile.dbFilterMode ?? 'all') {
    case 'include':
      return all.filter((db) => picked.has(db));
    case 'exclude':
      return all.filter((db) => !picked.has(db));
    default:
      return all;
  }
}

/** One tree level built from the keys already loaded, mirroring `TreeLevel`. */
export interface LocalTreeLevel {
  nodes: TreeNodeView[];
  hasMore: boolean;
  loaded: number;
  held?: boolean;
}

/**
 * Shape already-loaded, type-filtered keys into the same per-prefix tree levels
 * the backend serves. The live index stores names only, so a type narrowing is
 * answered by a server-side key search whose rows carry their type; grouping
 * those rows here lets a tree-configured connection keep its hierarchy instead
 * of being forced flat.
 *
 * A folder's count is the number of loaded keys beneath it (it may also be a
 * key itself), matching the backend's `children_from`. `hasMore` is attached to
 * each level from the search cursor: paging an expanded level appends more rows
 * and rebuilds all levels, so a narrow window never claims to be the whole set.
 */
export function buildTreeFromRows(
  rows: readonly KeySummary[],
  delimiter: string,
  hasMore: boolean,
): Record<string, LocalTreeLevel> {
  const levels: Record<string, LocalTreeLevel> = {};
  // Without a delimiter every name is a flat leaf at the root.
  if (!delimiter) {
    levels[''] = {
      nodes: rows.map((row) => ({
        segment: row.key,
        prefix: row.key,
        keyCount: 1,
        isKey: true,
        keyType: row.keyType,
      })),
      hasMore,
      loaded: rows.length,
    };
    return levels;
  }
  type Cell = { count: number; isKey: boolean; keyType: KeyType | null };
  const grouped = new Map<string, Map<string, Cell>>();
  const add = (level: string, segment: string, leaf: boolean, keyType: KeyType | null) => {
    let cells = grouped.get(level);
    if (!cells) {
      cells = new Map();
      grouped.set(level, cells);
    }
    let cell = cells.get(segment);
    if (!cell) {
      cell = { count: 0, isKey: false, keyType: null };
      cells.set(segment, cell);
    }
    cell.count += 1;
    if (leaf) {
      cell.isKey = true;
      cell.keyType = keyType;
    }
  };
  // A level is keyed by the prefix a query would ask for: a folder `user` lives
  // at `user:`, the root at `''`. KeyTree opens exactly these keys.
  const levelOf = (prefix: string) => (prefix ? `${prefix}${delimiter}` : '');
  for (const row of rows) {
    const parts = row.key.split(delimiter);
    let prefix = '';
    for (let index = 0; index < parts.length; index += 1) {
      const segment = parts[index] ?? '';
      const leaf = index === parts.length - 1;
      add(levelOf(prefix), segment, leaf, leaf ? row.keyType : null);
      if (leaf) {
        break;
      }
      prefix = prefix ? `${prefix}${delimiter}${segment}` : segment;
    }
  }
  const bySegment = (left: string, right: string) =>
    left < right ? -1 : left > right ? 1 : 0;
  for (const [level, cells] of grouped) {
    const nodes: TreeNodeView[] = [];
    const base = level ? level.slice(0, -delimiter.length) : '';
    for (const [segment, cell] of cells) {
      const prefix = base ? `${base}${delimiter}${segment}` : segment;
      nodes.push({
        segment,
        prefix,
        keyCount: cell.count,
        isKey: cell.isKey,
        keyType: cell.isKey ? cell.keyType : null,
      });
    }
    // Folders lead, plain keys follow — the same order the backend tree keeps.
    nodes.sort((left, right) => {
      const leftLeaf = left.isKey && left.keyCount === 1 ? 1 : 0;
      const rightLeaf = right.isKey && right.keyCount === 1 ? 1 : 0;
      return leftLeaf !== rightLeaf
        ? leftLeaf - rightLeaf
        : bySegment(left.segment, right.segment);
    });
    levels[level] = { nodes, hasMore, loaded: nodes.length };
  }
  // KeyTree reads the root level to tell "no keys" from "not loaded yet".
  if (!levels['']) {
    levels[''] = { nodes: [], hasMore, loaded: 0 };
  }
  return levels;
}
