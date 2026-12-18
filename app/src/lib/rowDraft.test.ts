import { describe, expect, it } from 'vitest';

import {
  evaluateRowDraft,
  pageRowSubjects,
  payloadKey,
  rowAddressOf,
  rowHasMeta,
  rowMetaKey,
  rowMetaOf,
  rowValueKey,
  rowWriteOps,
  writtenPayloadKey,
  type RowSubject,
} from './rowDraft';
import type { ValuePage } from './types';

/** A draft typed against a row, with the companion left blank unless given. */
function typed(row: RowSubject, value: string, meta?: string) {
  return evaluateRowDraft(row, { value, meta: meta ?? rowMetaOf(row) });
}

/** The same against a pane that opened on other text than the row stores. */
function derived(row: RowSubject, value: string, baseline: string, meta?: string) {
  return evaluateRowDraft(row, { value, meta: meta ?? rowMetaOf(row), baseline });
}

const entry: RowSubject = { kind: 'list', ordinal: 1, value: 'alpha' };
const member: RowSubject = { kind: 'set', ordinal: 2, value: 'beta' };
const scored: RowSubject = { kind: 'zset', ordinal: 3, value: 'gamma', score: 1.5 };
const fielded: RowSubject = { kind: 'hash', ordinal: 4, value: 'delta', field: 'name' };

describe('row shape', () => {
  it('gives a companion only to the kinds addressed by one', () => {
    expect([rowHasMeta(entry.kind), rowHasMeta(member.kind)]).toEqual([false, false]);
    expect([rowHasMeta(scored.kind), rowHasMeta(fielded.kind)]).toEqual([true, true]);
    expect([rowMetaKey(entry.kind), rowMetaKey(member.kind)]).toEqual([null, null]);
    expect(rowMetaKey(scored.kind)).toBe('value.score');
    expect(rowMetaKey(fielded.kind)).toBe('value.field');
  });

  it('names a payload after what it is in its kind', () => {
    expect(rowValueKey(entry.kind)).toBe('value.value');
    expect(rowValueKey(fielded.kind)).toBe('value.value');
    expect(rowValueKey(member.kind)).toBe('value.member');
    expect(rowValueKey(scored.kind)).toBe('value.member');
  });

  it('seeds the companion from the row it came from', () => {
    expect(rowMetaOf(fielded)).toBe('name');
    expect(rowMetaOf(scored)).toBe('1.5');
    expect(rowMetaOf(entry)).toBe('');
    // A zset row that arrived without a weight has nothing to show, rather than
    // a zero that would read as a score someone chose.
    expect(rowMetaOf({ kind: 'zset', ordinal: 1, value: 'x' })).toBe('');
  });
});

describe('payload identity', () => {
  // A member stored gzipped: the pane shows its text, the key holds the bytes.
  const packed = 'H4sIAAAAAAAAACoqLlLRUQIA';
  const shown = '{"a":1}';

  it('names a payload by its bytes where it carries any', () => {
    expect(payloadKey(shown, packed)).toBe(packed);
    // Text stands in only for a payload that has no bytes beside it at all.
    expect([payloadKey('alpha', null), payloadKey('alpha', undefined)]).toEqual(['alpha', 'alpha']);
  });

  it('keys a text payload by the bytes it is stored as', () => {
    expect(writtenPayloadKey('alpha', packed)).toBe(packed);
    // Nothing was packed, so the text itself is what lands in the key — which is
    // how the page will hand the row back, base64 and all.
    expect(writtenPayloadKey('alpha')).toBe('YWxwaGE=');
    expect(writtenPayloadKey('你好')).toBe('5L2g5aW9');
  });

  it('follows a row across a save that left its bytes where they were', () => {
    const row: RowSubject = { kind: 'set', ordinal: 1, value: 'alpha', valueB64: 'YWxwaGE=' };
    const id = payloadKey(row.value, row.valueB64);
    // Undecoded text retyped unchanged is written as the same bytes, so it is no
    // rename and the pane keeps the row.
    expect(writtenPayloadKey('alpha')).toBe(id);
    expect(writtenPayloadKey('beta')).not.toBe(id);
    // Repacking a decoded payload through its decoder names the bytes it came
    // from whenever the text still compresses to them.
    expect(writtenPayloadKey(shown, packed)).toBe(payloadKey(shown, packed));
    expect(writtenPayloadKey('{"a":2}', 'H4sIAAAAAAAAAA==')).not.toBe(packed);
  });
});

