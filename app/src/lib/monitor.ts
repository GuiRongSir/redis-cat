//! The `MONITOR` stream seen as data rather than as a panel: how a line is
//! timed, what a filter keeps, and how a transcript leaves the app.
//!
//! Lines sit oldest-first in the buffer, which is the order the server reported
//! them, and the grid reads them the same way: each command line belongs under
//! the one before it, so the newest is the one at the bottom.

import { formatExportTime } from './export';
import type { MonitorBatch, MonitorLine } from './types';

/** One buffered command: the line, a stable id, and the gap it opened with. */
export type MonitorRow = MonitorLine & { key: number; gapUs: number | null };

/// What the buffer holds out of the box, so a filter can still reach back over
/// a burst. The figure is the page's default rather than its ceiling: a reader
/// watching a fire hose may keep more of it, up to the bound below.
export const BUFFER_LIMIT = 10_000;

/**
 * The most lines a connection will hold.
 *
 * The figure names what the store tolerates rather than what the field offers:
 * a long tail is the reader's business, but past this point the buffer stops
 * being a transcript of the recent past and becomes a memory leak with a
 * scrollbar.
 */
export const MONITOR_LIMIT_MAX = 100_000;

/** How many command names the filter offers before it stops listing them. */
export const COMMAND_MENU_LIMIT = 40;

/**
 * `2026-10-21 14:22:03.045` from the server's microsecond stamp: the wall clock
 * to the millisecond, spelled the same way the sheet writes it, so a row read off
 * the screen matches the row read off the file. The date is on the line because
 * a feed can run past midnight, and a bare clock would then read as a loop.
 * Microseconds are not shown: two commands inside one millisecond are already
 * worth spotting, and the interval column carries the finer resolution.
 */
export function formatClock(atUs: number): string {
  const at = Math.floor(atUs / 1000);
  return `${formatExportTime(at)}.${pad(new Date(at).getMilliseconds(), 3)}`;
}

/**
 * The gap between this line and the one before it. `MONITOR` reports no
 * duration, so the stream's own spacing is what an operator can read instead —
 * and the first line of a feed has nothing to be spaced from.
 *
 * A stamp that went backwards (the server's clock was stepped) yields no gap
 * rather than a negative one: a duration below zero would be shown as a
 * duration, and it is not a fact about anything.
 */
export function gapBetween(previousAtUs: number | null, atUs: number): number | null {
  if (previousAtUs === null || atUs < previousAtUs) {
    return null;
  }
  return atUs - previousAtUs;
}

/**
 * `84µs`, `2.31ms`, `1.84s`. Three fixed bands so a column of gaps can be
 * scanned for the ones that stand out; a gap that scales its own unit is the
 * one thing a log column must not do.
 */
export function formatGap(gapUs: number | null): string {
  if (gapUs === null) {
    return '—';
  }
  if (gapUs < 1_000) {
    return `${gapUs}µs`;
  }
  if (gapUs < 1_000_000) {
    return `${(gapUs / 1_000).toFixed(2)}ms`;
  }
  return `${(gapUs / 1_000_000).toFixed(2)}s`;
}

/**
 * A batch joined onto the tail of the buffer. The gap of the first line is
 * measured against the last line already held, not against nothing, so a burst
 * split across two pushes does not gain a false gap at its seam.
 */
export function withGaps(
  batch: MonitorBatch,
  previousAtUs: number | null,
  startKey: number,
): MonitorRow[] {
  const rows: MonitorRow[] = [];
  let previous = previousAtUs;
  batch.lines.forEach((line, index) => {
    rows.push({ ...line, key: startKey + index, gapUs: gapBetween(previous, line.atUs) });
    previous = line.atUs;
  });
  return rows;
}

/**
 * One row against both narrowings, so filtering, counting and the yes/no a
 * disabled control asks cannot drift apart. An empty needle keeps every row.
 */
function keeps(row: MonitorRow, needle: string, wanted: Set<string> | null): boolean {
  if (wanted && !wanted.has(row.command)) {
    return false;
  }
  if (!needle) {
    return true;
  }
  return (
    row.client.toLowerCase().includes(needle) || row.argsPreview.toLowerCase().includes(needle)
  );
}

/** The command ticks as a set, or null when every command is kept. */
function wantedSet(commands: string[]): Set<string> | null {
  return commands.length > 0 ? new Set(commands) : null;
}

/**
 * One tick in the command list.
 *
 * The list holds the commands that are ticked, so `chosen = []` is the
 * unfiltered state where every command is kept and no row carries a tick. A
 * click adds the command to the filter, or removes it again; unticking the
 * last ticked command folds back into keeping every command, including ones
 * the server has not said yet.
 */
export function toggleCommand(chosen: string[], command: string): string[] {
  if (chosen.includes(command)) {
    return chosen.filter((entry) => entry !== command);
  }
  return [...chosen, command];
}

