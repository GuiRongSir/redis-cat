import { describe, expect, it } from 'vitest';

import {
  draftOps,
  draftShapeOf,
  emptyRow,
  parseImportedContent,
  usedRows,
  validateDraft,
  type KeyDraft,
} from './keyDraft';

/** A draft with everything but the part a case is about. */
function draft(changes: Partial<KeyDraft>): KeyDraft {
  return {
    type: 'string',
    name: 'app:user:1',
    db: 0,
    ttl: '',
    text: '',
    rows: [],
    ...changes,
  };
}

/** A rows-shaped draft holding exactly the given rows. */
function rowDraft(type: KeyDraft['type'], rows: KeyDraft['rows']): KeyDraft {
  return draft({ type, text: '', rows });
}

describe('draft shape', () => {
  it('gives the blob types a text area and the collections a grid', () => {
    expect(draftShapeOf('string').layout).toBe('text');
    expect(draftShapeOf('json').layout).toBe('text');
    expect(draftShapeOf('hash').fields).toEqual(['field', 'value']);
    expect(draftShapeOf('zset').fields).toEqual(['value', 'score']);
    expect(draftShapeOf('stream').fields).toEqual(['id', 'field', 'value']);
    expect(draftShapeOf('list').requiresRows).toBe(true);
  });

  it('pre-fills a stream id the way XADD wants one', () => {
    expect(emptyRow('stream')).toEqual({ id: '*', field: '', value: '' });
    expect(emptyRow('hash')).toEqual({ field: '', value: '' });
  });

  it('starts a zset row at score zero so an unweighted member drops right in', () => {
    expect(emptyRow('zset')).toEqual({ value: '', score: '0' });
    expect(emptyRow('list')).toEqual({ value: '' });
  });
});

describe('validateDraft', () => {
  it('names the first thing still missing', () => {
    expect(validateDraft(draft({ name: '  ' }))).toBe('keyspace.newKeyNameRequired');
    expect(validateDraft(draft({ name: 'k', text: '' }))).toBe('keyspace.newKeyValueRequired');
    expect(validateDraft(draft({ name: 'k', text: 'hello' }))).toBeNull();
  });

  it('refuses a JSON document the parser rejects', () => {
    expect(validateDraft(draft({ type: 'json', text: '{"a":' }))).toBe('keyspace.newKeyJsonInvalid');
    expect(validateDraft(draft({ type: 'json', text: '{"a":1}' }))).toBeNull();
  });

  it('requires at least one row of a collection, since Redis has no empty key', () => {
    expect(validateDraft(rowDraft('list', [emptyRow('list'), { value: '  ' }]))).toBe(
      'keyspace.newKeyValueRequired',
    );
    expect(validateDraft(rowDraft('list', [{ value: 'a' }]))).toBeNull();
  });

  it('judges every input a row carries', () => {
    expect(validateDraft(rowDraft('hash', [{ field: '', value: 'v' }]))).toBe('keyspace.newKeyFieldRequired');
    expect(validateDraft(rowDraft('zset', [{ value: 'm', score: 'abc' }]))).toBe('keyspace.newKeyScoreRequired');
    expect(validateDraft(rowDraft('zset', [{ value: 'm', score: '1.5' }]))).toBeNull();
    expect(validateDraft(rowDraft('stream', [{ id: '', field: 'f', value: 'v' }]))).toBeNull();
  });

  it('caps how many rows become a command each', () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({ value: `m${index}` }));
    expect(validateDraft(rowDraft('set', rows))).toBe('keyspace.newKeyTooManyRows');
  });
});

