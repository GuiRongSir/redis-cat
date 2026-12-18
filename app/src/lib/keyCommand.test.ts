import { describe, expect, it } from 'vitest';

import { redisRowCommand, redisStreamEntryCommand, redisWriteCommand } from './keyCommand';
import type { KeyMeta, KeyType, ValueEnvelope, ValuePage } from './types';

function envelope(page: ValuePage, keyType: KeyType = 'string', key = 'user:1'): ValueEnvelope {
  return {
    key,
    keyType,
    meta: { key, keyType, ttlMs: -1, memoryBytes: null, encoding: null, length: null } as KeyMeta,
    page,
    truncated: false,
    totalBytes: null,
  };
}

describe('redisWriteCommand', () => {
  it('copies a string as SET without any connection details', () => {
    const line = redisWriteCommand(
      envelope({
        kind: 'string',
        data: '70',
        dataB64: btoa('70'),
        encoding: 'utf8',
        offset: 0,
        nextOffset: 2,
        totalBytes: 2,
      }),
    );
    expect(line).toBe("SET 'user:1' '70'");
    expect(line).not.toContain('redis-cli');
    expect(line).not.toMatch(/-(h|p|n|a|u|s)\b/);
  });

  it('keeps binary payloads byte-exact', () => {
    expect(
      redisWriteCommand(
        envelope({ kind: 'binary', dataB64: btoa('\u0000\u00ff'), totalBytes: 2 }),
      ),
    ).toBe("SET 'user:1' $'\\x00\\xff'");
  });

  it('quotes a single quote in the key and the value', () => {
    expect(
      redisWriteCommand(
        envelope(
          {
            kind: 'string',
            data: "o'brien",
            dataB64: btoa("o'brien"),
            encoding: 'utf8',
            offset: 0,
            nextOffset: 7,
            totalBytes: 7,
          },
          'string',
          "a'b",
        ),
      ),
    ).toBe("SET 'a'\\''b' 'o'\\''brien'");
  });

  it('uses each collection own write command', () => {
    expect(
      redisWriteCommand(
        envelope(
          {
            kind: 'hash',
            start: 0,
            end: 1,
            total: 1,
            items: [{ field: 'name', value: 'cat' }],
          },
          'hash',
        ),
      ),
    ).toBe("HSET 'user:1' 'name' 'cat'");
    expect(
      redisWriteCommand(
        envelope(
          { kind: 'list', start: 0, end: 1, total: 1, items: ['a'], itemsB64: [] },
          'list',
        ),
      ),
    ).toBe("RPUSH 'user:1' 'a'");
    expect(
      redisWriteCommand(
        envelope(
          { kind: 'set', start: 0, end: 1, total: 1, items: ['a'], itemsB64: [] },
          'set',
        ),
      ),
    ).toBe("SADD 'user:1' 'a'");
    expect(
      redisWriteCommand(
        envelope(
          {
            kind: 'zset',
            start: 0,
            end: 1,
            total: 1,
            items: [{ member: 'a', score: 2.5 }],
          },
          'zset',
        ),
      ),
    ).toBe("ZADD 'user:1' 2.5 'a'");
  });

  it('refuses to invent a write for a type the page cannot rebuild', () => {
    expect(redisWriteCommand(envelope({ kind: 'hll', count: 12 }, 'hll'))).toBeNull();
  });

  it('writes one stream entry back at its own id', () => {
    expect(
      redisStreamEntryCommand('events', {
        id: '1795699435407-0',
        fields: [{ field: 'f1', value: 'plain' }],
      }),
    ).toBe("XADD 'events' '1795699435407-0' 'f1' 'plain'");
  });
});

describe('redisRowCommand', () => {
  it('writes one hash field', () => {
    expect(
      redisRowCommand({ kind: 'hash', key: 'user:1', field: 'name', value: "O'Neil" }),
    ).toBe("HSET 'user:1' 'name' 'O'\\''Neil'");
  });

  it('writes one list element at its absolute index', () => {
    expect(redisRowCommand({ kind: 'list', key: 'queue', index: 3, value: 'task' })).toBe(
      "LSET 'queue' 3 'task'",
    );
  });

  it('writes one set member', () => {
    expect(redisRowCommand({ kind: 'set', key: 'tags', member: 'red' })).toBe("SADD 'tags' 'red'");
  });

  it('writes one zset member with its score', () => {
    expect(redisRowCommand({ kind: 'zset', key: 'rank', score: 2.5, member: 'a' })).toBe(
      "ZADD 'rank' 2.5 'a'",
    );
  });
});
