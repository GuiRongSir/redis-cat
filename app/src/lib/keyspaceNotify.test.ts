import { describe, expect, it } from 'vitest';

import {
  anyEventMatches,
  enableCommand,
  filterEvents,
  isNotifyChannel,
  NOTIFY_CLASSES,
  NOTIFY_EVENT_NAMES,
  notifyConfigFor,
  notifyConfigProblem,
  notifyJson,
  notifyKind,
  notifyPatterns,
  notifyScopes,
  notifySheetRows,
  parseNotifyChannel,
  readNotifyConfig,
  toggleChoice,
  viewBreaks,
  viewFilter,
  viewNarrowed,
  NOTIFY_VIEW_ALL,
  type NotifyEventRow,
  type NotifySource,
} from './keyspaceNotify';
import { formatExportClock } from './pubsub';
import type { CommandValue } from './types';

function row(
  key: number,
  event: string,
  keyName = 'user:1',
  db = 0,
  source: 'keyspace' | 'keyevent' = 'keyevent',
): NotifyEventRow {
  const channel =
    source === 'keyspace' ? `__keyspace@${db}__:${keyName}` : `__keyevent@${db}__:${event}`;
  return { key, at: key, source, db, event, keyName, channel };
}

function text(value: string): CommandValue {
  return { kind: 'string', value };
}

describe('channel parsing', () => {
  it('reads a keyspace channel as the key and its payload as the event', () => {
    expect(parseNotifyChannel('__keyspace@3__:user:42', 'hset')).toEqual({
      source: 'keyspace',
      db: 3,
      event: 'hset',
      keyName: 'user:42',
      channel: '__keyspace@3__:user:42',
    });
  });

  it('reads a keyevent channel as the event and its payload as the key', () => {
    expect(parseNotifyChannel('__keyevent@0__:expired', 'session:9')).toEqual({
      source: 'keyevent',
      db: 0,
      event: 'expired',
      keyName: 'session:9',
      channel: '__keyevent@0__:expired',
    });
  });

  it('keeps an empty key, which Redis allows, but not an empty event', () => {
    expect(parseNotifyChannel('__keyspace@0__:', 'del')?.keyName).toBe('');
    expect(parseNotifyChannel('__keyspace@0__:a', '   ')).toBeNull();
    expect(parseNotifyChannel('__keyevent@0__:', 'k')).toBeNull();
  });

  it('leaves a channel that is not a notification alone', () => {
    expect(parseNotifyChannel('news', 'hello')).toBeNull();
    expect(parseNotifyChannel('__keyeventx@0__:set', 'k')).toBeNull();
    expect(parseNotifyChannel('__keyevent@abc__:set', 'k')).toBeNull();
  });

  it('recognises the two prefixes and nothing else', () => {
    expect(isNotifyChannel('__keyspace@0__:a')).toBe(true);
    expect(isNotifyChannel('__keyevent@12__:*')).toBe(true);
    expect(isNotifyChannel('__notify@0__:a')).toBe(false);
    expect(isNotifyChannel('notify')).toBe(false);
  });
});

describe('event families', () => {
  it('names the exceptions and treats everything else as a write', () => {
    expect(notifyKind('del')).toBe('delete');
    expect(notifyKind('unlink')).toBe('delete');
    expect(notifyKind('expired')).toBe('expire');
    expect(notifyKind('persist')).toBe('expire');
    expect(notifyKind('evicted')).toBe('evict');
    // A hash field's own lifetime is a TTL change, not a write to the key.
    expect(notifyKind('hexpire')).toBe('expire');
    expect(notifyKind('hexpired')).toBe('expire');
    expect(notifyKind('hpersist')).toBe('expire');
    expect(notifyKind('hdel')).toBe('write');
    expect(notifyKind('rename_from')).toBe('meta');
    expect(notifyKind('type_changed')).toBe('type');
    expect(notifyKind('keymiss')).toBe('other');
    expect(notifyKind('hset')).toBe('write');
    // A name this build has never heard of is still a change to a key.
    expect(notifyKind('json.set')).toBe('write');
  });

  it('lists every event the catalog knows, whether or not one has arrived', () => {
    const names = NOTIFY_EVENT_NAMES;
    // Names the menu must offer before a single row exists.
    for (const name of ['set', 'hset', 'lpush', 'expired', 'evicted', 'keymiss', 'new']) {
      expect(names).toContain(name);
    }
    expect(names).toContain('type_changed');
    // Nothing is offered twice, and a read that publishes nothing is absent.
    expect(new Set(names).size).toBe(names.length);
    expect(names).not.toContain('get');
  });

  it('keeps the classes in the order the setting spells them', () => {
    expect(NOTIFY_CLASSES.map((entry) => entry.flag)).toEqual([
      'g',
      '$',
      'l',
      's',
      'h',
      'z',
      't',
      'x',
      'e',
      'm',
      'n',
      'o',
      'c',
    ]);
    // The event that ends an expiring key sits in the expiring class.
    expect(NOTIFY_CLASSES.find((entry) => entry.id === 'expire')?.events).toEqual(['expired']);
  });
});

