import type { MetricSample } from './types';

/**
 * The stretch of history a tile shows, and the step its time axis is labelled
 * in. The interface asks for a reading a second, so a tile holds about thirty
 * of them — long enough to see a spike, short enough that "now" is where the
 * line ends.
 */
export const CHART_WINDOW_MS = 30_000;
export const CHART_STEP_MS = 5_000;

/** What a tile plots. `ops`, `memory` and `clients` are gauges, the rest are slopes. */
export type MetricKind = 'ops' | 'memory' | 'clients' | 'hitRate' | 'netIn' | 'netOut';

export interface Domain {
  min: number;
  max: number;
}

export type Point = [number, number];

/**
 * `INFO` counters run since the server started and can be reset under us — by a
 * restart, or by `CONFIG RESETSTAT`. A negative step is therefore not a
 * measurement of anything, and the honest reading of the stretch after a reset is
 * the counter's own value, which is what it was accumulating from zero.
 */
function counterDelta(previous: number, current: number): number {
  return current >= previous ? current - previous : current;
}

/** Bytes per second over each interval, from the two readings that bracket it. */
function byteRates(
  samples: MetricSample[],
  counter: (sample: MetricSample) => number,
): (number | null)[] {
  const rates: (number | null)[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    if (index === 0) {
      // One reading is a level, not a rate: there is no stretch to divide.
      rates.push(null);
      continue;
    }
    const previous = samples[index - 1];
    const current = samples[index];
    const seconds = (current.atMs - previous.atMs) / 1000;
    if (seconds <= 0) {
      // Two readings of the same instant measure the same rate, and the bytes in
      // between are still counted by the next interval, which starts from here.
      rates.push(rates[index - 1]);
      continue;
    }
    rates.push(counterDelta(counter(previous), counter(current)) / seconds);
  }
  return rates;
}

/**
 * Hit rate over each interval rather than over the server's whole life, so a
 * regression that started a minute ago is not averaged away by a week of good
 * numbers.
 *
 * An interval with no keyspace traffic has no rate to report and repeats the last
 * one — and before any traffic at all there is nothing to plot, which is the only
 * case that produces a leading gap.
 */
function hitRates(samples: MetricSample[]): (number | null)[] {
  const rates: (number | null)[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    const current = samples[index];
    const previous = index === 0 ? null : samples[index - 1];
    const hits = previous
      ? counterDelta(previous.keyspaceHits, current.keyspaceHits)
      : current.keyspaceHits;
    const misses = previous
      ? counterDelta(previous.keyspaceMisses, current.keyspaceMisses)
      : current.keyspaceMisses;
    const answered = hits + misses;
    if (answered > 0) {
      rates.push((hits / answered) * 100);
      continue;
    }
    rates.push(index === 0 ? null : rates[index - 1]);
  }
  return rates;
}

export function buildSeries(samples: MetricSample[], kind: MetricKind): (number | null)[] {
  switch (kind) {
    case 'ops':
      return samples.map((sample) => sample.opsPerSec);
    case 'memory':
      return samples.map((sample) => sample.usedMemoryBytes);
    case 'clients':
      return samples.map((sample) => sample.connectedClients);
    case 'hitRate':
      return hitRates(samples);
    case 'netIn':
      return byteRates(samples, (sample) => sample.netInputBytes);
    case 'netOut':
      return byteRates(samples, (sample) => sample.netOutputBytes);
  }
}

/**
 * The vertical range a series is drawn in.
 *
 * These are all quantities measured from zero, so the axis starts at zero even
 * when the data does not: a memory chart with a floating baseline turns a flat
 * afternoon into a cliff. A ceiling is passed for a ratio, which has to be read
 * against a whole 100% rather than against the worst moment so far.
 */
export function domainFor(values: (number | null)[], ceiling: number | null = null): Domain {
  const measured = values.filter((value): value is number => value !== null);
  if (measured.length === 0) {
    return { min: 0, max: 1 };
  }
  const max = Math.max(...measured, 0);
  // A series flat at zero still needs a range to be drawn inside, so it is given
  // 0..1 and lies along the baseline, which is what zero traffic looks like.
  const top = max > 0 ? max : 1;
  return { min: 0, max: ceiling === null ? top : Math.max(ceiling, top) };
}

/** Inside the box, so the line never reads as the frame it is drawn on. */
export const PLOT_MARGIN = 3;

/**
 * The index of the oldest reading the window still holds.
 *
 * The window ends at the newest reading rather than at the wall clock, so a poll
 * that arrived late leaves the gap it actually left: pushing every point into a
 * fixed slot would draw a straight line over a stretch nothing was measured in.
 * A reading exactly on the boundary is kept.
 */