describe('draftOps', () => {
  it('lets the two blob types carry their TTL in the write itself', () => {
    expect(draftOps(draft({ text: 'v', ttl: '60' })).ops).toEqual([
      { kind: 'setString', key: 'app:user:1', data: 'v', ttlMs: 60000 },
    ]);
    expect(draftOps(draft({ type: 'json', text: '{}', ttl: '' })).ops).toEqual([
      { kind: 'jsonSet', key: 'app:user:1', data: '{}', ttlMs: null },
    ]);
  });

  it('hands a collection one command per row and the TTL separately', () => {
    const { ops, ttlMs } = draftOps(rowDraft('hash', [{ field: 'a', value: '1' }, { field: 'b', value: '2' }]));
    expect(ops).toEqual([
      { kind: 'hashSet', key: 'app:user:1', field: 'a', value: '1' },
      { kind: 'hashSet', key: 'app:user:1', field: 'b', value: '2' },
    ]);
    expect(draftOps(draft({ type: 'list', rows: [{ value: 'a' }], ttl: '30' })).ttlMs).toBe(30000);
    expect(ttlMs).toBeNull();
  });

  it('drops the members a set would only store once anyway', () => {
    const { ops } = draftOps(rowDraft('set', [{ value: 'a' }, { value: 'a' }, { value: 'b' }]));
    expect(ops).toEqual([
      { kind: 'setAdd', key: 'app:user:1', member: 'a' },
      { kind: 'setAdd', key: 'app:user:1', member: 'b' },
    ]);
  });

  it('asks the server for a stream id when the row leaves one out', () => {
    const { ops } = draftOps(rowDraft('stream', [{ id: '  ', field: 'f', value: 'v' }]));
    expect(ops).toEqual([
      { kind: 'streamAdd', key: 'app:user:1', id: '*', fields: [{ field: 'f', value: 'v' }], maxLen: null },
    ]);
  });
});

describe('parseImportedContent', () => {
  it('keeps the whole file as text for a string and demands JSON for a document', () => {
    expect(parseImportedContent('string', '  plain\ntext  ')).toEqual({ text: 'plain\ntext' });
    expect(parseImportedContent('json', '{"a":1}')).toEqual({ text: '{"a":1}' });
    expect(parseImportedContent('json', 'not json')).toBeNull();
  });

  it('turns an object into one hash row per field', () => {
    expect(parseImportedContent('hash', '{"name":"ada","age":36}')).toEqual({
      rows: [
        { field: 'name', value: 'ada' },
        { field: 'age', value: '36' },
      ],
    });
  });

  it('keeps nested values as the JSON text they came in', () => {
    expect(parseImportedContent('hash', '{"addr":{"city":"SF"}}')).toEqual({
      rows: [{ field: 'addr', value: '{"city":"SF"}' }],
    });
  });

  it('reads an array as elements, and pairs as members with weights', () => {
    expect(parseImportedContent('list', '["a","b"]')).toEqual({ rows: [{ value: 'a' }, { value: 'b' }] });
    expect(parseImportedContent('set', '[{"a":1},{"b":2}]')).toEqual({
      rows: [{ value: '{"a":1}' }, { value: '{"b":2}' }],
    });
    expect(parseImportedContent('zset', '{"a":1,"b":2}')).toEqual({
      rows: [
        { value: 'a', score: '1' },
        { value: 'b', score: '2' },
      ],
    });
    expect(parseImportedContent('zset', '[{"member":"a","score":3}]')).toEqual({
      rows: [{ value: 'a', score: '3' }],
    });
  });

  it('reads NDJSON one record per line', () => {
    expect(parseImportedContent('hash', '{"a":1}\n\n{"b":2}')).toEqual({
      rows: [
        { field: 'a', value: '1' },
        { field: 'b', value: '2' },
      ],
    });
  });

  it('reads CSV with its header naming the fields', () => {
    expect(parseImportedContent('hash', 'field,value\nname,ada\n city,"San, Francisco"')).toEqual({
      rows: [
        { field: 'name', value: 'ada' },
        { field: 'city', value: 'San, Francisco' },
      ],
    });
    expect(parseImportedContent('list', 'value\na\nb')).toEqual({ rows: [{ value: 'a' }, { value: 'b' }] });
  });

  it('refuses what does not fit the type it was imported into', () => {
    // A list of scalars names no fields, and a hash needs them.
    expect(parseImportedContent('hash', '["a","b"]')).toBeNull();
    expect(parseImportedContent('list', '{"a":1,"b":2}')).toEqual({
      rows: [{ value: 'a' }, { value: 'b' }],
    });
    expect(parseImportedContent('stream', '["a"]')).toBeNull();
    expect(parseImportedContent('list', '{oops')).toBeNull();
    expect(parseImportedContent('list', '   ')).toBeNull();
  });

  it('caps the rows it hands back', () => {
    const many = Array.from({ length: 600 }, (_, index) => index);
    const parsed = parseImportedContent('list', JSON.stringify(many));
    expect(usedRows(parsed?.rows ?? [])).toHaveLength(500);
  });
});