describe('filters', () => {
  const rows = [
    row(1, 'set', 'a'),
    row(2, 'del', 'b', 1),
    row(3, 'expired', 'c', 1, 'keyspace'),
  ];

  it('hands the array back when nothing is narrowed', () => {
    const kept = filterEvents(rows, { dbs: null, sources: null, events: null, query: '' });
    expect(kept).toBe(rows);
  });

  it('keeps no row at all for a dimension narrowed to nothing', () => {
    expect(filterEvents(rows, { dbs: [], sources: null, events: null, query: '' })).toHaveLength(0);
    expect(filterEvents(rows, { dbs: null, sources: null, events: [], query: '' })).toHaveLength(0);
  });

  it('narrows by database, source and event together', () => {
    const kept = filterEvents(rows, {
      dbs: [1],
      sources: ['keyspace'],
      events: ['expired'],
      query: '',
    });
    expect(kept.map((event) => event.keyName)).toEqual(['c']);
    expect(
      filterEvents(rows, { dbs: [1], sources: ['keyevent'], events: null, query: '' }),
    ).toHaveLength(1);
  });

  it('matches the key, the event or the database, case aside', () => {
    expect(
      filterEvents(rows, { dbs: null, sources: null, events: null, query: ' C ' }),
    ).toHaveLength(1);
    expect(
      filterEvents(rows, { dbs: null, sources: null, events: null, query: 'DEL' }),
    ).toHaveLength(1);
    expect(
      filterEvents(rows, { dbs: null, sources: null, events: null, query: 'db1' }),
    ).toHaveLength(2);
    expect(
      filterEvents(rows, { dbs: null, sources: null, events: null, query: 'zzz' }),
    ).toHaveLength(0);
  });

  it('answers whether anything survives without building the list', () => {
    const all = { dbs: null, sources: null, events: null, query: '' };
    expect(anyEventMatches(rows, all)).toBe(true);
    expect(anyEventMatches([], all)).toBe(false);
    // The flag and the list never disagree, narrowed dimensions included.
    const narrowed = { dbs: [1], sources: null, events: null, query: 'zzz' };
    expect(anyEventMatches(rows, narrowed)).toBe(false);
    expect(filterEvents(rows, narrowed)).toHaveLength(0);
    const kept = filterEvents(rows, { dbs: null, sources: null, events: null, query: 'db1' });
    expect(anyEventMatches(rows, { dbs: null, sources: null, events: null, query: 'db1' })).toBe(
      kept.length > 0,
    );
  });
});

describe('the view filter', () => {
  it('reads an untouched view as nothing narrowed', () => {
    expect(viewNarrowed(NOTIFY_VIEW_ALL)).toBe(false);
    expect(viewBreaks(NOTIFY_VIEW_ALL)).toBe(0);
    expect(viewFilter(NOTIFY_VIEW_ALL, '')).toEqual({
      dbs: null,
      sources: null,
      events: null,
      query: '',
    });
  });

  it('counts each narrowed dimension and keeps one side as it is', () => {
    const view = { sources: ['keyspace'] as NotifySource[], dbs: [1], picked: null };
    expect(viewBreaks(view)).toBe(2);
    expect(viewNarrowed(view)).toBe(true);
    expect(viewFilter(view, 'del')).toEqual({
      dbs: [1],
      sources: ['keyspace'],
      events: null,
      query: 'del',
    });
  });

  it('lets a view keep no side at all, which no subscription may', () => {
    const view = { sources: [] as NotifySource[], dbs: null, picked: null };
    expect(viewBreaks(view)).toBe(1);
    expect(viewFilter(view, '').sources).toEqual([]);
  });
});

