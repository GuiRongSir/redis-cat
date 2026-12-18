import type {
  HistorySort,
  OperationQuery,
  OperationStatus,
} from './types';

/** Local midnight of the day a timestamp falls in; the edge presets measure from. */
export function dayStamp(timestamp: number): number {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** `10/21 14:22:03` — the stamp a grid row fits in one column. The second is
 *  asked for outright: two writes in the same minute would otherwise read as
 *  one row stamped twice. */
export function formatShortTime(timestamp: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(timestamp);
}

/** `2026-10-21 14:22:03` — the exact moment shown in an opened row. */
export function formatTimestamp(timestamp: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(timestamp);
}

/* ------------------------------------------------------------------ kinds */

/** A section of the action filter: the value type or scope its kinds write to. */
export interface KindFamily {
  /** Literal shown as the section label; type names stay untranslated. */
  label: string;
  kinds: string[];
}

/** Every `kind` the backend logs, grouped the way the key types are grouped. */
export const KIND_FAMILIES: KindFamily[] = [
  { label: 'string', kinds: ['setString', 'setBit'] },
  { label: 'hash', kinds: ['hashSet', 'hashDelete'] },
  { label: 'list', kinds: ['listPush', 'listSet', 'listDelete', 'listTrim'] },
  { label: 'set', kinds: ['setAdd', 'setRemove'] },
  { label: 'zset', kinds: ['zsetAdd', 'zsetRemove'] },
  {
    label: 'stream',
    kinds: [
      'streamAdd',
      'streamDelete',
      'streamTrim',
      'streamGroupCreate',
      'streamGroupDestroy',
      'streamGroupSetId',
      'streamCreateConsumer',
      'streamAck',
      'streamAutoClaim',
    ],
  },
  { label: 'key', kinds: ['keyDelete', 'keyRename', 'keySetTtl'] },
  { label: 'batch', kinds: ['keyDeleteMany', 'keySetTtlMany', 'keyCopyMany', 'keyMoveMany'] },
  { label: 'console', kinds: ['console'] },
];

/**
 * Suffix of the `history.kind.*` label for a kind. Anything the UI does not
 * know yet still surfaces, under the generic write label.
 */
export function kindLabelKey(kind: string): string {
  return KIND_FAMILIES.some((family) => family.kinds.includes(kind)) ? kind : 'other';
}

/* ------------------------------------------------------------- time ranges */

/** Presets offered by the time filter, in menu order; `custom` is the picker. */
export type TimeRange = 'all' | 'today' | 'yesterday' | 'week' | 'month' | 'custom';

export const TIME_RANGES: Exclude<TimeRange, 'custom'>[] = [
  'all',
  'today',
  'yesterday',
  'week',
  'month',
];

/** Local midnight `days` before `from`; calendar arithmetic, so DST-safe. */
function daysBefore(from: number, days: number): number {
  const date = new Date(from);
  date.setDate(date.getDate() - days);
  return dayStamp(date.getTime());
}

/** Half-open window a preset covers, or null when the preset asks for everything. */
export function rangeWindow(
  range: TimeRange,
  now = Date.now(),
): { from: number; to: number } | null {
  const today = dayStamp(now);
  switch (range) {
    case 'today':
      return { from: today, to: now + 1 };
    case 'yesterday':
      return { from: daysBefore(today, 1), to: today };
    case 'week':
      return { from: daysBefore(today, 6), to: now + 1 };
    case 'month':
      return { from: daysBefore(today, 29), to: now + 1 };
    case 'custom':
    case 'all':
      return null;
  }
}

/**
 * The window a time filter actually reads: a preset's own, or the pair typed
 * into its custom picker. `from` included and `to` excluded, as every reader
 * here wants it, with a typed upper second counting itself. `null` comes back
 * when nothing is narrowed — a custom pair with neither bound is that same
 * nothing, not an empty range.
 */
export function pickedWindow(
  range: TimeRange,
  from: number | null,
  to: number | null,
  now = Date.now(),
): { from: number | null; to: number | null } | null {
  if (range === 'custom') {
    if (from === null && to === null) {
      return null;
    }
    return { from, to: to === null ? null : to + 1_000 };
  }
  return rangeWindow(range, now);
}

/* ------------------------------------------------------------------ filter */

/**
 * Everything the grid's head can narrow. Held as the draft the controls edit;
 * it only reaches SQLite when the search button commits it (see `applied` in the
 * store), so editing these fields never costs a query.
 */
export interface HistoryFilter {
  connId: string | null;
  /** Chosen action tags; empty means every action. */
  kinds: string[];
  status: OperationStatus | null;
  range: TimeRange;
  /** Bounds typed into the custom picker, in epoch milliseconds. */
  customFrom: number | null;
  customTo: number | null;
  search: string;
}

export const EMPTY_HISTORY_FILTER: HistoryFilter = {
  connId: null,
  kinds: [],
  status: null,
  range: 'all',
  customFrom: null,
  customTo: null,
  search: '',
};

/** Whether anything at all is narrowed, which is what the reset button unlocks. */
export function isFilterDirty(filter: HistoryFilter): boolean {
  return (
    filter.connId !== null ||
    filter.kinds.length > 0 ||
    filter.status !== null ||
    filter.range !== 'all' ||
    filter.search.trim() !== ''
  );
}

/**
 * Whether the controls hold a choice the rows on view were not queried with.
 * Nothing runs on its own any more, so this is what tells the search button to
 * ask for the click that would make the grid match the controls.
 */
export function isFilterPending(draft: HistoryFilter, applied: HistoryFilter): boolean {
  return filterSignature(draft) !== filterSignature(applied);
}

/** Order-insensitive shape of a filter, for telling two of them apart. */
function filterSignature(filter: HistoryFilter): string {
  return JSON.stringify([
    filter.connId,
    [...filter.kinds].sort(),
    filter.status,
    filter.range,
    filter.customFrom,
    filter.customTo,
    filter.search.trim(),
  ]);
}

/**
 * The window a filter selects, in the shape SQLite wants: `from` included,
 * `to` excluded. A picked second in the custom picker counts itself, so the
 * upper bound moves one second past what was picked.
 */
/** The pair a query sends when nothing is narrowed. */
const PICKED_ALL = { from: null, to: null };

export function timeWindow(
  filter: HistoryFilter,
  now = Date.now(),
): { from: number | null; to: number | null } {
  return pickedWindow(filter.range, filter.customFrom, filter.customTo, now) ?? PICKED_ALL;
}

/** `2026-10-21T14:30` — the shape a `datetime-local` field shows. */
export function toDateTimeInput(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(
    date.getHours(),
  )}:${pad2(date.getMinutes())}`;
}

/** `10/21 14:30:05` — one end of a range, in the form the trigger reads. */
function rangeMark(timestamp: number): string {
  const date = new Date(timestamp);
  const day = `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  return `${day} ${clock}`;
}

