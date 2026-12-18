//! Keyspace notifications seen as data rather than as a page: how a channel
//! names its event, which family an event belongs to, what the server's
//! `notify-keyspace-events` setting currently allows, and which rows a filter
//! keeps.
//!
//! Redis publishes every change twice, once per key and once per event name,
//! and the two are told apart by the channel alone — so reading a channel
//! belongs here, where a row is only a row, rather than in the store that
//! buffers them.

import { formatExportClock } from './pubsub';
import type { CommandValue, PubSubSubscription } from './types';

/** The two sides Redis publishes every event on. */
export type NotifySource = 'keyspace' | 'keyevent';

/** Both sides, in the order the configuration string spells them (`K`, `E`). */
export const NOTIFY_SOURCES: NotifySource[] = ['keyspace', 'keyevent'];

/** One parsed event. */
export interface NotifyEvent {
  source: NotifySource;
  db: number;
  /** The event name: `set`, `expired`, `rename_from`, `hset`, ... */
  event: string;
  keyName: string;
  /** The channel it arrived on, kept so a row can prove where it came from. */
  channel: string;
}

/** One buffered event: what arrived, plus when it reached this client. */
export interface NotifyEventRow extends NotifyEvent {
  key: number;
  at: number;
}

const KEYSPACE_CHANNEL = /^__keyspace@(\d+)__:([\s\S]*)$/;
const KEYEVENT_CHANNEL = /^__keyevent@(\d+)__:([\s\S]*)$/;

/**
 * A channel and its payload read as one event.
 *
 * The two sides carry the same two facts the other way round: a keyspace
 * channel names the key and its payload is the event, a keyevent channel names
 * the event and its payload is the key. A channel that is not a notification at
 * all — another client's own channel, say — answers null rather than becoming
 * a row with nothing in it.
 */
export function parseNotifyChannel(channel: string, payload: string): NotifyEvent | null {
  const byKey = KEYSPACE_CHANNEL.exec(channel);
  if (byKey) {
    const event = payload.trim();
    return event
      ? { source: 'keyspace', db: Number(byKey[1]), event, keyName: byKey[2], channel }
      : null;
  }
  const byEvent = KEYEVENT_CHANNEL.exec(channel);
  if (byEvent) {
    const event = byEvent[2];
    if (!event) {
      return null;
    }
    return { source: 'keyevent', db: Number(byEvent[1]), event, keyName: payload, channel };
  }
  return null;
}

/** Whether a subscription — or the channel one of them delivered — is a
 *  notification rather than a channel someone named. */
export function isNotifyChannel(name: string): boolean {
  return name.startsWith('__keyspace@') || name.startsWith('__keyevent@');
}

/** How an event reads at a glance, which is what the filter menu groups by. */
export type NotifyKind = 'write' | 'delete' | 'expire' | 'evict' | 'meta' | 'type' | 'other';

/** Every family, in the order the menu lists them. */
export const NOTIFY_KINDS: NotifyKind[] = [
  'write',
  'delete',
  'expire',
  'evict',
  'meta',
  'type',
  'other',
];

/**
 * The events that are not writes.
 *
 * A list of everything that *is* one would be a copy of the command table and
 * would still miss whatever a newer server or a module invents, so the default
 * is a write and only the exceptions are named. `keymiss` is a read, and the
 * only one of the exceptions that is not itself a change.
 */
const NOT_WRITES: Record<string, NotifyKind> = {
  del: 'delete',
  unlink: 'delete',
  expired: 'expire',
  expire: 'expire',
  expireat: 'expire',
  pexpire: 'expire',
  pexpireat: 'expire',
  persist: 'expire',
  // Field-level lifetimes: `HEXPIRE` and its variants, the fields that then
  // run out, and the ones whose TTL was cleared. They are the TTL half of a
  // hash rather than a write to it.
  hexpire: 'expire',
  hexpired: 'expire',
  hpersist: 'expire',
  evicted: 'evict',
  rename_from: 'meta',
  rename_to: 'meta',
  move_from: 'meta',
  move_to: 'meta',
  copy_to: 'meta',
  restore: 'meta',
  migrate_from: 'meta',
  migrate_to: 'meta',
  type_changed: 'type',
  keymiss: 'other',
};

export function notifyKind(event: string): NotifyKind {
  return NOT_WRITES[event] ?? 'write';
}

/* ------------------------------------------------------------------ filters */

