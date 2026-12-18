import type {
  ValueFilter,
  ValueFilterScope,
  ValueMatchMode,
  ValueScoreRangeKind,
  ValueStreamRangeKind,
} from './types';

/** Structured value kinds the filter rules apply to. */
export type ValueFilterKind = 'hash' | 'list' | 'set' | 'zset' | 'stream';

/** The filter a newly opened value panel starts with for one Redis type. */
export function emptyValueFilter(kind: ValueFilterKind): ValueFilter {
  return {
    text: '',
    mode: 'contains',
    scope: kind === 'hash' ? 'field' : 'any',
    indexFrom: kind === 'list' ? 0 : null,
    indexTo: kind === 'list' ? -1 : null,
    score: { kind: 'all', from: null, to: null },
    stream: { kind: 'all', fromTime: null, toTime: null, fromId: '', toId: '' },
  };
}

/** Whether a filter narrows the value at all. The list's 0..-1 is the default
 *  window, not a constraint, so it does not count as active. */
export function isValueFilterActive(filter: ValueFilter | null | undefined): boolean {
  if (!filter) {
    return false;
  }
  return (
    filter.text.trim() !== '' ||
    (filter.indexFrom ?? 0) !== 0 ||
    (filter.indexTo ?? -1) !== -1 ||
    filter.score.kind !== 'all' ||
    filter.stream.kind !== 'all'
  );
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function clampSafe(value: bigint): number {
  return value > MAX_SAFE_BIGINT ? Number.MAX_SAFE_INTEGER : Number(value);
}

/**
 * Parse a `milliseconds-sequence` stream id with BigInt, so a very long id can
 * still be compared without losing digits. Beyond the safe-integer range both
 * parts saturate at Number.MAX_SAFE_INTEGER; ordering stays stable for the ids
 * a client can realistically show.
 */
export function parseStreamIdParts(id: string): { ms: number; seq: number } | null {
  const match = /^(\d+)-(\d+)$/.exec(id);
  if (!match) {
    return null;
  }
  try {
    return { ms: clampSafe(BigInt(match[1])), seq: clampSafe(BigInt(match[2])) };
  } catch {
    return null;
  }
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Redis list indexes count from the tail when negative and clamp at both ends. */
function normalizedIndex(index: number, total: number): number {
  const max = Math.max(total - 1, 0);
  const raw = index < 0 ? total + index : index;
  return Math.min(Math.max(raw, 0), max);
}

/** Validate the type-specific part of a filter before it crosses IPC.
 *  Returns an i18n key for the first problem, or null when the filter is sound. */
export function validateValueFilter(
  kind: ValueFilterKind,
  filter: ValueFilter,
  total: number,
): string | null {
  if (kind === 'list') {
    const { indexFrom, indexTo } = filter;
    if (
      typeof indexFrom !== 'number' ||
      typeof indexTo !== 'number' ||
      !Number.isInteger(indexFrom) ||
      !Number.isInteger(indexTo)
    ) {
      return 'value.filter.invalidIndex';
    }
    return normalizedIndex(indexFrom, total) > normalizedIndex(indexTo, total)
      ? 'value.filter.invalidIndexRange'
      : null;
  }

  if (kind === 'zset') {
    const { score } = filter;
    if (score.kind === 'between') {
      if (!isFiniteNumber(score.from) || !isFiniteNumber(score.to)) {
        return 'value.filter.invalidScore';
      }
      return score.from > score.to ? 'value.filter.invalidScoreRange' : null;
    }
    if (score.kind === 'greaterThan') {
      return isFiniteNumber(score.from) ? null : 'value.filter.invalidScore';
    }
    if (score.kind === 'lessThan') {
      return isFiniteNumber(score.to) ? null : 'value.filter.invalidScore';
    }
    return null;
  }

  if (kind === 'stream') {
    const { stream } = filter;
    if (stream.kind === 'time') {
      if (!isFiniteNumber(stream.fromTime) || !isFiniteNumber(stream.toTime)) {
        return 'value.filter.invalidTime';
      }
      return stream.fromTime > stream.toTime ? 'value.filter.invalidTimeRange' : null;
    }
    if (stream.kind === 'id') {
      const from = parseStreamIdParts(stream.fromId);
      const to = parseStreamIdParts(stream.toId);
      if (!from || !to) {
        return 'value.filter.invalidStreamId';
      }
      if (from.ms > to.ms || (from.ms === to.ms && from.seq > to.seq)) {
        return 'value.filter.invalidStreamIdRange';
      }
      return null;
    }
    return null;
  }

  return null;
}

/** A short, stable caption for a filter button. Untranslated keys fall back to
 *  an empty caption rather than leaking the key into the interface. */
export function valueFilterSummary(filter: ValueFilter, t: (key: string) => string): string {
  if (!isValueFilterActive(filter)) {
    const none = t('value.filter.summary.none');
    return none === 'value.filter.summary.none' ? '' : none;
  }
  const parts: string[] = [];
  if (filter.text.trim()) {
    parts.push(filter.text.trim());
  }
  if (filter.indexFrom !== null || filter.indexTo !== null) {
    parts.push(`${filter.indexFrom ?? ''}..${filter.indexTo ?? ''}`);
  }
  if (filter.score.kind !== 'all') {
    const { from, to } = filter.score;
    parts.push(
      filter.score.kind === 'between'
        ? `${from ?? ''}..${to ?? ''}`
        : `${filter.score.kind === 'greaterThan' ? '>' : '<'}${from ?? to ?? ''}`,
    );
  }
  if (filter.stream.kind !== 'all') {
    if (filter.stream.kind === 'time') {
      parts.push(`${filter.stream.fromTime ?? ''}..${filter.stream.toTime ?? ''}`);
    } else {
      parts.push(`${filter.stream.fromId}..${filter.stream.toId}`);
    }
  }
  return parts.join(' · ');
}

/**
 * The type-specific window a search ran in: the index range of a list, the
 * score range of a sorted set, or the time / id range of a stream.
 */
export type ValueFilterSearchRange =
  | { kind: 'index'; from: number | null; to: number | null }
  | { kind: 'score'; mode: ValueScoreRangeKind; from: number | null; to: number | null }
  | {
      kind: 'stream';
      mode: ValueStreamRangeKind;
      fromTime: number | null;
      toTime: number | null;
      fromId: string;
      toId: string;
    };

/**
 * The whole of a filter a recent search keeps: the term, how it was matched,
 * where it looked, and the window it ran in. A search is only as reproducible
 * as all of those together, so the window is part of the entry rather than
 * left behind with the filter that applied it.
 */
export interface ValueFilterSearchEntry {
  text: string;
  mode: ValueMatchMode;
  scope: ValueFilterScope;
  /** The window the search ran in, or null when it ran in the whole value. */
  range: ValueFilterSearchRange | null;
}

/**
 * One condition of a remembered search, kept as a name and the value it used.
 * An enumerated value travels as an i18n key so it reads in the reader's own
 * language; a term, number, moment or id travels as literal text.
 */
export interface ValueFilterCondition {
  /** i18n key of the condition's name. */
  labelKey: string;
  /** i18n key of an enumerated value, or null when `text` carries the value. */
  valueKey: string | null;
  /** Literal value, empty when the condition was not set. */
  text: string;
  /** Whether the value is data and reads better in the mono face. */
  mono: boolean;
}

const MATCH_MODES: ValueMatchMode[] = ['contains', 'equals', 'startsWith', 'endsWith', 'glob'];
const FILTER_SCOPES: ValueFilterScope[] = ['any', 'field', 'value'];
const SCORE_RANGE_MODES: ValueScoreRangeKind[] = ['all', 'between', 'greaterThan', 'lessThan'];
const STREAM_RANGE_MODES: ValueStreamRangeKind[] = ['all', 'time', 'id'];

function isNullableNumber(value: unknown): boolean {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * The window a filter narrows by, or null when it narrows by none. The list's
 * default `0..-1` window is the whole list, so it is not a window at all.
 */
export function valueFilterSearchRange(
  kind: ValueFilterKind,
  filter: ValueFilter,
): ValueFilterSearchRange | null {
  if (kind === 'list') {
    const from = filter.indexFrom;
    const to = filter.indexTo;
    if (from === null && to === null) {
      return null;
    }
    if ((from ?? 0) === 0 && (to ?? -1) === -1) {
      return null;
    }
    return { kind: 'index', from, to };
  }
  if (kind === 'zset') {
    if (filter.score.kind === 'all') {
      return null;
    }
    return {
      kind: 'score',
      mode: filter.score.kind,
      from: filter.score.from,
      to: filter.score.to,
    };
  }
  if (kind === 'stream') {
    if (filter.stream.kind === 'all') {
      return null;
    }
    return {
      kind: 'stream',
      mode: filter.stream.kind,
      fromTime: filter.stream.fromTime,
      toTime: filter.stream.toTime,
      fromId: filter.stream.fromId,
      toId: filter.stream.toId,
    };
  }
  return null;
}

/** The search an entry remembers, or null when the filter narrowed nothing. */
export function valueFilterSearchEntry(
  kind: ValueFilterKind,
  filter: ValueFilter,
): ValueFilterSearchEntry | null {
  const text = filter.text.trim();
  const range = valueFilterSearchRange(kind, filter);
  if (!text && !range) {
    return null;
  }
  return { text, mode: filter.mode, scope: filter.scope, range };
}

/**
 * What tells two recent searches apart: the same term with another mode, scope
 * or window is another search, and both are kept.
 */
export function valueFilterSearchKey(entry: ValueFilterSearchEntry): string {
  return `${entry.scope}|${entry.mode}|${entry.text}|${valueFilterRangeKey(entry.range)}`;
}

function valueFilterRangeKey(range: ValueFilterSearchRange | null): string {
  if (!range) {
    return '';
  }
  if (range.kind === 'index') {
    return `i${range.from ?? ''}:${range.to ?? ''}`;
  }
  if (range.kind === 'score') {
    return `s${range.mode}:${range.from ?? ''}:${range.to ?? ''}`;
  }
  return `t${range.mode}:${range.fromTime ?? ''}:${range.toTime ?? ''}:${range.fromId}:${range.toId}`;
}

/** Whether a stored value is a usable window. */
export function isValueFilterSearchRange(value: unknown): value is ValueFilterSearchRange {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const range = value as Record<string, unknown>;
  if (range.kind === 'index') {
    return isNullableNumber(range.from) && isNullableNumber(range.to);
  }
  if (range.kind === 'score') {
    return (
      typeof range.mode === 'string' &&
      SCORE_RANGE_MODES.includes(range.mode as ValueScoreRangeKind) &&
      isNullableNumber(range.from) &&
      isNullableNumber(range.to)
    );
  }
  if (range.kind === 'stream') {
    return (
      typeof range.mode === 'string' &&
      STREAM_RANGE_MODES.includes(range.mode as ValueStreamRangeKind) &&
      isNullableNumber(range.fromTime) &&
      isNullableNumber(range.toTime) &&
      typeof range.fromId === 'string' &&
      typeof range.toId === 'string'
    );
  }
  return false;
}

/**
 * Whether a stored value is a usable recent search. A search without a window
 * is only worth keeping when it had a term, so an entry needs one or the other.
 */
export function isValueFilterSearchEntry(value: unknown): value is ValueFilterSearchEntry {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const entry = value as Record<string, unknown>;
  if (typeof entry.text !== 'string') {
    return false;
  }
  if (!MATCH_MODES.includes(entry.mode as ValueMatchMode)) {
    return false;
  }
  if (!FILTER_SCOPES.includes(entry.scope as ValueFilterScope)) {
    return false;
  }
  if (entry.range !== undefined && entry.range !== null && !isValueFilterSearchRange(entry.range)) {
    return false;
  }
  return entry.text.trim() !== '' || isValueFilterSearchRange(entry.range);
}

/** The i18n key naming the window a search ran in. */
export function valueFilterRangeLabelKey(range: ValueFilterSearchRange): string {
  if (range.kind === 'index') {
    return 'value.filter.rangeIndex';
  }
  if (range.kind === 'score') {
    return 'value.filter.rangeScore';
  }
  return range.mode === 'id' ? 'value.filter.rangeId' : 'value.filter.rangeTime';
}

const pad = (value: number) => String(value).padStart(2, '0');

/**
 * A window's moment in the reader's own time, the way the panel's date field
 * writes it, so a remembered range reads the same as the one it came from.
 */
function formatRangeTime(timestamp: number | null): string {
  if (timestamp === null || !Number.isFinite(timestamp)) {
    return '';
  }
  const date = new Date(timestamp);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** The window as the reader sees it: `0..10`, `>5`, `2026-01-01 00:00:00..…`. */
export function valueFilterRangeText(range: ValueFilterSearchRange): string {
  if (range.kind === 'index') {
    return `${range.from ?? ''}..${range.to ?? ''}`;
  }
  if (range.kind === 'score') {
    if (range.mode === 'greaterThan') {
      return `>${range.from ?? ''}`;
    }
    if (range.mode === 'lessThan') {
      return `<${range.to ?? ''}`;
    }
    return `${range.from ?? ''}..${range.to ?? ''}`;
  }
  if (range.mode === 'id') {
    return `${range.fromId}..${range.toId}`;
  }
  return `${formatRangeTime(range.fromTime)}..${formatRangeTime(range.toTime)}`;
}

function scoreModeKey(kind: ValueScoreRangeKind): string {
  switch (kind) {
    case 'between':
      return 'value.filter.scoreBetween';
    case 'greaterThan':
      return 'value.filter.scoreGreaterThan';
    case 'lessThan':
      return 'value.filter.scoreLessThan';
    default:
      return 'value.filter.scoreAll';
  }
}

function streamModeKey(kind: ValueStreamRangeKind): string {
  switch (kind) {
    case 'time':
      return 'value.filter.timeByTime';
    case 'id':
      return 'value.filter.timeById';
    default:
      return 'value.filter.timeAll';
  }
}

function conditionText(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '' : String(value);
}

/**
 * Every condition a filter of this kind offers, with the value it used —
 * including the ones left unset, so a remembered search can be read as a whole
 * rather than guessed from a term and a couple of unlabelled chips.
 */
export function valueFilterConditions(
  kind: ValueFilterKind,
  filter: ValueFilter,
): ValueFilterCondition[] {
  const conditions: ValueFilterCondition[] = [
    { labelKey: 'value.filter.term', valueKey: null, text: filter.text.trim(), mono: true },
    {
      labelKey: 'value.filter.mode',
      valueKey: valueFilterModeKey(filter.mode),
      text: '',
      mono: false,
    },
  ];
  // Only hash and stream offer a scope radio; the other kinds have no such
  // condition, so naming one in their history would invent a control.
  if (kind === 'hash' || kind === 'stream') {
    conditions.push({
      labelKey: 'value.filter.scope',
      valueKey: valueFilterScopeKey(filter.scope),
      text: '',
      mono: false,
    });
  }
  if (kind === 'list') {
    conditions.push(
      {
        labelKey: 'value.filter.indexFrom',
        valueKey: null,
        text: conditionText(filter.indexFrom),
        mono: true,
      },
      {
        labelKey: 'value.filter.indexTo',
        valueKey: null,
        text: conditionText(filter.indexTo),
        mono: true,
      },
    );
  } else if (kind === 'zset') {
    conditions.push(
      {
        labelKey: 'value.filter.scoreRange',
        valueKey: scoreModeKey(filter.score.kind),
        text: '',
        mono: false,
      },
      {
        labelKey: 'value.filter.scoreFrom',
        valueKey: null,
        text: conditionText(filter.score.from),
        mono: true,
      },
      {
        labelKey: 'value.filter.scoreTo',
        valueKey: null,
        text: conditionText(filter.score.to),
        mono: true,
      },
    );
  } else if (kind === 'stream') {
    conditions.push(
      {
        labelKey: 'value.filter.timeRange',
        valueKey: streamModeKey(filter.stream.kind),
        text: '',
        mono: false,
      },
      {
        labelKey: 'value.filter.timeFrom',
        valueKey: null,
        text: formatRangeTime(filter.stream.fromTime),
        mono: true,
      },
      {
        labelKey: 'value.filter.timeTo',
        valueKey: null,
        text: formatRangeTime(filter.stream.toTime),
        mono: true,
      },
      {
        labelKey: 'value.filter.idFrom',
        valueKey: null,
        text: filter.stream.fromId,
        mono: true,
      },
      {
        labelKey: 'value.filter.idTo',
        valueKey: null,
        text: filter.stream.toId,
        mono: true,
      },
    );
  }
  return conditions;
}

/**
 * The filter a remembered search describes, rebuilt for the kind it ran on. A
 * window that does not belong to the kind is dropped rather than forced into
 * it, so a search is never restored with a condition it never had.
 */
export function valueFilterFromEntry(
  kind: ValueFilterKind,
  entry: ValueFilterSearchEntry,
): ValueFilter {
  const base = emptyValueFilter(kind);
  // Only the kinds that offer a scope radio can carry a scope back.
  const scope = kind === 'hash' || kind === 'stream' ? entry.scope : base.scope;
  const filter: ValueFilter = { ...base, text: entry.text, mode: entry.mode, scope };
  const range = entry.range;
  // A window only travels back to the panel that can hold it.
  if (kind === 'list' && range?.kind === 'index') {
    filter.indexFrom = range.from ?? 0;
    filter.indexTo = range.to ?? -1;
  } else if (kind === 'zset' && range?.kind === 'score') {
    filter.score = { kind: range.mode, from: range.from, to: range.to };
  } else if (kind === 'stream' && range?.kind === 'stream') {
    filter.stream = {
      kind: range.mode,
      fromTime: range.fromTime,
      toTime: range.toTime,
      fromId: range.fromId,
      toId: range.toId,
    };
  }
  return filter;
}

/** The i18n key of a scope's name. */
export function valueFilterScopeKey(scope: ValueFilterScope): string {
  switch (scope) {
    case 'field':
      return 'value.filter.scopeField';
    case 'value':
      return 'value.filter.scopeValue';
    default:
      return 'value.filter.scopeAny';
  }
}

/** The i18n key of a match mode's name. */
export function valueFilterModeKey(mode: ValueMatchMode): string {
  switch (mode) {
    case 'equals':
      return 'value.filter.modeEquals';
    case 'startsWith':
      return 'value.filter.modeStartsWith';
    case 'endsWith':
      return 'value.filter.modeEndsWith';
    case 'glob':
      return 'value.filter.modeGlob';
    default:
      return 'value.filter.modeContains';
  }
}
