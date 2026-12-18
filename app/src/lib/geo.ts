/** Redis encodes a position into the 52 bits `GEOADD` derives from a pair. */
export const LONGITUDE_RANGE: readonly [number, number] = [-180, 180];
/**
 * Redis rejects anything beyond these latitudes: the geohash it builds cannot
 * represent the poles, so the editor has to say so before the server does.
 */
export const LATITUDE_RANGE: readonly [number, number] = [-85.05112878, 85.05112878];

/**
 * Below this score a sorted set is almost certainly not a geo index. Redis
 * decodes any score under 2^52, so a leaderboard of 1, 2, 3 comes back with a
 * "position" parked at the south-west corner of the grid — the raw score is
 * shown next to it so nobody has to take that number on trust.
 */
export const SCORE_FLOOR = 1024;

export type CoordinateAxis = 'longitude' | 'latitude';

export interface CoordinateParse {
  /** The parsed number, or `null` when there is nothing usable to send. */
  value: number | null;
  /** Set when the text cannot be stored as this axis of a position. */
  problem: 'required' | 'invalid' | 'outOfRange' | null;
}

/**
 * Reads one half of a position out of an input field. Kept apart from the
 * editor so the limits Redis enforces are the limits the interface enforces,
 * and so a typo is caught before it becomes a failed write.
 */
export function parseCoordinate(text: string, axis: CoordinateAxis): CoordinateParse {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { value: null, problem: 'required' };
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    return { value: null, problem: 'invalid' };
  }
  const [min, max] = axis === 'longitude' ? LONGITUDE_RANGE : LATITUDE_RANGE;
  if (value < min || value > max) {
    return { value: null, problem: 'outOfRange' };
  }
  return { value, problem: null };
}

/** A position to six decimals — about ten centimetres, and the server's own precision. */
export function formatCoordinate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—';
  }
  return value.toFixed(6);
}

/**
 * Why one half of a position cannot be stored, in the same words for either
 * axis. Returns null when there is nothing to say about it.
 */
export function describeCoordinateProblem(
  problem: CoordinateParse['problem'],
  axis: CoordinateAxis,
  t: (key: string, options?: Record<string, unknown>) => string,
): string | null {
  if (problem === null) {
    return null;
  }
  const label = axis === 'longitude' ? t('geo.axisLongitude') : t('geo.axisLatitude');
  if (problem === 'required') {
    return t('geo.problemRequired', { axis: label });
  }
  if (problem === 'invalid') {
    return t('geo.problemInvalid', { axis: label });
  }
  const [min, max] = axis === 'longitude' ? LONGITUDE_RANGE : LATITUDE_RANGE;
  return t('geo.problemRange', { axis: label, min, max });
}

/**
 * Distances read the way a person expects: metres nearby, kilometres beyond, and
 * the tenth of a kilometre kept until the measure is longer than most journeys
 * (the whole earth is about twenty thousand kilometres across, so past ten
 * thousand of them the decimal is noise).
 */
export function formatDistance(metres: number | null | undefined): string {
  if (metres === null || metres === undefined || !Number.isFinite(metres)) {
    return '—';
  }
  if (metres < 1) {
    return `${(metres * 100).toFixed(0)} cm`;
  }
  if (metres < 1000) {
    return `${metres.toFixed(0)} m`;
  }
  if (metres < 10_000_000) {
    return `${(metres / 1000).toFixed(1)} km`;
  }
  return `${(metres / 1000).toFixed(0)} km`;
}

/**
 * Whether a score looks like a geohash rather than an ordinary ranking number.
 * This is a hint, not a verdict: the grid keeps the score visible so the
 * operator can overrule it.
 */
export function looksEncoded(score: number | null | undefined): boolean {
  return score !== null && score !== undefined && Number.isFinite(score) && score >= SCORE_FLOOR;
}

/**
 * The score as the server holds it. A geohash is a whole number, so it is
 * printed in full rather than rounded into scientific notation, while a rank
 * with a fraction keeps four decimals the way the sorted-set grid shows it.
 */
export function formatScore(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) {
    return '—';
  }
  return Number.isInteger(score) ? String(score) : score.toFixed(4);
}
