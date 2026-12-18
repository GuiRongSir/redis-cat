//! The publish/subscribe feed seen as data rather than as a panel: how a row
//! is timed, what a filter keeps, and how a transcript leaves the app.
//!
//! The buffer holds messages oldest-first, which is the order they were
//! received in. The grid shows them newest-first, the way every other log in
//! the app reads, so the reversal belongs here — between the buffer and the
//! rows on screen — and not in the store.

import { formatExportTime } from './export';
import type { PubSubMessage, PubSubSubscription } from './types';

/** One buffered message: what arrived, plus when it reached this client. */
export type FeedRow = PubSubMessage & { key: number; at: number };

/**
 * `14:22:03.417` — hours, minutes, seconds and milliseconds, all fixed width.
 * A live feed needs the milliseconds: two messages on one channel routinely
 * land inside the same second, and a column that sorts as text only holds its
 * order if every entry is the same length.
 */
export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(
    date.getSeconds(),
    2,
  )}.${pad(date.getMilliseconds(), 3)}`;
}

/** The same instant a sheet or a document carries: the day and the clock. */
export function formatExportClock(timestamp: number): string {
  return `${formatExportTime(timestamp)}.${pad(new Date(timestamp).getMilliseconds(), 3)}`;
}

/**
 * Case-insensitive match on either the channel or the payload. An empty query
 * hands the caller back the array it passed in, so filtering a live feed does
 * not rebuild a hundred row objects a second and move the reader's scroll
 * position while they were reading one of them.
 */
export function filterFeed(rows: FeedRow[], query: string): FeedRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return rows;
  }
  return rows.filter((row) => keepsMessage(row, needle));
}

/** Whether the query keeps at least one row — a control that needs only the
 *  yes/no answer, without building the list it would say yes to. */
export function anyMessageMatches(rows: FeedRow[], query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return rows.length > 0;
  }
  return rows.some((row) => keepsMessage(row, needle));
}

function keepsMessage(row: FeedRow, needle: string): boolean {
  return row.channel.toLowerCase().includes(needle) || row.payload.toLowerCase().includes(needle);
}

/** Everything after the first line of a multi-line payload is the row's job to hide. */
export function firstLine(payload: string): string {
  const breakAt = payload.indexOf('\n');
  const line = breakAt < 0 ? payload : payload.slice(0, breakAt);
  return line.replace(/\r$/, '');
}

/** A payload the row could not show whole says so, and only says so when it is true. */
export function isMultiLine(payload: string): boolean {
  return payload.includes('\n');
}

/**
 * Rows one page of the subscription list shows. Ten rows plus the one offering
 * the next page fit inside the menu's own height, so paging never has to scroll
 * inside a scroll.
 */
export const SUBSCRIPTIONS_PAGE_SIZE = 10;

/** Subscriptions whose name carries the query, case aside. A blank query holds. */
export function filterSubscriptions(
  list: PubSubSubscription[],
  query: string,
): PubSubSubscription[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return list;
  }
  return list.filter((item) => item.name.toLowerCase().includes(needle));
}

/** The first `page` pages of an already-filtered list, pages counted from one. */
export function takePage<T>(items: T[], page: number, size = SUBSCRIPTIONS_PAGE_SIZE): T[] {
  return items.slice(0, Math.max(1, page) * size);
}

/// Localised column names and labels, resolved by the caller.
export interface MessageExportLabels {
  header: string[];
  source: (fromPattern: boolean) => string;
}

/**
 * Sheet rows in the order the grid shows them: when it arrived, on which
 * channel, whether a pattern matched it, and the payload itself.
 */
export function messageSheetRows(
  rows: FeedRow[],
  labels: MessageExportLabels,
): (string | number)[][] {
  return rows.map((row) => [
    formatExportClock(row.at),
    row.channel,
    labels.source(row.fromPattern),
    row.payload,
  ]);
}

/**
 * The same messages as data rather than as a picture of the grid: the raw
 * `fromPattern` flag instead of a translated word, and both the epoch stamp and
 * an ISO one, so a file read in another country means what it says.
 */
export function messageJson(rows: FeedRow[]): string {
  const records = rows.map((row) => ({
    channel: row.channel,
    payload: row.payload,
    fromPattern: row.fromPattern,
    receivedAt: row.at,
    receivedAtIso: new Date(row.at).toISOString(),
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}