// The tick arithmetic is shared with every other checklist that offers a
// select-all row, so one rule governs them all.
export { toggleChoice } from './choices';

/** What the table shows; null keeps everything of that dimension, and an empty
 *  list keeps nothing. */
export interface NotifyFilter {
  /** Databases kept. Null keeps every database. */
  dbs: number[] | null;
  /** Sides kept. Null keeps both. */
  sources: NotifySource[] | null;
  /** Event names kept. Null keeps every event. */
  events: string[] | null;
  /** Case-insensitive match on the key, the event or the database. */
  query: string;
}

/**
 * Whether one row survives the filter. Spelled once so the question "any row?"
 * and the list itself can never drift apart.
 */
function keepsEvent(row: NotifyEventRow, filter: NotifyFilter, needle: string): boolean {
  const { dbs, sources, events } = filter;
  if (dbs !== null && !dbs.includes(row.db)) {
    return false;
  }
  if (sources !== null && !sources.includes(row.source)) {
    return false;
  }
  if (events !== null && !events.includes(row.event)) {
    return false;
  }
  if (!needle) {
    return true;
  }
  return (
    row.keyName.toLowerCase().includes(needle) ||
    row.event.toLowerCase().includes(needle) ||
    `db${row.db}`.includes(needle)
  );
}

/** Whether the filter keeps at least one row — a control that needs only the
 *  yes/no answer, without building the list it would say yes to. */
export function anyEventMatches(rows: NotifyEventRow[], filter: NotifyFilter): boolean {
  const needle = filter.query.trim().toLowerCase();
  const { dbs, sources, events } = filter;
  if (dbs === null && sources === null && events === null && !needle) {
    return rows.length > 0;
  }
  return rows.some((row) => keepsEvent(row, filter, needle));
}

/**
 * The rows the filter keeps, newest-last like the buffer itself.
 *
 * A filter with no dimension set hands back the array it was given, so a live
 * feed being read with nothing selected does not rebuild every row on every
 * event. A dimension narrowed to nothing keeps no row at all — that is the
 * difference between "everything" and "nothing chosen".
 */
export function filterEvents(rows: NotifyEventRow[], filter: NotifyFilter): NotifyEventRow[] {
  const needle = filter.query.trim().toLowerCase();
  const { dbs, sources, events } = filter;
  if (dbs === null && sources === null && events === null && !needle) {
    return rows;
  }
  return rows.filter((row) => keepsEvent(row, filter, needle));
}

/* ------------------------------------------------------------- view filter */

/**
 * What the transcript keeps on screen, as the rail's filter panel holds it.
 *
 * This narrows rows that have already arrived, and nothing else: the wire is
 * decided by the subscription behind the gear, so a view showing one side, one
 * database or a handful of events asks the server for none of that. It follows
 * that the sides may be emptied here — a view of no side is a view of nothing,
 * where a subscription of no side would be a subscription to nothing.
 */
export interface NotifyView {
  /** Sides kept. Naming both is the same as narrowing none. */
  sources: NotifySource[];
  /** Databases kept. Null keeps every database. */
  dbs: number[] | null;
  /** Event names kept. Null keeps every event. */
  picked: string[] | null;
}

/** Both sides, every database, every event: what arrived and nothing less. */
export const NOTIFY_VIEW_ALL: NotifyView = {
  sources: NOTIFY_SOURCES,
  dbs: null,
  picked: null,
};

/** How many of the view's three dimensions are narrowed, for the trigger's count. */
export function viewBreaks(view: NotifyView): number {
  return (
    Number(view.dbs !== null) +
    Number(view.picked !== null) +
    Number(view.sources.length < NOTIFY_SOURCES.length)
  );
}

/** Whether the view keeps fewer rows than arrived. */
export function viewNarrowed(view: NotifyView): boolean {
  return viewBreaks(view) > 0;
}

/**
 * The same view read as a filter, where "both sides" folds into null so the
 * untroubled case still hands back the buffer it was given.
 */
export function viewFilter(view: NotifyView, query: string): NotifyFilter {
  return {
    dbs: view.dbs,
    sources: view.sources.length < NOTIFY_SOURCES.length ? view.sources : null,
    events: view.picked,
    query,
  };
}

/* ------------------------------------------------------------------ catalog */

