import { describe, expect, it } from 'vitest';

import {
  RDB_INSPECTOR_MIN,
  RDB_LIST_MIN,
  RDB_PAGE_SIZE,
  RDB_STRING_WINDOW,
  RDB_TREE_LEVEL,
  clampListWidth,
  expiryRows,
  fileLabel,
  keyQuery,
  pageCountOf,
  pageOffset,
  rdbKeyId,
  rdbNotices,
  shareOf,
  treeQuery,
  typeRows,
  windowOf,
} from './rdb';
import type { RdbKey, RdbReport, RdbTypeCount } from './types';

function key(patch: Partial<RdbKey> = {}): RdbKey {
  return {
    db: 0,
    key: 'session:1',
    keyLossy: false,
    keyType: 'string',
    encoding: 'string',
    bytes: 12,
    elements: 3,
    expireAtMs: null,
    offset: 42,
    ...patch,
  };
}

function report(patch: Partial<RdbReport> = {}): RdbReport {
  return {
    path: '/tmp/dump.rdb',
    fileSize: 4_096,
    version: 11,
    aux: [],
    databases: [],
    types: [],
    expiry: { none: 0, withinHour: 0, withinDay: 0, later: 0, past: 0 },
    keys: 0,
    largest: [],
    unsupported: [],
    elapsedMs: 3,
    truncated: false,
    incomplete: null,
    ...patch,
  };
}

function typeCount(patch: Partial<RdbTypeCount> = {}): RdbTypeCount {
  return { keyType: 'hash', encodings: ['hashtable'], keys: 1, bytes: 10, elements: 2, ...patch };
}

describe('shareOf', () => {
  it('is zero when there is nothing to divide by', () => {
    expect(shareOf(5, 0)).toBe(0);
    expect(shareOf(0, 5)).toBe(0);
    expect(shareOf(-1, 5)).toBe(0);
  });

  it('never runs past the whole', () => {
    expect(shareOf(1, 4)).toBe(0.25);
    expect(shareOf(9, 4)).toBe(1);
  });
});

describe('typeRows', () => {
  it('leads with the type holding the most bytes', () => {
    const rows = typeRows(
      report({
        types: [
          typeCount({ keyType: 'string', bytes: 10, keys: 9 }),
          typeCount({ keyType: 'hash', bytes: 90, keys: 1 }),
          typeCount({ keyType: 'list', bytes: 0, keys: 4 }),
        ],
      }),
    );
    expect(rows.map((row) => row.keyType)).toEqual(['hash', 'string', 'list']);
    expect(rows[0].share).toBe(0.9);
    expect(rows[2].share).toBe(0);
  });

  it('breaks a byte tie by key count', () => {
    const rows = typeRows(
      report({
        types: [
          typeCount({ keyType: 'set', bytes: 10, keys: 1 }),
          typeCount({ keyType: 'zset', bytes: 10, keys: 4 }),
        ],
      }),
    );
    expect(rows.map((row) => row.keyType)).toEqual(['zset', 'set']);
  });
});

describe('expiryRows', () => {
  it('lists the buckets that hold something, most urgent first', () => {
    const rows = expiryRows(
      report({ expiry: { none: 6, withinHour: 1, withinDay: 2, later: 0, past: 1 } }),
    );
    expect(rows.map((row) => row.bucket)).toEqual(['past', 'withinHour', 'withinDay', 'none']);
    expect(rows[0].share).toBe(0.1);
    expect(rows[3].share).toBe(0.6);
  });

  it('says nothing when the dump holds no keys', () => {
    expect(expiryRows(report())).toEqual([]);
  });
});

describe('paging', () => {
  it('turns a page number into an item offset', () => {
    expect(pageOffset(0, 200)).toBe(0);
    expect(pageOffset(3, 200)).toBe(600);
    expect(pageOffset(-2, 200)).toBe(0);
  });

  it('counts whole pages and keeps one for an empty set', () => {
    expect(pageCountOf(0, 200)).toBe(1);
    expect(pageCountOf(1, 200)).toBe(1);
    expect(pageCountOf(200, 200)).toBe(1);
    expect(pageCountOf(201, 200)).toBe(2);
  });
});

