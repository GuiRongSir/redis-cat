import { describe, expect, it } from 'vitest';

import { buildTreeFromRows } from './keyspace';
import type { KeySummary } from './types';

function row(key: string, keyType: KeySummary['keyType'] = 'hash'): KeySummary {
  return { key, keyType, ttlMs: null, memoryBytes: null };
}

describe('buildTreeFromRows', () => {
  it('returns an empty root level for no rows', () => {
    const levels = buildTreeFromRows([], ':', true);
    expect(levels['']).toEqual({ nodes: [], hasMore: true, loaded: 0 });
  });

  it('puts every key at the root when the delimiter is empty', () => {
    const levels = buildTreeFromRows([row('b', 'string'), row('a', 'set')], '', false);
    expect(Object.keys(levels)).toEqual(['']);
    expect(levels['']!.nodes).toEqual([
      { segment: 'b', prefix: 'b', keyCount: 1, isKey: true, keyType: 'string' },
      { segment: 'a', prefix: 'a', keyCount: 1, isKey: true, keyType: 'set' },
    ]);
    expect(levels['']!.hasMore).toBe(false);
  });

  it('groups keys into folders and keeps leaf types', () => {
    const levels = buildTreeFromRows([row('user:1:name'), row('user:2:name')], ':', false);
    expect(levels['']!.nodes).toEqual([
      { segment: 'user', prefix: 'user', keyCount: 2, isKey: false, keyType: null },
    ]);
    expect(levels['user:']!.nodes).toEqual([
      { segment: '1', prefix: 'user:1', keyCount: 1, isKey: false, keyType: null },
      { segment: '2', prefix: 'user:2', keyCount: 1, isKey: false, keyType: null },
    ]);
    expect(levels['user:1:']!.nodes).toEqual([
      { segment: 'name', prefix: 'user:1:name', keyCount: 1, isKey: true, keyType: 'hash' },
    ]);
  });

  it('marks a folder that is also a key and counts its subtree', () => {
    const levels = buildTreeFromRows([row('user', 'string'), row('user:1')], ':', false);
    expect(levels['']!.nodes).toEqual([
      { segment: 'user', prefix: 'user', keyCount: 2, isKey: true, keyType: 'string' },
    ]);
    expect(levels['user:']!.nodes).toEqual([
      { segment: '1', prefix: 'user:1', keyCount: 1, isKey: true, keyType: 'hash' },
    ]);
  });

  it('orders folders before plain keys and leaves both byte-sorted', () => {
    const levels = buildTreeFromRows(
      [row('z:1'), row('a'), row('m:1'), row('b')],
      ':',
      false,
    );
    expect(levels['']!.nodes.map((node) => node.segment)).toEqual(['m', 'z', 'a', 'b']);
  });

  it('propagates the search cursor to every level', () => {
    const levels = buildTreeFromRows([row('a:1'), row('b:2')], ':', true);
    expect(levels['']!.hasMore).toBe(true);
    expect(levels['a:']!.hasMore).toBe(true);
    expect(levels['b:']!.hasMore).toBe(true);
  });
});