/** One class of events, as `notify-keyspace-events` names it. */
export interface NotifyClass {
  /** i18n suffix: `notify.class.<id>`. */
  id: string;
  /** The letter the setting uses for this class. */
  flag: string;
  /** Event names the class publishes, in the order the menu lists them. */
  events: string[];
}

/**
 * Every event name Redis publishes, grouped by the class it belongs to.
 *
 * This is read off the server's documentation rather than off the wire: a menu
 * built from what has already arrived can only offer what happened to occur,
 * so a subscription chosen from it would describe the past instead of asking
 * for the future. The classes are the setting's own letters, which keeps the
 * menu and the flag string two views of one fact.
 *
 * `d` — module key types — is absent on purpose: a module names its own events,
 * so there is no list a build of this client could carry. `a` — the array type
 * Redis 8.8 added — is absent for the same reason: its event names belong to a
 * preview API and are not in the published table yet.
 */
export const NOTIFY_CLASSES: NotifyClass[] = [
  {
    id: 'generic',
    flag: 'g',
    events: [
      'del',
      'expire',
      'expireat',
      'pexpire',
      'pexpireat',
      'persist',
      'rename_from',
      'rename_to',
      'move_from',
      'move_to',
      'copy_to',
      'restore',
      'sortstore',
    ],
  },
  { id: 'string', flag: '$', events: ['set', 'setrange', 'append', 'incrby', 'incrbyfloat'] },
  {
    id: 'list',
    flag: 'l',
    events: ['lpush', 'rpush', 'lpop', 'rpop', 'linsert', 'lset', 'lrem', 'ltrim'],
  },
  {
    id: 'set',
    flag: 's',
    events: ['sadd', 'srem', 'smove', 'spop', 'sinterstore', 'sunionstore', 'sdiffstore'],
  },
  {
    id: 'hash',
    flag: 'h',
    events: ['hset', 'hdel', 'hincrby', 'hincrbyfloat', 'hexpired', 'hpersist'],
  },
  {
    id: 'zset',
    flag: 'z',
    events: [
      'zadd',
      'zincr',
      'zrem',
      'zrembyrank',
      'zrembyscore',
      'zrembylex',
      'zpopmin',
      'zpopmax',
      'zinterstore',
      'zunionstore',
      'zdiffstore',
    ],
  },
  {
    id: 'stream',
    flag: 't',
    events: [
      'xadd',
      'xtrim',
      'xdel',
      'xgroup-create',
      'xgroup-createconsumer',
      'xgroup-delconsumer',
      'xgroup-destroy',
      'xgroup-setid',
      'xsetid',
    ],
  },
  { id: 'expire', flag: 'x', events: ['expired'] },
  { id: 'evict', flag: 'e', events: ['evicted'] },
  { id: 'keymiss', flag: 'm', events: ['keymiss'] },
  { id: 'new', flag: 'n', events: ['new'] },
  { id: 'overwritten', flag: 'o', events: ['overwritten'] },
  { id: 'changed', flag: 'c', events: ['type_changed'] },
];

/** Every event the catalog offers, which is the set a select-all row covers. */
export const NOTIFY_EVENT_NAMES: string[] = NOTIFY_CLASSES.flatMap((entry) => entry.events);

/* -------------------------------------------------------------- transcript */

/**
 * Rows kept per connection out of the box. A busy database writes faster than
 * anyone reads, so the buffer only ever holds the newest tail — and how long
 * that tail is remains the reader's to choose, up to the bound below.
 */
export const EVENT_LIMIT = 10_000;

/**
 * The most rows a connection will hold.
 *
 * The figure names what the store tolerates rather than what the field offers:
 * a large tail is the reader's business, but past this point the buffer stops
 * being a transcript of the recent past and becomes a memory leak with a
 * scrollbar.
 */
export const EVENT_LIMIT_MAX = 100_000;

/* ------------------------------------------------------------------- config */

/** The setting every server answers under `CONFIG GET`. */
export const NOTIFY_SETTING = 'notify-keyspace-events';

/**
 * The letters that select event classes. `A` stands for `g$lshztdxea` — every
 * class except `m`, `n`, `o` and `c`, which is why a setting of `A` alone
 * publishes nothing and why a selection built out of those four is still a
 * class selection. `a` is the array type Redis 8.8 added; older servers simply
 * never publish it.
 */
const CLASS_FLAGS = 'g$lshztdxeamnco';

