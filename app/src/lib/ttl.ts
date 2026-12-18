/**
 * Shared TTL helpers, so every surface that sets an expiry speaks the same
 * language: a count in a chosen unit (seconds … days), with -1 as Redis's own
 * "no expiry" sentinel. The floor is -1 everywhere — no TTL field may accept
 * anything below it — and a value at or below 0 always means "keep the key
 * forever" (a PERSIST), never a negative timeout.
 */

/** Redis's "the key never expires" TTL. The lowest value any TTL field accepts. */
export const TTL_NO_EXPIRY = -1;

/** Units a TTL can be entered in, smallest first. `ms` scales a count to PEXPIRE. */
export const TTL_UNITS = [
  { key: 'sec', ms: 1000 },
  { key: 'min', ms: 60_000 },
  { key: 'hour', ms: 3_600_000 },
  { key: 'day', ms: 86_400_000 },
] as const;

/** One-tap expiries offered beside the field. `unit` indexes into {@link TTL_UNITS}. */
export const TTL_PRESETS = [
  { key: 'permanent', draft: '-1', unit: 0 },
  { key: 'sec10', draft: '10', unit: 0 },
  { key: 'min1', draft: '1', unit: 1 },
  { key: 'hour1', draft: '1', unit: 2 },
  { key: 'day1', draft: '1', unit: 3 },
] as const;

/**
 * Keeps a raw keystroke inside the legal range: anything below -1 snaps to -1,
 * everything else (including the transient '-' of a negative entry) is passed
 * back untouched for the input to hold.
 */
export function clampTtlDraft(raw: string): string {
  const num = Number.parseFloat(raw);
  return raw !== '' && Number.isFinite(num) && num < TTL_NO_EXPIRY ? String(TTL_NO_EXPIRY) : raw;
}

export interface TtlDraft {
  /** False when the field is empty or does not hold a whole number at or above -1. */
  valid: boolean;
  /** Milliseconds for `PEXPIRE`, or null for `PERSIST` — a key that never expires. */
  ms: number | null;
}

/**
 * Reads a TTL field (a count plus its unit) into a command argument. A count of
 * -1 or 0 clears the expiry; a positive count is scaled by the unit. The result
 * is what every set-TTL call funnels through, so the -1 rule holds everywhere.
 */
export function resolveTtl(draft: string, unitMs: number): TtlDraft {
  const trimmed = draft.trim();
  if (trimmed === '') {
    return { valid: false, ms: null };
  }
  const count = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(count) || count < TTL_NO_EXPIRY) {
    return { valid: false, ms: null };
  }
  return { valid: true, ms: count > 0 ? count * unitMs : null };
}
