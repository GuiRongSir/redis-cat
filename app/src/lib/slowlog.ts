//! The server's slow log seen as data rather than as a panel: what one entry
//! reads as, which ones a filter keeps, and how the list leaves the app.
//!
//! The log is the server's own, so nothing here holds a copy of it: every call
//! starts from whatever `SLOWLOG GET` answered last.

import type { SlowlogEntry } from './types';

/** The command as the server kept it: the pieces of its array, rejoined. */
export function slowlogCommand(entry: SlowlogEntry): string {
  return entry.args.join(' ');
}

/**
 * `2026/12/01 12:03:05` — the server's stamp at full width. A grid that shows
 * only month, day and clock cannot tell two entries of the same month apart, so
 * the year and the seconds stay in the cell and the columns are sized for them.
 * Fixed-width and 24-hour, so a column of them scans cleanly.
 */
export function formatSlowlogTime(timeUnix: number): string {
  const date = new Date(timeUnix * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** The caller as `ip:port`, or an em dash when the server did not say. */
export function slowlogClient(entry: SlowlogEntry): string {
  return entry.clientAddr ?? '—';
}

/**
 * `84µs`, `2.31ms`, `1.84s` — the same three bands the command monitor's gaps
 * use, because a column of durations gets scanned for its outliers rather than
 * read, and a figure that scales its own unit cannot be scanned.
 */
export function formatDuration(durationUs: number): string {
  if (durationUs < 1_000) {
    return `${durationUs}µs`;
  }
  if (durationUs < 1_000_000) {
    return `${(durationUs / 1_000).toFixed(2)}ms`;
  }
  return `${(durationUs / 1_000_000).toFixed(2)}s`;
}

/**
 * Case-insensitive match on the command text. An empty query hands the caller
 * back the array it passed in, so a keystroke does not rebuild every row and
 * throw away the sort or the opened row the grid was holding.
 */
export function filterSlowlog(entries: SlowlogEntry[], query: string): SlowlogEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return entries;
  }
  return entries.filter((entry) => slowlogCommand(entry).toLowerCase().includes(needle));
}

/** Fields the grid offers as sort headers, shared with the whole-list sort. */
export const SLOWLOG_SORTS: Record<string, (entry: SlowlogEntry) => string | number> = {
  time: (entry) => entry.timeUnix,
  duration: (entry) => entry.durationUs,
  client: (entry) => entry.clientAddr ?? '',
  command: (entry) => slowlogCommand(entry),
};

/** Which header is sorted, if any, and in which direction. */
export interface SlowlogSort {
  id: string | null;
  desc: boolean;
}

/**
 * Order the whole log before a page is cut from it. Sorting only the rows on
 * screen would make a header's caret reorder one page and leave the others as
 * they arrived, which reads as a page that forgot what it promised.
 */
export function sortSlowlog(entries: SlowlogEntry[], sort: SlowlogSort): SlowlogEntry[] {
  const value = sort.id ? SLOWLOG_SORTS[sort.id] : undefined;
  if (!value) {
    return entries;
  }
  const direction = sort.desc ? -1 : 1;
  return [...entries].sort((left, right) => {
    const a = value(left);
    const b = value(right);
    const compare =
      typeof a === 'number' && typeof b === 'number'
        ? a - b
        : String(a).localeCompare(String(b));
    return direction * compare;
  });
}

/**
 * Sheet rows in the order the grid shows them: when it ran, how long it took,
 * who ran it, and the command itself. Both stamps are written as the grid reads
 * them, since the point of the workbook is to look like the screen it came from.
 */
export function slowlogSheetRows(entries: SlowlogEntry[]): (string | number)[][] {
  return entries.map((entry) => [
    formatSlowlogTime(entry.timeUnix),
    formatDuration(entry.durationUs),
    slowlogClient(entry),
    slowlogCommand(entry),
  ]);
}

/**
 * The same entries as data rather than as a picture of the grid: the raw
 * microseconds instead of a scaled string, the arguments still an array so a
 * reader can tell `GET "a b"` from `GET a b`, and both the epoch stamp the
 * server gave and an ISO one, so a file read in another country means what it
 * says.
 */
export function slowlogJson(entries: SlowlogEntry[]): string {
  const records = entries.map((entry) => ({
    id: entry.id,
    command: slowlogCommand(entry),
    args: entry.args,
    durationUs: entry.durationUs,
    timeUnix: entry.timeUnix,
    timeIso: new Date(entry.timeUnix * 1000).toISOString(),
    clientAddr: entry.clientAddr,
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}