/** What one `CONFIG GET notify-keyspace-events` came back with. */
export interface NotifyConfigReading {
  /** The flag string the server reports; null when it reports none at all. */
  flags: string | null;
  /** The server's own refusal, when the read itself failed. */
  error: string | null;
}

/** One scalar out of a command reply; a nested collection has none. */
function scalarOf(value: CommandValue): string | null {
  switch (value.kind) {
    case 'string':
    case 'status':
      return value.value;
    case 'integer':
      return String(value.value);
    case 'error':
      return null;
    case 'empty':
      return '';
    default:
      return null;
  }
}

/**
 * `CONFIG GET` as the flag string it holds.
 *
 * A server that speaks RESP2 answers a flat pair, one that speaks RESP3 answers
 * a map, and a server that refuses the command answers an error — three shapes
 * for one fact, which is why the reading names them apart instead of returning
 * an empty string for all of them.
 */
export function readNotifyConfig(value: CommandValue): NotifyConfigReading {
  if (value.kind === 'error') {
    return { flags: null, error: value.message };
  }
  if (value.kind === 'map') {
    const hit = value.value.find((entry) => entry.key === NOTIFY_SETTING);
    return hit ? { flags: scalarOf(hit.value) ?? '', error: null } : { flags: null, error: null };
  }
  if (value.kind === 'array') {
    const flat = value.value.map(scalarOf);
    for (let index = 0; index + 1 < flat.length; index += 2) {
      if (flat[index] === NOTIFY_SETTING) {
        return { flags: flat[index + 1] ?? '', error: null };
      }
    }
  }
  return { flags: null, error: null };
}

/** The sides a flag string actually publishes on. `A` carries neither. */
export function notifyScopes(flags: string | null): NotifySource[] {
  if (!flags) {
    return [];
  }
  return NOTIFY_SOURCES.filter((source) => flags.includes(source === 'keyspace' ? 'K' : 'E'));
}

function hasClasses(flags: string): boolean {
  return flags.includes('A') || CLASS_FLAGS.split('').some((letter) => flags.includes(letter));
}

/** The classes `A` does not stand for, so covered by `A` has to be asked apart. */
const OUTSIDE_A = 'mnoc';

/** The class letters a set of event names needs, in the catalog's own order. */
function classFlagsFor(events: string[] | null): string[] {
  if (events === null || events.length === 0) {
    return [];
  }
  return NOTIFY_CLASSES.filter((entry) => entry.events.some((name) => events.includes(name))).map(
    (entry) => entry.flag,
  );
}

/** Whether a flag string publishes every one of those classes. */
function classFlagsKept(flags: string, letters: string[]): boolean {
  return letters.every(
    (letter) => flags.includes(letter) || (flags.includes('A') && !OUTSIDE_A.includes(letter)),
  );
}

/** Why the current setting cannot deliver what the page is asking for. */
export type NotifyConfigProblem =
  | 'error'
  | 'unknown'
  | 'off'
  | 'classes'
  /** A class is selected, but not the one the chosen events belong to. */
  | 'events'
  | NotifySource
  | null;

/**
 * What stands between the setting and a row arriving.
 *
 * Order matters: nothing arrives at all without `K` or `E`, which is the one
 * mistake worth naming first — a server set to `A` looks enabled and publishes
 * nothing.
 *
 * Chosen events widen the classes the page needs: a setting that carries the
 * string class alone is silent for a page asking only for `expired`.
 */
export function notifyConfigProblem(
  reading: NotifyConfigReading,
  sources: NotifySource[],
  events: string[] | null = null,
): NotifyConfigProblem {
  if (reading.error) {
    return 'error';
  }
  const flags = reading.flags;
  if (flags === null) {
    return 'unknown';
  }
  if (notifyScopes(flags).length === 0) {
    return 'off';
  }
  if (!hasClasses(flags)) {
    return 'classes';
  }
  // A side that publishes nothing stands in the way whatever the classes say,
  // so it is named before the finer reading of which classes are missing.
  const silent = sources.find((source) => !notifyScopes(flags).includes(source));
  if (silent) {
    return silent;
  }
  const wanted = classFlagsFor(events);
  if (wanted.length > 0 && !classFlagsKept(flags, wanted)) {
    return 'events';
  }
  return null;
}