describe('row draft: unchanged', () => {
  it('offers nothing to write when every field still matches', () => {
    for (const row of [entry, member, scored, fielded]) {
      expect(typed(row, row.value)).toEqual({ changed: false, invalid: false });
    }
  });

  it('counts a renamed hash field as a change', () => {
    expect(typed(fielded, fielded.value, 'title')).toEqual({ changed: true, invalid: false });
  });

  it('counts a rewritten list entry as a change', () => {
    expect(typed(entry, 'omega')).toEqual({ changed: true, invalid: false });
  });
});

describe('row draft: what may be blank', () => {
  it('lets a list hold an empty entry', () => {
    expect(typed(entry, '')).toEqual({ changed: true, invalid: false });
    expect(typed(entry, '   ')).toEqual({ changed: true, invalid: false });
  });

  it('refuses an empty member, which is the name Redis stores', () => {
    expect(typed(member, '')).toEqual({ changed: true, invalid: true });
    expect(typed(member, '  ')).toEqual({ changed: true, invalid: true });
    expect(typed(scored, '', '1.5').invalid).toBe(true);
  });

  it('lets a hash value go empty but never its field', () => {
    expect(typed(fielded, '')).toEqual({ changed: true, invalid: false });
    expect(typed(fielded, 'delta', '  ')).toEqual({ changed: true, invalid: true });
  });
});

describe('row draft: scores', () => {
  it('reads the companion as a weight and refuses anything else', () => {
    expect(typed(scored, scored.value, 'abc').invalid).toBe(true);
    expect(typed(scored, scored.value, '').invalid).toBe(true);
    expect(typed(scored, scored.value, '2.5')).toEqual({ changed: true, invalid: false });
  });

  it('compares weights as numbers, so retyping one is not an edit', () => {
    // `1.50` and `1.5` are the same score; offering a write for the difference
    // would suggest the row had changed when it had not.
    expect(typed(scored, scored.value, '1.50').changed).toBe(false);
    expect(typed(scored, scored.value, ' 1.5 ').changed).toBe(false);
  });

  it('treats an unparsable weight as both a change and a block', () => {
    expect(typed(scored, scored.value, 'x')).toEqual({ changed: true, invalid: true });
  });
});

describe('row draft: the text the pane came up with', () => {
  const packed: RowSubject = {
    kind: 'hash',
    ordinal: 4,
    value: 'eyJhIjoxfQ==',
    valueB64: 'eyJhIjoxfQ==',
    field: 'name',
  };

  it('does not read a reformat as an edit', () => {
    // Base64 on the row, the decoded JSON pretty-printed on the screen. The user
    // touched nothing, so nothing is worth writing back.
    expect(derived(packed, '{\n  "a": 1\n}', '{\n  "a": 1\n}')).toEqual({
      changed: false,
      invalid: false,
    });
  });

  it('reads a change against that text rather than against the stored one', () => {
    expect(derived(packed, '{\n  "a": 2\n}', '{\n  "a": 1\n}').changed).toBe(true);
    // And back to the text it opened on is no edit either way.
    expect(derived(packed, packed.value, packed.value).changed).toBe(false);
  });

  it('keeps a rename alone counting as an edit', () => {
    const state = derived(packed, '{\n  "a": 1\n}', '{\n  "a": 1\n}', 'title');
    expect(state).toEqual({ changed: true, invalid: false });
  });

  it('falls back to the stored text where the pane has no baseline', () => {
    expect(typed(packed, '{\n  "a": 1\n}').changed).toBe(true);
  });
});

describe('row address', () => {
  it('names a list by position, a member by its bytes, a hash by its field', () => {
    expect(rowAddressOf('list', { index: 7, value: 'x' })).toBe('7');
    expect(rowAddressOf('set', { index: 7, value: 'x', valueB64: 'eA==' })).toBe('eA==');
    expect(rowAddressOf('set', { index: 7, value: 'x' })).toBe('x');
    expect(rowAddressOf('hash', { index: 7, value: 'x', field: 'name' })).toBe('name');
  });
});

