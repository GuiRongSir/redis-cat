import type { RdbDatabase, RdbTreeNode } from './types';

/** One level of the tree as far as it has been read. */
export interface RdbLevel {
  nodes: RdbTreeNode[];
  hasMore: boolean;
}

/** Read levels, keyed by `levelKey(db, prefix)`. */
export type RdbLevels = Record<string, RdbLevel>;

/**
 * Where one level is kept. The database number runs up to the separator, so a
 * prefix that happens to read like another database still lands on its own.
 */
export function levelKey(db: number, prefix: string): string {
  return `d${db}|${prefix}`;
}

/** The expansion key of a database row. A level never takes this shape. */
export function dbRowKey(db: number): string {
  return `db:${db}`;
}

/** A row with nothing under it: the whole key, and no level to expand. */
export function isKeyLeaf(node: RdbTreeNode): boolean {
  return node.isKey && node.keyCount === 1;
}

export interface RdbTreeShape {
  databases: RdbDatabase[];
  /** The pinned database, or null to start the tree at the databases. */
  db: number | null;
  levels: RdbLevels;
  expanded: ReadonlySet<string>;
  delimiter: string;
}

/**
 * A row of the flattened tree. Every row carries the id the virtual window
 * keys it by, so appending a window to a level never re-keys its neighbours.
 */
export type RdbTreeRow =
  | { kind: 'db'; id: string; depth: number; db: number; keys: number; open: boolean }
  | { kind: 'node'; id: string; depth: number; db: number; node: RdbTreeNode; open: boolean }
  | { kind: 'loadmore'; id: string; depth: number; db: number; prefix: string }
  | { kind: 'loading'; id: string; depth: number };

/** A level that was read and holds nothing: the folder has no row to show. */
function holdsNothing(level: RdbLevel | undefined): boolean {
  return level !== undefined && level.nodes.length === 0 && !level.hasMore;
}

/**
 * Depth-first walk over the levels read so far, in visual order. A folder that
 * is open but whose level has not arrived yet contributes a loading row, and a
 * level reporting `hasMore` contributes a trailing load-more row. An open
 * folder whose level came back empty is not a row at all: a filter that left a
 * database nothing to show must not leave a placemarker behind.
 */
export function buildTreeRows({
  databases,
  db,
  levels,
  expanded,
  delimiter,
}: RdbTreeShape): RdbTreeRow[] {
  const rows: RdbTreeRow[] = [];
  const walk = (target: number, prefix: string, depth: number) => {
    const key = levelKey(target, prefix);
    const level = levels[key];
    if (!level) {
      rows.push({ kind: 'loading', id: `loading:${key}`, depth });
      return;
    }
    for (const node of level.nodes) {
      const open = expanded.has(levelKey(target, node.prefix));
      // A folder read empty has nothing to open onto; a node that is also a key
      // keeps its row either way, because the key itself is still there.
      const child = levels[levelKey(target, `${node.prefix}${delimiter}`)];
      if (open && !node.isKey && holdsNothing(child)) {
        continue;
      }
      rows.push({
        kind: 'node',
        id: `node:${levelKey(target, node.prefix)}`,
        depth,
        db: target,
        node,
        open,
      });
      if (open && !isKeyLeaf(node)) {
        walk(target, `${node.prefix}${delimiter}`, depth + 1);
      }
    }
    if (level.hasMore) {
      rows.push({ kind: 'loadmore', id: `more:${key}`, depth, db: target, prefix });
    }
  };

  if (db === null) {
    // No database pinned: the databases are the root level, and each one
    // opens onto its own first level.
    for (const entry of databases) {
      const open = expanded.has(dbRowKey(entry.db));
      // A database the filter emptied is not a row either.
      if (open && holdsNothing(levels[levelKey(entry.db, '')])) {
        continue;
      }
      rows.push({
        kind: 'db',
        id: dbRowKey(entry.db),
        depth: 0,
        db: entry.db,
        keys: entry.keys,
        open,
      });
      if (open) {
        walk(entry.db, '', 1);
      }
    }
    return rows;
  }

  walk(db, '', 0);
  return rows;
}
