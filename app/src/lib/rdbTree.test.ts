import { describe, expect, it } from 'vitest';

import {
  buildTreeRows,
  dbRowKey,
  isKeyLeaf,
  levelKey,
  type RdbLevels,
} from './rdbTree';
import type { RdbDatabase, RdbKey, RdbTreeNode } from './types';

function key(patch: Partial<RdbKey> = {}): RdbKey {
  return {
    db: 0,
    key: 'user:1',
    keyLossy: false,
    keyType: 'hash',
    encoding: 'listpack',
    bytes: 12,
    elements: 2,
    expireAtMs: null,
    offset: 42,
    ...patch,
  };
}

function node(patch: Partial<RdbTreeNode> = {}): RdbTreeNode {
  return {
    segment: 'user',
    prefix: 'user',
    keyCount: 3,
    isKey: false,
    keyType: null,
    bytes: 40,
    key: null,
    ...patch,
  };
}

function database(db: number, keys: number): RdbDatabase {
  return { db, keys, expires: 0, bytes: keys * 10 };
}

describe('levelKey', () => {
  it('tells two databases apart, separators in the prefix and all', () => {
    expect(levelKey(1, 'a')).toBe('d1|a');
    expect(levelKey(11, 'a')).toBe('d11|a');
    expect(levelKey(1, 'a|b')).toBe('d1|a|b');
    expect(levelKey(1, '')).not.toBe(dbRowKey(1));
  });
});

describe('isKeyLeaf', () => {
  it('is true only for a folder-less key holding nothing else', () => {
    expect(isKeyLeaf(node({ isKey: true, keyCount: 1, key: key() }))).toBe(true);
    expect(isKeyLeaf(node({ isKey: true, keyCount: 2 }))).toBe(false);
    expect(isKeyLeaf(node({ isKey: false }))).toBe(false);
  });
});

describe('buildTreeRows', () => {
  it('lists the databases first and folds a pinned one into its root level', () => {
    const levels: RdbLevels = {
      [levelKey(0, '')]: { nodes: [node()], hasMore: false },
    };
    const byDb = buildTreeRows({
      databases: [database(0, 4), database(1, 2)],
      db: null,
      levels,
      expanded: new Set(),
      delimiter: ':',
    });
    expect(byDb.map((row) => row.kind)).toEqual(['db', 'db']);
    expect(byDb[0]).toMatchObject({ db: 0, keys: 4, open: false });

    const pinned = buildTreeRows({
      databases: [database(0, 4)],
      db: 0,
      levels,
      expanded: new Set(),
      delimiter: ':',
    });
    expect(pinned.map((row) => row.kind)).toEqual(['node']);
  });

  it('opens a database row onto its first level', () => {
    const levels: RdbLevels = {
      [levelKey(1, '')]: { nodes: [node({ segment: 'queue', prefix: 'queue' })], hasMore: false },
    };
    const rows = buildTreeRows({
      databases: [database(1, 1)],
      db: null,
      levels,
      expanded: new Set([dbRowKey(1)]),
      delimiter: ':',
    });
    expect(rows.map((row) => row.kind)).toEqual(['db', 'node']);
    expect(rows[1]).toMatchObject({ depth: 1, db: 1 });
  });

  it('expands a folder onto the level its prefix names, and only when open', () => {
    const levels: RdbLevels = {
      [levelKey(0, '')]: {
        nodes: [node(), node({ segment: 'answer', prefix: 'answer', isKey: true, keyCount: 1 })],
        hasMore: false,
      },
      [levelKey(0, 'user:')]: {
        nodes: [node({ segment: '1', prefix: 'user:1', isKey: true, keyCount: 1 })],
        hasMore: false,
      },
    };
    const closed = buildTreeRows({
      databases: [],
      db: 0,
      levels,
      expanded: new Set(),
      delimiter: ':',
    });
    expect(closed.map((row) => row.kind)).toEqual(['node', 'node']);

    const open = buildTreeRows({
      databases: [],
      db: 0,
      levels,
      expanded: new Set([levelKey(0, 'user')]),
      delimiter: ':',
    });
    expect(open.map((row) => row.kind)).toEqual(['node', 'node', 'node']);
    expect(open[1]).toMatchObject({ depth: 1, node: { prefix: 'user:1' } });
  });

  it('keeps a window marker while a level has more, and a spinner before it arrives', () => {
    const levels: RdbLevels = {
      [levelKey(0, '')]: { nodes: [node()], hasMore: true },
    };
    const rows = buildTreeRows({
      databases: [],
      db: 0,
      levels,
      expanded: new Set([levelKey(0, 'user')]),
      delimiter: ':',
    });
    expect(rows.map((row) => row.kind)).toEqual(['node', 'loading', 'loadmore']);
    expect(rows[2]).toMatchObject({ depth: 0, db: 0, prefix: '' });
  });

  it('never asks for a level under a key that holds nothing else', () => {
    const levels: RdbLevels = {
      [levelKey(0, '')]: { nodes: [node({ isKey: true, keyCount: 1 })], hasMore: false },
    };
    const rows = buildTreeRows({
      databases: [],
      db: 0,
      levels,
      expanded: new Set([levelKey(0, 'user')]),
      delimiter: ':',
    });
    expect(rows.map((row) => row.kind)).toEqual(['node']);
  });

  it('drops an open database the filter emptied, rather than a placemarker', () => {
    const levels: RdbLevels = {
      [levelKey(0, '')]: {
        nodes: [node({ segment: 'name', prefix: 'name', isKey: true, keyCount: 1 })],
        hasMore: false,
      },
      [levelKey(1, '')]: { nodes: [], hasMore: false },
    };
    const rows = buildTreeRows({
      databases: [database(0, 4), database(1, 2)],
      db: null,
      levels,
      expanded: new Set([dbRowKey(0), dbRowKey(1)]),
      delimiter: ':',
    });
    expect(rows.map((row) => row.kind)).toEqual(['db', 'node']);
    expect(rows[0]).toMatchObject({ db: 0 });
  });

  it('drops an open folder read empty, but keeps one that may still have more', () => {
    const levels: RdbLevels = {
      [levelKey(0, '')]: {
        nodes: [node(), node({ segment: 'empty', prefix: 'empty' })],
        hasMore: false,
      },
      [levelKey(0, 'user:')]: { nodes: [], hasMore: false },
      [levelKey(0, 'empty:')]: { nodes: [], hasMore: true },
    };
    const rows = buildTreeRows({
      databases: [],
      db: 0,
      levels,
      expanded: new Set([levelKey(0, 'user'), levelKey(0, 'empty')]),
      delimiter: ':',
    });
    expect(rows.map((row) => row.id)).toEqual(['node:d0|empty', 'more:d0|empty:']);
  });
});