describe('select all', () => {
  const all = ['set', 'del', 'expired'];

  it('keeps every other name when one is unticked from the whole list', () => {
    expect(toggleChoice(all, null, 'del')).toEqual(['set', 'expired']);
    expect(toggleChoice([0, 1, 2], null, 2)).toEqual([0, 1]);
  });

  it('adds and removes names beside the ones already chosen', () => {
    expect(toggleChoice(all, ['del'], 'expired')).toEqual(['del', 'expired']);
    expect(toggleChoice(all, ['del', 'expired'], 'del')).toEqual(['expired']);
    // Nothing chosen yet is still nothing chosen, not the whole list.
    expect(toggleChoice(all, [], 'del')).toEqual(['del']);
    expect(toggleChoice(all, ['del'], 'del')).toEqual([]);
  });

  it('folds a list that grew back to every name into no narrowing', () => {
    expect(toggleChoice(all, ['del', 'expired'], 'set')).toBeNull();
  });
});

describe('the server setting', () => {
  it('reads the flat pair a RESP2 server answers', () => {
    const value: CommandValue = {
      kind: 'array',
      value: [text('notify-keyspace-events'), text('AKE')],
    };
    expect(readNotifyConfig(value)).toEqual({ flags: 'AKE', error: null });
  });

  it('reads the map a RESP3 server answers', () => {
    const value: CommandValue = {
      kind: 'map',
      value: [{ key: 'notify-keyspace-events', value: text('Kx') }],
    };
    expect(readNotifyConfig(value).flags).toBe('Kx');
  });

  it('reports a refusal and a setting the server never mentions apart', () => {
    expect(readNotifyConfig({ kind: 'error', message: 'NOPERM' })).toEqual({
      flags: null,
      error: 'NOPERM',
    });
    expect(readNotifyConfig({ kind: 'empty' })).toEqual({ flags: null, error: null });
    expect(
      readNotifyConfig({ kind: 'array', value: [text('maxmemory'), text('0')] }),
    ).toEqual({ flags: null, error: null });
  });

  it('reads the sides a flag string actually publishes on', () => {
    expect(notifyScopes('')).toEqual([]);
    // `A` is the class alias and carries neither channel.
    expect(notifyScopes('A')).toEqual([]);
    expect(notifyScopes('KEA')).toEqual(['keyspace', 'keyevent']);
    expect(notifyScopes('Kgd')).toEqual(['keyspace']);
  });

  it('names the one thing standing between the setting and a row', () => {
    const reading = (flags: string | null, error: string | null = null) => ({ flags, error });
    expect(notifyConfigProblem(reading('A'), ['keyevent'])).toBe('off');
    expect(notifyConfigProblem(reading(''), ['keyevent'])).toBe('off');
    expect(notifyConfigProblem(reading('KE'), ['keyevent'])).toBe('classes');
    expect(notifyConfigProblem(reading('AKg'), ['keyevent'])).toBe('keyevent');
    expect(notifyConfigProblem(reading('AKE'), ['keyevent'])).toBeNull();
    // A class outside `A` counts as a class selection all the same.
    expect(notifyConfigProblem(reading('Kn'), ['keyevent'])).toBe('keyevent');
    expect(notifyConfigProblem(reading('KEn'), ['keyevent'])).toBeNull();
    // `a` is the array class Redis 8.8 added, and `A` carries it.
    expect(notifyConfigProblem(reading('Ka'), ['keyevent'])).toBe('keyevent');
    expect(notifyConfigProblem(reading(null), ['keyevent'])).toBe('unknown');
    expect(notifyConfigProblem(reading(null, 'NOPERM'), ['keyevent'])).toBe('error');
  });

  it('writes a setting that adds what is missing and removes nothing', () => {
    expect(notifyConfigFor('', ['keyevent'])).toBe('AE');
    expect(notifyConfigFor(null, ['keyspace', 'keyevent'])).toBe('AKE');
    expect(notifyConfigFor('AKE', ['keyevent'])).toBe('AKE');
    // A class selection somebody else tuned is kept rather than widened.
    expect(notifyConfigFor('g', ['keyspace'])).toBe('gK');
    // `m`, `n`, `o` and `c` are classes `A` does not carry, so a selection of
    // them is left alone rather than widened to every class.
    expect(notifyConfigFor('En', ['keyspace', 'keyevent'])).toBe('nKE');
    // A side somebody else asked for stays set.
    expect(notifyConfigFor('Kx', ['keyevent'])).toBe('xKE');
  });

  it('writes the classes the chosen events belong to', () => {
    // Ticking `expired` alone asks for a class the string setting lacks.
    expect(notifyConfigFor('K$E', ['keyevent'], ['expired'])).toBe('$xKE');
    // `A` already stands for every class except m, n, o and c.
    expect(notifyConfigFor('AKE', ['keyevent'], ['expired'])).toBe('AKE');
    // Those four are the ones `A` does not stand for.
    expect(notifyConfigFor('AKE', ['keyevent'], ['keymiss'])).toBe('AmKE');
    // A setting with no class of its own takes the chosen ones rather than `A`:
    // `A` would publish every other class for this page to throw away, and it
    // would still leave `m`, `n`, `o` and `c` silent.
    expect(notifyConfigFor('', ['keyspace', 'keyevent'], ['keymiss'])).toBe('mKE');
    expect(notifyConfigFor('KE', ['keyspace', 'keyevent'], ['keymiss', 'new'])).toBe('mnKE');
    // Nothing chosen asks nothing of the setting.
    expect(notifyConfigFor('K$E', ['keyevent'], [])).toBe('$KE');
  });

  it('names a class the chosen events need but the setting lacks', () => {
    const reading = (flags: string) => ({ flags, error: null });
    expect(notifyConfigProblem(reading('K$E'), ['keyevent'], ['expired'])).toBe('events');
    expect(notifyConfigProblem(reading('$xKE'), ['keyevent'], ['expired'])).toBeNull();
    expect(notifyConfigProblem(reading('AKE'), ['keyevent'], ['keymiss'])).toBe('events');
    expect(notifyConfigProblem(reading('AKEm'), ['keyevent'], ['keymiss'])).toBeNull();
    // A source the setting does not carry is still named first, since nothing
    // on that side arrives whatever the classes say.
    expect(notifyConfigProblem(reading('$E'), ['keyevent', 'keyspace'], ['expired'])).toBe(
      'keyspace',
    );
  });

  it('spells the line the console would accept', () => {
    expect(enableCommand('AKE')).toBe('CONFIG SET notify-keyspace-events "AKE"');
  });
});

