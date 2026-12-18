//! How many rows a live feed keeps, written down per connection.
//!
//! The size of a transcript is a decision about the connection rather than
//! about the session — a reader who raised the cap on a busy server keeps it
//! raised the next time the page is opened. The feed itself is deliberately
//! left out: a buffer describes a socket, and a socket that closed has none.

/**
 * One figure per connection, read back as an id → limit map.
 *
 * The bound belongs to whoever wrote the figure, so what comes back is only
 * filtered for shape: a stored value that is not a positive whole number is
 * dropped rather than trusted, and the store that reads the map clamps every
 * entry to its own ceiling.
 */
export function readFeedLimits(key: string): Record<string, number> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return {};
    }
    const limits: Record<string, number> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
        limits[id] = Math.floor(value);
      }
    }
    return limits;
  } catch {
    return {};
  }
}

function writeAll(key: string, limits: Record<string, number>): void {
  try {
    localStorage.setItem(key, JSON.stringify(limits));
  } catch {
    // Storage can be unavailable in locked-down webviews; the page still works
    // for the session it is open in.
  }
}

/**
 * A typed figure held to a store's bounds.
 *
 * The field is the reader's, the bounds are the store's: clamping here rather
 * than at the one place a figure is typed means every caller — and every figure
 * read back from storage — inherits the same rule.
 */
export function clampLimit(limit: number, max: number, fallback: number): number {
  return Number.isFinite(limit) ? Math.min(max, Math.max(1, Math.floor(limit))) : fallback;
}

/**
 * The figures written down last time, each held to this build's own ceiling.
 *
 * A stored number is a figure from another version's field, so it is read back
 * through today's bound rather than trusted: a cap this build no longer accepts
 * lands on the nearest one it does.
 */
export function readClampedLimits(key: string, max: number): Record<string, number> {
  const limits = readFeedLimits(key);
  for (const [id, limit] of Object.entries(limits)) {
    limits[id] = Math.min(max, Math.max(1, limit));
  }
  return limits;
}

/** Remembers one connection's figure. Storage that refuses loses it, not the page. */
export function saveFeedLimit(key: string, id: string, limit: number): void {
  const limits = readFeedLimits(key);
  limits[id] = limit;
  writeAll(key, limits);
}

/** Forgets one connection, e.g. when the profile itself is deleted. */
export function dropFeedLimit(key: string, id: string): void {
  const limits = readFeedLimits(key);
  if (!(id in limits)) {
    return;
  }
  delete limits[id];
  writeAll(key, limits);
}