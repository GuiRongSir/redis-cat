import { describe, expect, it } from 'vitest';

import {
  diffInfo,
  diffJson,
  diffSheetRows,
  filterSections,
  matchesKind,
  matchesSearch,
  parseInfo,
  summarizeDiff,
  type ConfigDiffRow,
} from './configDiff';

const INFO_A = [
  '# Server',
  'redis_version:7.2.4',
  'redis_mode:standalone',
  'config_file:/etc/redis/redis.conf',
  '',
  '# Clients',
  'connected_clients:2',
  '',
  '# Memory',
  'used_memory:1048576',
  'maxmemory:0',
  '',
  '# Keyspace',
  'db0:keys=12,expires=0,avg_ttl=0',
  '',
].join('\r\n');

const INFO_B = [
  '# Server',
  'redis_version:7.4.0',
  'redis_mode:cluster',
  'config_file:/etc/redis/redis.conf',
  '',
  '# Clients',
  'connected_clients:2',
  '',
  '# Memory',
  'used_memory:1048576',
  'maxmemory:1073741824',
  '',
  '# Keyspace',
  'db0:keys=12,expires=0,avg_ttl=0',
  '',
].join('\n');

const row = (over: Partial<ConfigDiffRow> = {}): ConfigDiffRow => ({
  param: 'maxmemory',
  left: '0',
  right: '1gb',
  kind: 'changed',
  ...over,
});

describe('reading an INFO answer', () => {
  it('splits the report into the sections the server printed, in its order', () => {
    const sections = parseInfo(INFO_A);
    expect(sections.map((section) => section.name)).toEqual([
      'Server',
      'Clients',
      'Memory',
      'Keyspace',
    ]);
    expect(sections[0]!.fields.map((field) => field.param)).toEqual([
      'redis_version',
      'redis_mode',
      'config_file',
    ]);
  });

  it('splits a line at its first colon only', () => {
    const sections = parseInfo('# Keyspace\ndb0:keys=12,expires=0,avg_ttl=0');
    expect(sections[0]!.fields[0]).toEqual({
      param: 'db0',
      value: 'keys=12,expires=0,avg_ttl=0',
    });
  });

  it('keeps a field printed before any header instead of dropping it', () => {
    const sections = parseInfo('uptime_in_seconds:10\n# Server\nredis_version:7.2.4');
    expect(sections.map((section) => section.name)).toEqual(['default', 'Server']);
    expect(sections[0]!.fields[0]!.value).toBe('10');
  });

  it('ignores blank lines and anything that is neither a header nor a pair', () => {
    expect(parseInfo('\n\nnot a field\n# Server\n\n')).toEqual([{ name: 'Server', fields: [] }]);
  });
});

describe('diffing two INFO answers', () => {
  it('lists every field, marking the ones that disagree', () => {
    const diff = diffInfo(parseInfo(INFO_A), parseInfo(INFO_B));
    expect(diff.map((section) => section.name)).toEqual([
      'Server',
      'Clients',
      'Memory',
      'Keyspace',
    ]);
    expect(diff[0]!.rows).toEqual([
      { param: 'redis_version', left: '7.2.4', right: '7.4.0', kind: 'changed' },
      { param: 'redis_mode', left: 'standalone', right: 'cluster', kind: 'changed' },
      {
        param: 'config_file',
        left: '/etc/redis/redis.conf',
        right: '/etc/redis/redis.conf',
        kind: 'same',
      },
    ]);
    expect(diff[1]!.rows).toEqual([
      { param: 'connected_clients', left: '2', right: '2', kind: 'same' },
    ]);
    expect(diff[2]!.rows.map((entry) => entry.kind)).toEqual(['same', 'changed']);
  });

  it('keeps the server order rather than sorting the fields by name', () => {
    const left = parseInfo('# Memory\nused_memory:1\nmaxmemory:0\nmem_fragmentation_ratio:1.1');
    const right = parseInfo('# Memory\nused_memory:2\nmaxmemory:2\nmem_fragmentation_ratio:1.2');
    expect(diffInfo(left, right)[0]!.rows.map((entry) => entry.param)).toEqual([
      'used_memory',
      'maxmemory',
      'mem_fragmentation_ratio',
    ]);
  });

  it('names a field one side does not report at all', () => {
    const left = parseInfo('# Stats\ntotal_net_input_bytes:10\n');
    const right = parseInfo('# Stats\ntotal_net_output_bytes:10\n');
    expect(diffInfo(left, right)[0]!.rows).toEqual([
      { param: 'total_net_input_bytes', left: '10', right: null, kind: 'onlyLeft' },
      { param: 'total_net_output_bytes', left: null, right: '10', kind: 'onlyRight' },
    ]);
  });

  it('keeps a section only the right instance reports beside the ones they share', () => {
    const left = parseInfo('# Server\nredis_version:7.2.4\n');
    const right = parseInfo(
      '# Server\nredis_version:7.2.4\n# Latencystats\nlatency_percentiles_usec_get:1\n',
    );
    const diff = diffInfo(left, right);
    expect(diff.map((section) => section.name)).toEqual(['Server', 'Latencystats']);
    expect(diff[0]!.rows[0]!.kind).toBe('same');
    expect(diff[1]!.rows[0]).toEqual({
      param: 'latency_percentiles_usec_get',
      left: null,
      right: '1',
      kind: 'onlyRight',
    });
  });

  it('reads two identical answers as agreements all the way down', () => {
    const diff = diffInfo(parseInfo(INFO_A), parseInfo(INFO_A));
    expect(diff.map((section) => section.name)).toEqual([
      'Server',
      'Clients',
      'Memory',
      'Keyspace',
    ]);
    expect(diff.every((section) => section.rows.every((entry) => entry.kind === 'same'))).toBe(
      true,
    );
    expect(summarizeDiff(diff.flatMap((section) => section.rows)).differing).toBe(0);
  });
});

