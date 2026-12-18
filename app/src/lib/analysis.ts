import { RDB_EXPIRY_ORDER, expiryRowsOf, shareOf, type RdbExpiryRow } from './rdb';
import type {
  AnalysisDb,
  AnalysisKeyView,
  AnalysisTotals,
  AnalysisTypeBucket,
  AnalysisWindow,
  RdbExpiry,
} from './types';

/** Keys one window asks the server to read: enough to amortise the round
 *  trips, few enough that one window never holds the server long. */
export const ANALYSIS_BATCH = 1_000;

/**
 * How much value memory a sweep may measure before it stops and asks whether to
 * go on. The count of keys is no measure of the cost: a thousand large values
 * weigh more than a million small ones, on the server and on the wire alike.
 */
export const ANALYSIS_MEMORY_CAP = 100 * 1024 * 1024;

/**
 * How long the later gates wait for an answer before the sweep goes on by
 * itself. The first question is the one worth blocking on — it is where the
 * person learns the sweep costs something; a sweep already allowed past it is
 * not left holding a window open for minutes because nobody is looking.
 */
export const ANALYSIS_GATE_COUNTDOWN = 10;

/** How many of the heaviest keys the page keeps across the sweep. */
export const ANALYSIS_TOP = 20;

export const EMPTY_EXPIRY: RdbExpiry = {
  none: 0,
  withinHour: 0,
  withinDay: 0,
  later: 0,
  past: 0,
};

/** A sweep that has read nothing yet. */
export function emptyTotals(): AnalysisTotals {
  return {
    scanned: 0,
    skipped: 0,
    measured: true,
    bytes: 0,
    types: [],
    expiry: { ...EMPTY_EXPIRY },
    largest: [],
    databases: [],
    elapsedMs: 0,
  };
}

/** Sum two histograms by type, heaviest first. */
function mergeTypes(
  left: AnalysisTypeBucket[],
  right: AnalysisTypeBucket[],
): AnalysisTypeBucket[] {
  const merged = left.map((entry) => ({ ...entry }));
  for (const entry of right) {
    const found = merged.find((candidate) => candidate.keyType === entry.keyType);
    if (found) {
      found.keys += entry.keys;
      found.bytes += entry.bytes;
    } else {
      merged.push({ ...entry });
    }
  }
  return merged.sort((a, b) => b.bytes - a.bytes || b.keys - a.keys);
}

function mergeExpiry(left: RdbExpiry, right: RdbExpiry): RdbExpiry {
  const merged = { ...left };
  for (const bucket of RDB_EXPIRY_ORDER) {
    merged[bucket] += right[bucket];
  }
  return merged;
}

/**
 * Keep the heaviest keys of the sweep so far. A window only carries its own
 * heaviest keys, so the running list is what makes the column a leaderboard
 * over the whole keyspace rather than over the last thousand keys.
 */
function mergeLargest(left: AnalysisKeyView[], right: AnalysisKeyView[]): AnalysisKeyView[] {
  const seen = new Set<string>();
  return [...left, ...right]
    .filter((key) => {
      const id = `${key.db}:${key.key}`;
      if (seen.has(id)) {
        return false;
      }
      seen.add(id);
      return true;
    })
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, ANALYSIS_TOP);
}

function mergeDb(left: AnalysisDb[], window: AnalysisWindow): AnalysisDb[] {
  // A database a window found empty is not a row: the sweep reports what it
  // read, and fifteen empty databases say nothing about where the keys are.
  if (window.scanned === 0) {
    return left;
  }
  const merged = left.map((entry) => ({ ...entry }));
  const found = merged.find((entry) => entry.db === window.db);
  const expires = Math.max(0, window.scanned - window.expiry.none);
  if (found) {
    found.keys += window.scanned;
    found.expires += expires;
    found.bytes += window.bytes;
  } else {
    merged.push({
      db: window.db,
      keys: window.scanned,
      expires,
      bytes: window.bytes,
    });
  }
  return merged.sort((a, b) => a.db - b.db);
}

/**
 * Fold one window into the report. Pure and additive, so a sweep can be driven
 * a window at a time by whoever owns the loop — and stopped between windows
 * without losing what it has already read.
 */
export function mergeWindow(totals: AnalysisTotals, window: AnalysisWindow): AnalysisTotals {
  return {
    scanned: totals.scanned + window.scanned,
    skipped: totals.skipped + window.skipped,
    measured: totals.measured && window.measured,
    bytes: totals.bytes + window.bytes,
    types: mergeTypes(totals.types, window.types),
    expiry: mergeExpiry(totals.expiry, window.expiry),
    largest: mergeLargest(totals.largest, window.largest),
    databases: mergeDb(totals.databases, window),
    elapsedMs: totals.elapsedMs,
  };
}

export interface AnalysisTypeRow extends AnalysisTypeBucket {
  /** Share of the figure the table is headed by: bytes when the server gave
   *  them, key count when it would not. */
  share: number;
}

/**
 * The type histogram. Its shares are of value bytes — where the memory went —
 * which is the question a size report exists to answer; a server that refused
 * to measure falls back to sharing the key count rather than showing a ring of
 * zeros.
 */
export function analysisTypeRows(totals: AnalysisTotals): AnalysisTypeRow[] {
  const total = totals.bytes > 0 ? totals.bytes : totals.scanned;
  return totals.types.map((entry) => ({
    ...entry,
    share: shareOf(totals.bytes > 0 ? entry.bytes : entry.keys, total),
  }));
}

/** The expiry histogram, urgent buckets first. */
export function analysisExpiryRows(totals: AnalysisTotals): RdbExpiryRow[] {
  return expiryRowsOf(totals.expiry);
}

/** A sweep's clock: a stopwatch is read in the unit that suits its length. */
export function elapsedText(milliseconds: number): string {
  const ms = Math.max(0, Math.round(milliseconds));
  if (ms < 1_000) {
    return `${ms} ms`;
  }
  const seconds = Math.round(ms / 1_000);
  if (seconds < 60) {
    return `${seconds} s`;
  }
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