describe('subscription patterns', () => {
  it('asks for the whole keyspace in one hold when no database is chosen', () => {
    expect(notifyPatterns(null, ['keyevent'])).toEqual([
      { name: '__keyevent@*__:*', pattern: true },
    ]);
  });

  it('asks for nothing when the database list was emptied out', () => {
    expect(notifyPatterns([], ['keyevent'])).toEqual([]);
  });

  it('gives each chosen database a pattern of its own, side by side', () => {
    expect(notifyPatterns([3, 0], ['keyspace', 'keyevent'])).toEqual([
      { name: '__keyspace@3__:*', pattern: true },
      { name: '__keyspace@0__:*', pattern: true },
      { name: '__keyevent@3__:*', pattern: true },
      { name: '__keyevent@0__:*', pattern: true },
    ]);
  });

  it('asks for the chosen events by name on the side named after them', () => {
    expect(notifyPatterns([0], ['keyevent'], ['set', 'expired'])).toEqual([
      { name: '__keyevent@0__:set', pattern: true },
      { name: '__keyevent@0__:expired', pattern: true },
    ]);
  });

  it('cannot pick an event on the key side, so it keeps the whole side', () => {
    // A keyspace channel is named after the key, not the event; the store
    // drops what was not asked for instead.
    expect(notifyPatterns(null, ['keyspace'], ['set'])).toEqual([
      { name: '__keyspace@*__:*', pattern: true },
    ]);
  });

  it('asks for nothing when no event is chosen at all', () => {
    expect(notifyPatterns(null, ['keyspace', 'keyevent'], [])).toEqual([]);
  });
});

describe('export', () => {
  const rows = [row(1, 'set', 'a'), row(2, 'del', 'b', 2, 'keyspace')];

  it('writes the columns the grid shows, with the database as a number', () => {
    const sheet = notifySheetRows(rows, {
      header: [],
      source: (source) => (source === 'keyspace' ? 'space' : 'event'),
    });
    expect(sheet[0]).toEqual([formatExportClock(1), 'event', 0, 'set', 'a', '__keyevent@0__:set']);
    expect(sheet[1]?.[1]).toBe('space');
    expect(sheet[1]?.[2]).toBe(2);
  });

  it('keeps the raw source in JSON and names the instant twice', () => {
    const records = JSON.parse(notifyJson([rows[1] as NotifyEventRow])) as {
      source: string;
      db: number;
      event: string;
      key: string;
      receivedAtIso: string;
    }[];
    expect(records[0]?.source).toBe('keyspace');
    expect(records[0]?.db).toBe(2);
    expect(records[0]?.event).toBe('del');
    expect(records[0]?.key).toBe('b');
    expect(records[0]?.receivedAtIso).toBe(new Date(2).toISOString());
  });
});