describe('reading the diff', () => {
  it('counts each kind for the head, agreements apart', () => {
    const summary = summarizeDiff([
      row(),
      row({ param: 'a', kind: 'onlyLeft' }),
      row({ param: 'b', kind: 'onlyRight' }),
      row({ param: 'c', kind: 'same', left: '1', right: '1' }),
    ]);
    expect(summary).toEqual({
      changed: 1,
      onlyLeft: 1,
      onlyRight: 1,
      same: 1,
      differing: 3,
      total: 4,
    });
  });

  it('filters by kind and by a case-insensitive name', () => {
    const onlyLeft = row({ kind: 'onlyLeft', param: 'appendonly' });
    expect(matchesKind(onlyLeft, 'all')).toBe(true);
    expect(matchesKind(onlyLeft, 'changed')).toBe(false);
    expect(matchesKind(onlyLeft, 'onlyLeft')).toBe(true);
    expect(matchesKind(row({ kind: 'same' }), 'all')).toBe(true);
    expect(matchesKind(row({ kind: 'same' }), 'changed')).toBe(false);
    expect(matchesSearch(onlyLeft, 'APPEND')).toBe(true);
    expect(matchesSearch(onlyLeft, 'max')).toBe(false);
    expect(matchesSearch(onlyLeft, '  ')).toBe(true);
  });
});

describe('filtering the grouped diff', () => {
  const sections = [
    {
      name: 'Memory',
      rows: [row({ param: 'maxmemory' }), row({ param: 'used_memory', kind: 'onlyLeft' })],
    },
    { name: 'Replication', rows: [row({ param: 'role' })] },
  ];

  it('keeps every section when nothing is asked of it', () => {
    expect(filterSections(sections, 'all', '')).toEqual(sections);
  });

  it('drops the sections the filters emptied', () => {
    const kept = filterSections(sections, 'changed', '');
    expect(kept.map((section) => section.name)).toEqual(['Memory', 'Replication']);
    expect(kept[0]!.rows.map((entry) => entry.param)).toEqual(['maxmemory']);
    expect(filterSections(sections, 'onlyLeft', 'role')).toEqual([]);
  });

  it('matches a field name inside its section', () => {
    const kept = filterSections(sections, 'all', 'USED');
    expect(kept).toHaveLength(1);
    expect(kept[0]!.rows.map((entry) => entry.param)).toEqual(['used_memory']);
  });

  it('keeps a whole section when the search names it', () => {
    const kept = filterSections(sections, 'all', 'memory');
    expect(kept.map((section) => section.name)).toEqual(['Memory']);
    expect(kept[0]!.rows).toHaveLength(2);
    // The kind filter still applies to a section named by the search.
    expect(filterSections(sections, 'changed', 'memory')[0]!.rows).toHaveLength(1);
  });
});

describe('taking the filtered table away as a file', () => {
  const kept = [
    { name: 'Memory', rows: [row({ param: 'used_memory', left: '1', right: '2' })] },
    {
      name: 'Keyspace',
      rows: [row({ param: 'db0', left: '12', right: null, kind: 'onlyLeft' })],
    },
  ];
  const kindLabel = (kind: string) => `kind:${kind}`;

  it('writes one sheet line per parameter, section and kind carried along', () => {
    expect(diffSheetRows(kept, kindLabel)).toEqual([
      ['Memory', 'used_memory', 'kind:changed', '1', '2'],
      ['Keyspace', 'db0', 'kind:onlyLeft', '12', ''],
    ]);
  });

  it('writes the same rows as data, nulls kept and the pair named', () => {
    const document = JSON.parse(
      diffJson(kept, { name: 'A', address: '127.0.0.1:6379' }, { name: 'B', address: 'h:6380' }),
    );
    expect(document.left).toEqual({ name: 'A', address: '127.0.0.1:6379' });
    expect(document.right).toEqual({ name: 'B', address: 'h:6380' });
    expect(document.sections[0].rows[0].kind).toBe('changed');
    expect(document.sections[1]).toEqual({
      name: 'Keyspace',
      rows: [{ param: 'db0', left: '12', right: null, kind: 'onlyLeft' }],
    });
    expect(diffJson([], { name: '', address: '' }, { name: '', address: '' })).toMatch(/\n$/);
  });
});
