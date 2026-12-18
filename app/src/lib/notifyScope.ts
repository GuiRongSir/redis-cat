//! Subscription settings that outlive the socket they were made on.
//!
//! What a reader narrows — the sides, the databases, the events, how much of
//! the transcript is kept — is a decision about the connection rather than
//! about the session, so it is written down and read back the next time the
//! page is opened. The feed, the holds and the switch are deliberately left
//! out: those describe a socket, and a socket that closed has none of them.

import {
  EVENT_LIMIT_MAX,
  NOTIFY_EVENT_NAMES,
  NOTIFY_SOURCES,
  type NotifySource,
} from './keyspaceNotify';

/** One connection's scope, as much of it as still makes sense on reading. */
export interface SavedNotifyScope {
  /** Databases heard; null is every one of them, `[]` is none. */
  dbs?: number[] | null;
  /** Sides heard, in the order the setting spells them. Never empty. */
  sources?: NotifySource[];
  /** Events asked for; null is every one of them, `[]` is none. */
  picked?: string[] | null;
  /** Rows the transcript keeps. */
  limit?: number;
}

const STORE_KEY = 'rediscat.notify.scope';

/** Where the store remembers that the old default tail was folded into the new one. */
const MIGRATED_KEY = 'rediscat.notify.scope.migrated';

/**
 * The tail this page kept before it was lengthened.
 *
 * An older build wrote its default down beside every other decision — saving a
 * database choice stored the tail along with it — so a figure of this size is
 * the old default rather than a choice, and the page should open on the new one.
 */
const LEGACY_LIMIT = 500;

/**
 * A stored scope, with everything that no longer type-checks dropped.
 *
 * The catalog and the bound are the app's own and can change between versions,
 * so a stored list is filtered through what this build knows today: an event
 * that left the catalog is forgotten, a limit past the bound lands on it. An
 * emptied list is kept as written — "none of them" is a decision, not a gap —
 * but a list that filtered down to nothing was never that decision, so the
 * field is left out and the page falls back to its default instead.
 */
function readScope(value: unknown): SavedNotifyScope {
  if (typeof value !== 'object' || value === null) {
    return {};
  }
  const candidate = value as Record<string, unknown>;
  const scope: SavedNotifyScope = {};

  if (candidate.dbs === null) {
    scope.dbs = null;
  } else if (Array.isArray(candidate.dbs)) {
    const saved = candidate.dbs as unknown[];
    const dbs = [
      ...new Set(saved.filter((db): db is number => Number.isInteger(db) && (db as number) >= 0)),
    ].sort((left, right) => left - right);
    if (dbs.length > 0 || saved.length === 0) {
      scope.dbs = dbs;
    }
  }

  if (Array.isArray(candidate.sources)) {
    const saved = candidate.sources as unknown[];
    const sources = NOTIFY_SOURCES.filter((source) => saved.includes(source));
    // A page that hears neither side has nothing to show, so an empty stored
    // list is no list at all: the default side stands in for it.
    if (sources.length > 0) {
      scope.sources = sources;
    }
  }

  if (candidate.picked === null) {
    scope.picked = null;
  } else if (Array.isArray(candidate.picked)) {
    const saved = candidate.picked as unknown[];
    const picked = NOTIFY_EVENT_NAMES.filter((name) => saved.includes(name));
    if (picked.length > 0 || saved.length === 0) {
      // Every name ticked is the same state as nothing narrowed at all, the
      // shape `setPicked` folds it into.
      scope.picked = picked.length === NOTIFY_EVENT_NAMES.length ? null : picked;
    }
  }

  if (typeof candidate.limit === 'number' && Number.isFinite(candidate.limit)) {
    scope.limit = Math.min(EVENT_LIMIT_MAX, Math.max(1, Math.floor(candidate.limit)));
  }

  return scope;
}

/** Every stored scope, keyed by connection. A bad store reads as none. */
export function readNotifyScopes(): Record<string, SavedNotifyScope> {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      return {};
    }
    const scopes: Record<string, SavedNotifyScope> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      scopes[id] = readScope(value);
    }
    return dropLegacyDefault(scopes);
  } catch {
    return {};
  }
}

function writeAll(scopes: Record<string, SavedNotifyScope>): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(scopes));
  } catch {
    // Storage can be unavailable in locked-down webviews; the page still works
    // for the session it is open in.
  }
}

/**
 * The old default, folded into the new one once.
 *
 * The rewrite happens on the first run after the change and is then marked, so
 * the figure the page falls back to moves with the build while a reader who
 * types that same figure afterwards keeps it.
 */
function dropLegacyDefault(
  scopes: Record<string, SavedNotifyScope>,
): Record<string, SavedNotifyScope> {
  try {
    if (localStorage.getItem(MIGRATED_KEY)) {
      return scopes;
    }
    let changed = false;
    for (const scope of Object.values(scopes)) {
      if (scope.limit === LEGACY_LIMIT) {
        delete scope.limit;
        changed = true;
      }
    }
    if (changed) {
      writeAll(scopes);
    }
    localStorage.setItem(MIGRATED_KEY, '1');
  } catch {
    // A store that refuses the rewrite keeps its figures, and the page shows
    // them as they were written.
  }
  return scopes;
}

/** Remembers one connection's scope. Storage that refuses loses it, not the page. */
export function saveNotifyScope(id: string, scope: SavedNotifyScope): void {
  const scopes = readNotifyScopes();
  scopes[id] = scope;
  writeAll(scopes);
}

/** Forgets one connection, e.g. when the profile itself is deleted. */
export function dropNotifyScope(id: string): void {
  const scopes = readNotifyScopes();
  if (!(id in scopes)) {
    return;
  }
  delete scopes[id];
  writeAll(scopes);
}