/**
 * Compact `10/21 14:30:05 → 10/21 18:00:00` summary shown on a time trigger.
 *
 * Written out rather than handed to `Intl`: both locales read a month and a day
 * the same way, and a 24-hour clock keeps every pair the same width — which is
 * what lets the trigger hold a whole range without an ellipsis. An opened record
 * still spells its moment in the reader's own locale; see `formatTimestamp`.
 */
export function formatRangeLabel(from: number | null, to: number | null): string {
  if (from == null && to == null) {
    return '';
  }
  return `${from == null ? '…' : rangeMark(from)} → ${to == null ? '…' : rangeMark(to)}`;
}

/* ------------------------------------------------------------------ query */

/**
 * The IPC payload for one grid page. Kept separate from the store so it can be
 * asserted on without a runtime: note the trimmed search becomes `null`, which
 * the backend reads as "no constraint" rather than "match everything". A null
 * sort is sent the same way, and the backend answers in its own newest-first
 * order — the state a released column returns to.
 */
export function historyQuery(
  filter: HistoryFilter,
  sort: { id: HistorySort; desc: boolean } | null,
  offset: number,
  limit: number,
  now = Date.now(),
): OperationQuery {
  const window = timeWindow(filter, now);
  const search = filter.search.trim();
  return {
    connId: filter.connId,
    kinds: filter.kinds,
    status: filter.status,
    from: window.from,
    to: window.to,
    search: search ? search : null,
    sortBy: sort?.id ?? null,
    sortDesc: sort ? sort.desc : null,
    offset,
    limit,
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}