/**
 * Case-insensitive match on the client address or the argument preview, the two
 * places a key name or an origin can be typed. An empty query hands back the
 * array it was given, so filtering a live feed does not rebuild ten thousand
 * row objects a second under a reader who is still typing.
 */
export function filterRows(rows: MonitorRow[], query: string): MonitorRow[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return rows;
  }
  return rows.filter((row) => keeps(row, needle, null));
}

/** Command names held to a set, in the order they were first seen. */
export function selectCommands(rows: MonitorRow[], commands: string[]): MonitorRow[] {
  const wanted = wantedSet(commands);
  if (!wanted) {
    return rows;
  }
  return rows.filter((row) => keeps(row, '', wanted));
}

/** Everything the grid asks of the buffer at once: keep, then narrow. */
export function visibleRows(
  rows: MonitorRow[],
  query: string,
  commands: string[],
): MonitorRow[] {
  return selectCommands(filterRows(rows, query), commands);
}

/** What one buffer revision keeps under one pair of narrowings. */
export interface MeasuredRows {
  query: string;
  commands: string[];
  /** The rows the grid draws: the buffer itself while nothing is narrowed. */
  visible: MonitorRow[];
  count: number;
}

/**
 * The last measurement of each buffer, keyed by the buffer itself.
 *
 * A live feed puts a new buffer in front of the page several times a second,
 * and three parts of it ask the same two questions of it: which rows the
 * narrowings keep, and how many there are. Measuring once per revision is what
 * keeps a hundred thousand buffered lines from being walked three times for
 * every push. The key is the array, so a buffer nobody holds any more takes its
 * measurement with it.
 */
const measured = new WeakMap<MonitorRow[], MeasuredRows>();

function sameTicks(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

/** The rows the grid draws and the figure beside it, measured once per buffer. */
export function measureRows(
  rows: MonitorRow[],
  query: string,
  commands: string[],
): MeasuredRows {
  const cached = measured.get(rows);
  if (cached && cached.query === query && sameTicks(cached.commands, commands)) {
    return cached;
  }
  const visible = visibleRows(rows, query, commands);
  const entry: MeasuredRows = { query, commands, visible, count: visible.length };
  measured.set(rows, entry);
  return entry;
}

/**
 * How many rows survive both narrowings — read from the same measurement the
 * grid draws, so the tally and the list can never disagree.
 */
export function countRows(rows: MonitorRow[], query: string, commands: string[]): number {
  return measureRows(rows, query, commands).count;
}

/** Whether any row survives both narrowings — the yes/no a control asks for. */
export function anyRowMatches(rows: MonitorRow[], query: string, commands: string[]): boolean {
  return measureRows(rows, query, commands).count > 0;
}

/**
 * The commands worth offering, most frequent first and cut to the menu's size.
 * Counting over the whole buffer is deliberate: a command that scrolled out of
 * view is still a command the reader may want to filter to. The scan is done
 * when the menu is opened rather than once per arriving batch, which is what
 * keeps a hundred thousand buffered lines from costing anything at rest.
 */
export function distinctCommands(rows: MonitorRow[]): string[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.command, (counts.get(row.command) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, COMMAND_MENU_LIMIT)
    .map(([command]) => command);
}

/**
 * The command as it would be typed: the name plus whatever the preview kept of
 * the arguments. A copied line is therefore no fuller than the stream was, and
 * a truncated payload stays truncated instead of pretending to be whole.
 */
export function lineText(row: MonitorRow): string {
  return row.argsPreview ? `${row.command} ${row.argsPreview}` : row.command;
}

/**
 * Sheet rows in the order the grid shows them: the server's stamp, the gap that
 * followed it, the database, the client, the command and its arguments. The gap
 * is rendered through the same three bands the column uses, because a sheet
 * opened beside the window has to read like the window.
 */
export function monitorSheetRows(rows: MonitorRow[]): (string | number)[][] {
  return rows.map((row) => {
    // The clock the sheet carries is the clock the grid shows, down to the
    // millisecond: an exported row has to be recognisable as the row it came from.
    return [
      formatClock(row.atUs),
      formatGap(row.gapUs),
      row.db,
      row.client,
      row.command,
      row.argsPreview,
    ];
  });
}

/**
 * Newline-delimited JSON, one record per command: what the server actually
 * reported, in the resolution it reported it at, with the preview left as a
 * preview and the argument count kept beside it so a cut payload says so.
 */
export function monitorNdjson(rows: MonitorRow[]): string {
  if (rows.length === 0) {
    return '';
  }
  return `${rows
    .map((row) =>
      JSON.stringify({
        atUs: row.atUs,
        atIso: new Date(Math.floor(row.atUs / 1000)).toISOString(),
        gapUs: row.gapUs,
        db: row.db,
        client: row.client,
        command: row.command,
        argsPreview: row.argsPreview,
        argCount: row.argCount,
      }),
    )
    .join('\n')}\n`;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0');
}
