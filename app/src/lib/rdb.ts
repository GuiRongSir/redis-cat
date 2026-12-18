import type {
  KeyType,
  RdbExpiry,
  RdbKey,
  RdbKeyQuery,
  RdbReport,
  RdbTreeQuery,
  RdbTypeCount,
} from './types';

/** Keys the browser asks for at a time. */
export const RDB_PAGE_SIZE = 200;

/**
 * Bytes of one string window. A string is paged by byte offset rather than by
 * element index, and the reader caps a window at 512 KiB; a smaller window
 * keeps a megabyte-long value readable without holding its whole text.
 */
export const RDB_STRING_WINDOW = 32 * 1024;

/** A part of a whole, as the bar behind a figure draws it. */
export function shareOf(part: number, total: number): number {
  if (!(total > 0) || !(part > 0)) {
    return 0;
  }
  return Math.min(1, part / total);
}

export interface RdbTypeRow extends RdbTypeCount {
  /** This type's share of the file's value bytes. */
  share: number;
}

/**
 * The least a type histogram has to say to be drawn: a name, what it weighs,
 * and its share of the whole. Both the dump's report and the live analysis
 * bring more than this, which is why the ring asks for no more.
 */
export interface TypeSlice {
  keyType: KeyType;
  bytes: number;
  share: number;
}

/**
 * The type histogram, heaviest first: a dump is opened to find out where its
 * bytes went, so the type holding the most of them leads.
 */
export function typeRows(report: RdbReport): RdbTypeRow[] {
  const total = report.types.reduce((sum, entry) => sum + entry.bytes, 0);
  return report.types
    .map((entry) => ({ ...entry, share: shareOf(entry.bytes, total) }))
    .sort((left, right) => right.bytes - left.bytes || right.keys - left.keys);
}

export type RdbExpiryBucket = keyof RdbExpiry;

/**
 * Buckets from the most urgent to the calmest; `none` is last because a key
 * that never expires is the one kind of expiry nobody has to act on.
 */
export const RDB_EXPIRY_ORDER: RdbExpiryBucket[] = [
  'past',
  'withinHour',
  'withinDay',
  'later',
  'none',
];

export interface RdbExpiryRow {
  bucket: RdbExpiryBucket;
  count: number;
  /** Of every key in the dump. */
  share: number;
}

export function expiryRows(report: RdbReport): RdbExpiryRow[] {
  return expiryRowsOf(report.expiry);
}

/** The same buckets for any histogram of them, online or read from a file. */
export function expiryRowsOf(expiry: RdbExpiry): RdbExpiryRow[] {
  const total = RDB_EXPIRY_ORDER.reduce((sum, bucket) => sum + expiry[bucket], 0);
  return RDB_EXPIRY_ORDER.map((bucket) => ({
    bucket,
    count: expiry[bucket],
    share: shareOf(expiry[bucket], total),
  })).filter((row) => row.count > 0);
}

/** First item of a zero-based page. */
export function pageOffset(page: number, size: number): number {
  return Math.max(0, Math.floor(page)) * Math.max(1, size);
}

/** How many pages a set of `total` items takes; always at least one. */
export function pageCountOf(total: number, size: number): number {
  if (!(total > 0)) {
    return 1;
  }
  return Math.max(1, Math.ceil(total / Math.max(1, size)));
}

export interface RdbQueryInput {
  db: number | null;
  search: string;
  keyType: KeyType | null;
  page: number;
}

/**
 * The query for one page of the browser. A blank search is no search at all —
 * sending `""` would ask the reader to match the empty string everywhere.
 */
export function keyQuery({ db, search, keyType, page }: RdbQueryInput): RdbKeyQuery {
  const trimmed = search.trim();
  return {
    db: db ?? null,
    search: trimmed === '' ? null : trimmed,
    keyType: keyType ?? null,
    caseInsensitive: true,
    offset: pageOffset(page, RDB_PAGE_SIZE),
    limit: RDB_PAGE_SIZE,
  };
}