export function windowStart(samples: MetricSample[], windowMs: number = CHART_WINDOW_MS): number {
  const newest = samples.length - 1;
  if (newest < 0) {
    return 0;
  }
  const end = samples[newest].atMs;
  let start = newest;
  while (start > 0 && end - samples[start - 1].atMs <= windowMs) {
    start -= 1;
  }
  return start;
}

/**
 * The y of one reading inside the box.
 *
 * The plot keeps `PLOT_MARGIN` from the frame top and bottom, so the highest
 * reading stops short of the axis rather than sitting on it.
 */
export function plotY(value: number, domain: Domain, height: number): number {
  const usable = height - PLOT_MARGIN * 2;
  const span = domain.max - domain.min || 1;
  return round(PLOT_MARGIN + (1 - (value - domain.min) / span) * usable);
}

/**
 * The index of the reading closest to `atMs`, or `-1` when none is within
 * `toleranceMs`.
 *
 * A tick near the left edge of the window can name an instant before the first
 * reading arrived; answering `-1` is what keeps a marker off the axis there.
 */
export function indexAt(samples: MetricSample[], atMs: number, toleranceMs: number): number {
  let best = -1;
  let closest = Number.POSITIVE_INFINITY;
  for (let index = 0; index < samples.length; index += 1) {
    const gap = Math.abs(samples[index].atMs - atMs);
    if (gap < closest) {
      best = index;
      closest = gap;
    }
  }
  return closest <= toleranceMs ? best : -1;
}

/**
 * Maps a series into box coordinates by the timestamps the readings carry.
 *
 * The newest reading is "now" and sits at the right edge, and the width is the
 * window itself: thirty seconds ago is the left edge whatever the poll cadence
 * turned out to be. Values outside the window are dropped rather than clamped
 * onto its edge, and a gap left by a missing reading stays a gap.
 */
export function scaleByTime(
  samples: MetricSample[],
  values: (number | null)[],
  domain: Domain,
  width: number,
  height: number,
  windowMs: number = CHART_WINDOW_MS,
): Point[] {
  if (samples.length === 0) {
    return [];
  }
  const now = samples[samples.length - 1].atMs;
  const points: Point[] = [];
  for (let index = 0; index < samples.length; index += 1) {
    const value = values[index];
    if (value === null || value === undefined) {
      continue;
    }
    const age = now - samples[index].atMs;
    if (age > windowMs) {
      continue;
    }
    const x = width * (1 - age / windowMs);
    points.push([round(x), plotY(value, domain, height)]);
  }
  return points;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The series closed down to the baseline, for the fill under a line.
 *
 * A single reading is a point and has no area, so nothing is returned for it.
 */
export function areaFor(points: Point[], height: number): Point[] {
  if (points.length < 2) {
    return [];
  }
  const baseline = round(height - PLOT_MARGIN);
  const first = points[0];
  const last = points[points.length - 1];
  return [[first[0], baseline], ...points, [last[0], baseline]];
}

/**
 * `12345.6` → `12,345.60` — grouped without borrowing the runtime's locale, and
 * always two decimals.
 *
 * The tiles read their axis and their headline through this, so the two agree to
 * the digit; a figure left whole would also print the same label twice on two
 * gridlines of a slow tile, and a rate divided by a second rarely lands on whole
 * numbers anyway.
 */
function group(value: number): string {
  const [whole, fraction] = round(value).toFixed(2).split('.');
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ',')}.${fraction}`;
}

/**
 * Bytes at the tiles' precision. The unit is chosen by size, the decimals are
 * not: a rate under a kilobyte is still a rate, and `13.888888888888889 B/s` is
 * a float's noise dressed up as a measurement.
 */
function weigh(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(2)} ${units[unit]}`;
}

/** The number a tile prints next to its chart, and on every label of its axis. */
export function formatReading(kind: MetricKind, value: number): string {
  switch (kind) {
    case 'ops':
    case 'clients':
      return group(value);
    case 'memory':
      return weigh(value);
    case 'hitRate':
      return `${round(value).toFixed(2)}%`;
    case 'netIn':
    case 'netOut':
      return `${weigh(value)}/s`;
  }
}

/**
 * `09:20:15` — the wall clock of one reading, in the machine's own zone.
 *
 * The seconds are always written: the axis is marked every five seconds, so a
 * label without them would show the same minute six times over.
 */
export function clockLabel(atMs: number): string {
  const at = new Date(atMs);
  return [at.getHours(), at.getMinutes(), at.getSeconds()]
    .map((part) => part.toString().padStart(2, '0'))
    .join(':');
}

/** The newest reading a series has, or `null` while nothing has been measured. */
export function latestValue(values: (number | null)[]): number | null {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== null) {
      return value;
    }
  }
  return null;
}