/**
 * The setting that would carry both what the server already has and the sides
 * this page subscribes to.
 *
 * Nothing already in the setting is removed: this client is not its only
 * consumer, so a side somebody else asked for stays set, and so does a class
 * selection somebody else made — including `m`, `n`, `o` and `c`, which `A`
 * does not carry. Only when no class is selected at all does `A` stand in,
 * since a scope without a class publishes nothing — and only when the page
 * asked for no particular class either: a page showing `keymiss` alone asks
 * for `m`, not for `A` with `m` hung on the end, which would publish every
 * other class only for this client to throw it away.
 *
 * Chosen events are the other half of that promise: their classes are added
 * when the setting does not already carry them, so ticking `expired` writes the
 * `x` the server needs to publish it.
 */
export function notifyConfigFor(
  current: string | null,
  sources: NotifySource[],
  events: string[] | null = null,
): string {
  const kept = (current ?? '').split('').filter((letter) => !/\s/.test(letter));
  const existing = NOTIFY_SOURCES.filter((source) =>
    kept.includes(source === 'keyspace' ? 'K' : 'E'),
  );
  const rest = kept.filter((letter) => letter !== 'K' && letter !== 'E');
  const missing = classFlagsFor(events).filter(
    (letter) => !classFlagsKept(rest.join(''), [letter]),
  );
  // A setting already carrying classes keeps them and gains the missing ones.
  // An empty one gains the chosen classes alone — or `A`, the widest scope, on
  // a page that narrowed nothing. `A` never absorbs `m`, `n`, `o` or `c`, so
  // appending them to it is not an option here.
  const classes = hasClasses(rest.join(''))
    ? [...rest, ...missing]
    : missing.length > 0
      ? missing
      : ['A', ...rest];
  const scopes = NOTIFY_SOURCES.filter(
    (source) => existing.includes(source) || sources.includes(source),
  ).map((source) => (source === 'keyspace' ? 'K' : 'E'));
  return [...classes, ...scopes].join('');
}

/** The line the console would accept to write that setting. */
export function enableCommand(flags: string): string {
  return `CONFIG SET ${NOTIFY_SETTING} "${flags}"`;
}

/* -------------------------------------------------------------- subscription */

/**
 * The patterns one scope needs. A selected database gets a pattern of its own,
 * so the server does the filtering; `null` asks for the whole keyspace in one
 * hold, and an empty list asks for nothing — a scope the reader emptied out.
 *
 * Chosen events narrow the keyevent side to one exact channel each, since that
 * channel is named after the event. The keyspace side is named after the key
 * instead, so no pattern there can pick an event: it keeps the whole side and
 * the store drops what the reader did not ask for.
 */
export function notifyPatterns(
  dbs: number[] | null,
  sources: NotifySource[],
  events: string[] | null = null,
): PubSubSubscription[] {
  if (events !== null && events.length === 0) {
    return [];
  }
  const scopes: (number | null)[] = dbs === null ? [null] : dbs;
  const patterns: PubSubSubscription[] = [];
  for (const source of NOTIFY_SOURCES) {
    if (!sources.includes(source)) {
      continue;
    }
    const head = source === 'keyspace' ? '__keyspace@' : '__keyevent@';
    for (const db of scopes) {
      const scope = `${head}${db ?? '*'}__:`;
      if (source === 'keyevent' && events !== null) {
        for (const event of events) {
          patterns.push({ name: `${scope}${event}`, pattern: true });
        }
      } else {
        patterns.push({ name: `${scope}*`, pattern: true });
      }
    }
  }
  return patterns;
}

/* ------------------------------------------------------------------- export */

/// Localised column names and side labels, resolved by the caller.
export interface NotifyExportLabels {
  header: string[];
  source: (source: NotifySource) => string;
}

/** Sheet rows in the order the grid shows them. */
export function notifySheetRows(
  rows: NotifyEventRow[],
  labels: NotifyExportLabels,
): (string | number)[][] {
  return rows.map((row) => [
    formatExportClock(row.at),
    labels.source(row.source),
    row.db,
    row.event,
    row.keyName,
    row.channel,
  ]);
}

/**
 * The same rows as data rather than as a picture of the grid: both the epoch
 * stamp and an ISO one, so a file read in another country means what it says.
 */
export function notifyJson(rows: NotifyEventRow[]): string {
  const records = rows.map((row) => ({
    source: row.source,
    db: row.db,
    event: row.event,
    key: row.keyName,
    channel: row.channel,
    receivedAt: row.at,
    receivedAtIso: new Date(row.at).toISOString(),
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}