describe('rows of a fetched page', () => {
  it('addresses the rows the way the grid keys them', () => {
    const page: ValuePage = {
      kind: 'set',
      start: 4,
      end: 5,
      total: 9,
      items: ['a', 'b'],
      itemsB64: ['YQ==', 'Yg=='],
    };
    expect(pageRowSubjects(page)).toEqual([
      { address: 'YQ==', subject: { kind: 'set', ordinal: 5, value: 'a', valueB64: 'YQ==' } },
      { address: 'Yg==', subject: { kind: 'set', ordinal: 6, value: 'b', valueB64: 'Yg==' } },
    ]);
  });

  it('carries the field a hash stores and the weight a zset stores', () => {
    const hash: ValuePage = {
      kind: 'hash',
      start: 0,
      end: 0,
      total: 1,
      items: [{ field: 'name', value: 'ann', valueB64: null }],
    };
    expect(pageRowSubjects(hash)).toEqual([
      {
        address: 'name',
        subject: { kind: 'hash', ordinal: 1, value: 'ann', valueB64: null, field: 'name' },
      },
    ]);
    const sorted: ValuePage = {
      kind: 'zset',
      start: 2,
      end: 2,
      total: 3,
      items: [{ member: 'ply', score: 4.5, memberB64: 'cGx5' }],
    };
    expect(pageRowSubjects(sorted)).toEqual([
      {
        address: 'cGx5',
        subject: { kind: 'zset', ordinal: 3, value: 'ply', valueB64: 'cGx5', score: 4.5 },
      },
    ]);
  });

  it('addresses a stream entry by its ID for a detached pane', () => {
    const page: ValuePage = {
      kind: 'stream',
      entries: [
        {
          id: '1795699435407-0',
          fields: [{ field: 'f1', value: 'plain', valueB64: null }],
        },
      ],
      nextId: '0-0',
    };
    expect(pageRowSubjects(page)).toEqual([
      {
        address: '1795699435407-0',
        subject: {
          kind: 'stream',
          ordinal: 1,
          value: '{\n  "f1": "plain"\n}',
          streamId: '1795699435407-0',
          streamTime: expect.any(String),
        },
      },
    ]);
    expect(
      rowWriteOps({ kind: 'stream', ordinal: 1, value: '{}' }, 'events', { value: '{}' }),
    ).toBeNull();
  });

  it('finds no rows in a page that is not a collection', () => {
    expect(pageRowSubjects({ kind: 'empty' })).toEqual([]);
    expect(
      pageRowSubjects({
        kind: 'string',
        data: 'x',
        dataB64: 'eA==',
        encoding: 'utf8',
        offset: 0,
        nextOffset: 1,
        totalBytes: 1,
      }),
    ).toEqual([]);
  });
});

describe('row writes', () => {
  it('rewrites a list entry in place', () => {
    expect(rowWriteOps({ kind: 'list', ordinal: 8, value: 'x' }, 'pipe', { value: 'y' })).toEqual([
      { kind: 'listSet', key: 'pipe', index: 7, value: 'y', valueB64: undefined },
    ]);
  });

  it('writes a hash value under its own field, and moves a renamed one as a batch', () => {
    const row: RowSubject = { kind: 'hash', ordinal: 1, value: 'ann', field: 'name' };
    expect(rowWriteOps(row, 'h', { value: 'bo', field: 'name' })).toEqual([
      { kind: 'hashSet', key: 'h', field: 'name', value: 'bo', valueB64: undefined },
    ]);
    expect(rowWriteOps(row, 'h', { value: 'bo', field: 'nick' })?.map((op) => op.kind)).toEqual([
      'hashDelete',
      'hashSet',
    ]);
  });

  it('adds a new weight to the member a zset row already holds', () => {
    const row: RowSubject = { kind: 'zset', ordinal: 1, value: 'ply', score: 1, valueB64: 'cGx5' };
    expect(rowWriteOps(row, 'z', { value: 'ply', valueB64: 'cGx5', score: 2 })).toEqual([
      { kind: 'zsetAdd', key: 'z', member: 'ply', memberB64: 'cGx5', score: 2 },
    ]);
    expect(rowWriteOps(row, 'z', { value: 'foe', score: 2 })?.map((op) => op.kind)).toEqual([
      'zsetRemove',
      'zsetAdd',
    ]);
  });

  it('asks for nothing when a member is saved as it stands', () => {
    const row: RowSubject = { kind: 'set', ordinal: 1, value: 'ply', valueB64: 'cGx5' };
    expect(rowWriteOps(row, 's', { value: 'ply', valueB64: 'cGx5' })).toBeNull();
    expect(rowWriteOps(row, 's', { value: 'foe' })?.map((op) => op.kind)).toEqual([
      'setRemove',
      'setAdd',
    ]);
  });
});
