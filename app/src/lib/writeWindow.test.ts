import { describe, expect, it } from 'vitest';

import type { ValuePage } from './types';
import { applyWriteLocally } from './writeWindow';

/** The page a write answers with: always the fresh read from offset 0. */
function reply(page: ValuePage): ValuePage {
  return page;
}

describe('applyWriteLocally', () => {
  it('replaces one hash field and leaves the rest of the window alone', () => {
    const current: ValuePage = {
      kind: 'hash',
      start: 200,
      end: 399,
      total: 260,
      items: [
        { field: 'a', value: '1' },
        { field: 'b', value: '2' },
      ],
    };
    const next = reply({
      kind: 'hash',
      start: 0,
      end: 199,
      total: 260,
      items: [
        { field: 'a', value: '1' },
        { field: 'b', value: 'rewritten' },
      ],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'hashSet', key: 'k', field: 'b', value: 'rewritten' },
    ]);
    expect(folded).toEqual({
      kind: 'hash',
      // The browsed span survives; only `items` are folded.
      start: 200,
      end: 399,
      total: 260,
      items: [
        { field: 'a', value: '1' },
        { field: 'b', value: 'rewritten' },
      ],
    });
  });

  it('appends a hash field the window has never seen', () => {
    const current: ValuePage = { kind: 'hash', start: 0, end: 199, total: 1, items: [{ field: 'a', value: '1' }] };
    const next = reply({
      kind: 'hash',
      start: 0,
      end: 199,
      total: 2,
      items: [
        { field: 'a', value: '1' },
        { field: 'c', value: '3' },
      ],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'hashSet', key: 'k', field: 'c', value: '3' },
    ]);
    if (folded.kind !== 'hash') {
      throw new Error('kind changed');
    }
    expect(folded.items.map((item) => item.field)).toEqual(['a', 'c']);
    expect(folded.total).toBe(2);
  });

  it('keeps a renamed hash field in the row it was in', () => {
    const current: ValuePage = {
      kind: 'hash',
      start: 0,
      end: 199,
      total: 3,
      items: [
        { field: 'a', value: '1' },
        { field: 'b', value: '2' },
        { field: 'c', value: '3' },
      ],
    };
    // The server answers with its own order, which puts the new field last.
    const next = reply({
      kind: 'hash',
      start: 0,
      end: 199,
      total: 3,
      items: [
        { field: 'a', value: '1' },
        { field: 'c', value: '3' },
        { field: 'b2', value: '2' },
      ],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'hashDelete', key: 'k', field: 'b' },
      { kind: 'hashSet', key: 'k', field: 'b2', value: '2' },
    ]);
    if (folded.kind !== 'hash') {
      throw new Error('kind changed');
    }
    expect(folded.items.map((item) => item.field)).toEqual(['a', 'b2', 'c']);
  });

  it('keeps a renamed sorted-set member in the row it was in', () => {
    const current: ValuePage = {
      kind: 'zset',
      start: 0,
      end: 199,
      total: 2,
      items: [
        { member: 'm1', memberB64: 'bTE=', score: 5 },
        { member: 'm2', memberB64: 'bTI=', score: 5 },
      ],
    };
    const next = reply({
      kind: 'zset',
      start: 0,
      end: 199,
      total: 2,
      items: [
        { member: 'm3', memberB64: 'bTM=', score: 5 },
        { member: 'm1', memberB64: 'bTE=', score: 5 },
      ],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'zsetRemove', key: 'k', member: 'm2', memberB64: 'bTI=' },
      { kind: 'zsetAdd', key: 'k', member: 'm3', score: 5 },
    ]);
    if (folded.kind !== 'zset') {
      throw new Error('kind changed');
    }
    // The page the server read back is sorted differently; the grid keeps its
    // own order and the edited member stays in the second row.
    expect(folded.items).toEqual([
      { member: 'm1', memberB64: 'bTE=', score: 5 },
      { member: 'm3', memberB64: 'bTM=', score: 5 },
    ]);
  });

  it('takes the server’s copy of a member it can see, so a computed score stays exact', () => {
    const current: ValuePage = {
      kind: 'zset',
      start: 0,
      end: 199,
      total: 1,
      items: [{ member: 'm1', memberB64: 'bTE=', score: 5 }],
    };
    const next = reply({
      kind: 'zset',
      start: 0,
      end: 199,
      total: 1,
      items: [{ member: 'm1', memberB64: 'bTE=', score: 9 }],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'zsetAdd', key: 'k', member: 'm1', memberB64: 'bTE=', score: 9 },
    ]);
    if (folded.kind !== 'zset') {
      throw new Error('kind changed');
    }
    expect(folded.items).toEqual([{ member: 'm1', memberB64: 'bTE=', score: 9 }]);
  });

  it('drops a removed set member and keeps the bytes an added one is stored under', () => {
    const current: ValuePage = {
      kind: 'set',
      start: 0,
      end: 199,
      total: 2,
      items: ['x', 'y'],
      itemsB64: ['eA==', 'eQ=='],
    };
    const next = reply({
      kind: 'set',
      start: 0,
      end: 199,
      total: 2,
      items: ['z', 'x'],
      itemsB64: ['eg==', 'eA=='],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'setRemove', key: 'k', member: 'y', memberB64: 'eQ==' },
      { kind: 'setAdd', key: 'k', member: 'z' },
    ]);
    if (folded.kind !== 'set') {
      throw new Error('kind changed');
    }
    expect(folded.items).toEqual(['x', 'z']);
    expect(folded.itemsB64).toEqual(['eA==', 'eg==']);
  });

  it('rewrites a list entry in place and keeps its absolute offset', () => {
    const current: ValuePage = {
      kind: 'list',
      start: 200,
      end: 399,
      total: 400,
      items: ['a', 'b'],
      itemsB64: ['YQ==', 'Yg=='],
    };
    const next = reply({
      kind: 'list',
      start: 0,
      end: 199,
      total: 400,
      items: ['head'],
      itemsB64: ['aGVhZQ=='],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'listSet', key: 'k', index: 201, value: 'b2' },
    ]);
    if (folded.kind !== 'list') {
      throw new Error('kind changed');
    }
    expect(folded.start).toBe(200);
    expect(folded.items).toEqual(['a', 'b2']);
    expect(folded.itemsB64).toEqual(['YQ==', 'YjI=']);
  });

  it('falls back to the fresh read where a splice cannot say what happened', () => {
    const list: ValuePage = { kind: 'list', start: 200, end: 399, total: 400, items: ['a'], itemsB64: ['YQ=='] };
    const pushed: ValuePage = { kind: 'list', start: 0, end: 199, total: 401, items: ['new'], itemsB64: ['bmV3'] };
    // LPUSH moves every index, so the window has to come back from the server.
    expect(
      applyWriteLocally(list, pushed, [{ kind: 'listPush', key: 'k', value: 'new', front: true }]),
    ).toBe(pushed);
    // So does a removal above the window, and any write of another kind.
    expect(
      applyWriteLocally(list, pushed, [{ kind: 'listDelete', key: 'k', index: 5 }]),
    ).toBe(pushed);
    const hash: ValuePage = { kind: 'hash', start: 0, end: 199, total: 1, items: [{ field: 'a', value: '1' }] };
    expect(applyWriteLocally(hash, hash, [{ kind: 'setString', key: 'k', data: 'x' }])).toBe(hash);
    // A type that changed mid-flight cannot be folded either.
    const becameString: ValuePage = {
      kind: 'string',
      data: 'x',
      dataB64: 'eA==',
      encoding: 'utf8',
      offset: 0,
      nextOffset: 1,
      totalBytes: 1,
    };
    expect(applyWriteLocally(hash, becameString, [{ kind: 'hashDelete', key: 'k', field: 'a' }])).toBe(
      becameString,
    );
    // A stream is not a row grid; its entries come back from the read.
    const stream: ValuePage = { kind: 'stream', entries: [], nextId: '0-0' };
    expect(applyWriteLocally(stream, stream, [{ kind: 'streamDelete', key: 'k', ids: ['1-1'] }])).toBe(
      stream,
    );
  });

  it('takes the fresh read whole when the emptied collection leaves no key', () => {
    const current: ValuePage = { kind: 'set', start: 0, end: 199, total: 1, items: ['x'], itemsB64: ['eA=='] };
    const gone = reply({ kind: 'empty' });
    expect(applyWriteLocally(current, gone, [{ kind: 'setRemove', key: 'k', member: 'x', memberB64: 'eA==' }])).toBe(
      gone,
    );
  });

  it('hands back the rows it did not write as the very same objects', () => {
    // The grid memo compares row originals by reference, so a fold that rebuilt
    // the untouched entries would repaint the whole list for one saved row.
    const untouched = { field: 'a', value: '1' };
    const current: ValuePage = {
      kind: 'hash',
      start: 0,
      end: 199,
      total: 2,
      items: [untouched, { field: 'b', value: '2' }],
    };
    const next = reply({
      kind: 'hash',
      start: 0,
      end: 199,
      total: 2,
      items: [
        { field: 'a', value: '1' },
        { field: 'b', value: 'rewritten' },
      ],
    });
    const folded = applyWriteLocally(current, next, [
      { kind: 'hashSet', key: 'k', field: 'b', value: 'rewritten' },
    ]);
    if (folded.kind !== 'hash') {
      throw new Error('kind changed');
    }
    expect(folded.items[0]).toBe(untouched);
    expect(folded.items[1]).toBe(next.kind === 'hash' ? next.items[1] : undefined);
    // Same promise for the sorted set: the neighbours of the written member
    // are the objects the window already had.
    const kept = { member: 'a', memberB64: 'YQ==', score: 1 };
    const zcurrent: ValuePage = { kind: 'zset', start: 0, end: 199, total: 2, items: [kept, { member: 'b', memberB64: 'Yg==', score: 2 }] };
    const znext = reply({ kind: 'zset', start: 0, end: 199, total: 2, items: [kept, { member: 'b', memberB64: 'Yg==', score: 9 }] });
    const zfolded = applyWriteLocally(zcurrent, znext, [
      { kind: 'zsetAdd', key: 'k', member: 'b', memberB64: 'Yg==', score: 9 },
    ]);
    if (zfolded.kind !== 'zset') {
      throw new Error('kind changed');
    }
    expect(zfolded.items[0]).toBe(kept);
  });
});