/** Offset, because two databases may hold the same key name. */
export function rdbKeyId(key: RdbKey): string {
  return `${key.db}:${key.offset}`;
}

/** Where the browser's two panes divide, remembered across dumps and visits. */
export const RDB_LIST_STORAGE_KEY = 'rediscat.rdbListWidth';

/** Below this the key names are cut to their badges, so nothing is gained. */
export const RDB_LIST_MIN = 280;

/** The value pane keeps room for a row of a collection and its scrollbar. */
export const RDB_INSPECTOR_MIN = 300;

/** The divider width the reader last left the browser at, if any. */
export function readListWidth(): number | null {
  try {
    const stored = Number.parseInt(localStorage.getItem(RDB_LIST_STORAGE_KEY) ?? '', 10);
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

export function writeListWidth(width: number): void {
  try {
    localStorage.setItem(RDB_LIST_STORAGE_KEY, String(Math.round(width)));
  } catch {
    // Storage unavailable: the panes still move for this visit.
  }
}

/**
 * The width the key list lands on, kept inside what the browser can show: the
 * keys never squeeze the value out, and the value never squeezes the keys to a
 * strip. A window too narrow to hold both minimums leaves the list at its own.
 */
export function clampListWidth(width: number, total: number): number {
  const max = Math.max(RDB_LIST_MIN, total - RDB_INSPECTOR_MIN);
  return Math.min(max, Math.max(RDB_LIST_MIN, Math.round(width)));
}

/** Rows one tree level asks for at a time; the level says `hasMore` past it. */
export const RDB_TREE_LEVEL = 200;

/**
 * What a dump's names are folded on. A dump carries no connection profile, so
 * the tree takes the same separator a profile without one would.
 */
export const RDB_DELIMITER = ':';

export interface RdbTreeInput {
  db: number;
  /** Parent prefix, already ending in the delimiter; empty for a root level. */
  prefix: string;
  search: string;
  keyType: KeyType | null;
  offset: number;
}

/** The query for one window of one tree level, filtered like the list. */
export function treeQuery({ db, prefix, search, keyType, offset }: RdbTreeInput): RdbTreeQuery {
  const trimmed = search.trim();
  return {
    db,
    prefix,
    delimiter: RDB_DELIMITER,
    search: trimmed === '' ? null : trimmed,
    keyType: keyType ?? null,
    caseInsensitive: true,
    offset,
    limit: RDB_TREE_LEVEL,
  };
}

export interface RdbWindow {
  start: number;
  limit: number;
}

/**
 * What to ask for when one key's value is paged: element index for a
 * collection, byte offset for a string.
 */
export function windowOf(keyType: KeyType | null, page: number): RdbWindow {
  if (keyType === 'string') {
    return { start: pageOffset(page, RDB_STRING_WINDOW), limit: RDB_STRING_WINDOW };
  }
  return { start: pageOffset(page, RDB_PAGE_SIZE), limit: RDB_PAGE_SIZE };
}

export type RdbNoticeKind = 'truncated' | 'incomplete' | 'unsupported';

export interface RdbNotice {
  kind: RdbNoticeKind;
  /** How many entries the notice is about; 1 for the two file-wide ones. */
  count: number;
  /** The reader's own account, when it wrote one. */
  detail: string | null;
}

/**
 * What the panel must say about the file rather than quietly leaving out: a
 * capped index, a walk that stopped early, and anything the reader could not
 * decode. A report never reads as complete when it is not.
 */
export function rdbNotices(report: RdbReport): RdbNotice[] {
  const notices: RdbNotice[] = [];
  if (report.incomplete) {
    notices.push({ kind: 'incomplete', count: 1, detail: report.incomplete });
  }
  if (report.unsupported.length > 0) {
    notices.push({ kind: 'unsupported', count: report.unsupported.length, detail: null });
  }
  if (report.truncated) {
    notices.push({ kind: 'truncated', count: 1, detail: null });
  }
  return notices;
}

/** The last segment of a path, whichever separator the file came with. */
export function fileLabel(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