describe('keyQuery', () => {
  it('sends no search when the field is blank', () => {
    const query = keyQuery({ db: 2, search: '   ', keyType: null, page: 1 });
    expect(query).toEqual({
      db: 2,
      search: null,
      keyType: null,
      caseInsensitive: true,
      offset: RDB_PAGE_SIZE,
      limit: RDB_PAGE_SIZE,
    });
  });

  it('trims a search and keeps the filters', () => {
    const query = keyQuery({ db: null, search: ' user ', keyType: 'hash', page: 0 });
    expect(query.search).toBe('user');
    expect(query.db).toBeNull();
    expect(query.keyType).toBe('hash');
  });
});

describe('treeQuery', () => {
  it('asks for one window of a level, folded on the default separator', () => {
    expect(treeQuery({ db: 1, prefix: 'user:', search: '  ', keyType: null, offset: 200 })).toEqual({
      db: 1,
      prefix: 'user:',
      delimiter: ':',
      search: null,
      keyType: null,
      caseInsensitive: true,
      offset: 200,
      limit: RDB_TREE_LEVEL,
    });
  });

  it('trims a search and keeps the filter', () => {
    const query = treeQuery({ db: 0, prefix: '', search: ' user ', keyType: 'hash', offset: 0 });
    expect(query.search).toBe('user');
    expect(query.keyType).toBe('hash');
    expect(query.prefix).toBe('');
  });
});

describe('windowOf', () => {
  it('pages a string by bytes and a collection by element', () => {
    expect(windowOf('string', 2)).toEqual({ start: 2 * RDB_STRING_WINDOW, limit: RDB_STRING_WINDOW });
    expect(windowOf('hash', 2)).toEqual({ start: 2 * RDB_PAGE_SIZE, limit: RDB_PAGE_SIZE });
  });
});

describe('rdbKeyId', () => {
  it('keeps two databases apart even when the names match', () => {
    expect(rdbKeyId(key({ db: 0, offset: 9 }))).toBe('0:9');
    expect(rdbKeyId(key({ db: 2, offset: 9 }))).toBe('2:9');
  });
});

describe('rdbNotices', () => {
  it('says nothing about a file it read whole', () => {
    expect(rdbNotices(report())).toEqual([]);
  });

  it('names what was left out, incomplete first', () => {
    const notices = rdbNotices(
      report({
        incomplete: 'stopped at a value',
        truncated: true,
        unsupported: [
          { db: 0, key: 'a', typeCode: 20, offset: 1, reason: 'a stream' },
          { db: 0, key: 'b', typeCode: 20, offset: 2, reason: 'a stream' },
        ],
      }),
    );
    expect(notices.map((notice) => notice.kind)).toEqual([
      'incomplete',
      'unsupported',
      'truncated',
    ]);
    expect(notices[0].detail).toBe('stopped at a value');
    expect(notices[1].count).toBe(2);
  });
});

describe('fileLabel', () => {
  it('takes the last segment of either kind of path', () => {
    expect(fileLabel('/var/lib/redis/dump.rdb')).toBe('dump.rdb');
    expect(fileLabel('C:\\dumps\\dump.rdb')).toBe('dump.rdb');
    expect(fileLabel('dump.rdb')).toBe('dump.rdb');
  });
});

describe('clampListWidth', () => {
  it('keeps the split inside the room both panes need', () => {
    expect(clampListWidth(400, 1400)).toBe(400);
    expect(clampListWidth(60, 1400)).toBe(RDB_LIST_MIN);
    expect(clampListWidth(1300, 1400)).toBe(1400 - RDB_INSPECTOR_MIN);
  });

  it('leaves the keys their own floor in a window too narrow for both', () => {
    expect(clampListWidth(600, 400)).toBe(RDB_LIST_MIN);
  });
});
