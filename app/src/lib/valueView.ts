/**
 * Per-key memory for the value panel's decoder and viewer selections.
 *
 * Each key remembers which decoder was applied and which viewer format was
 * chosen. The storage format evolved from a plain string (`'text'|'json'|'bitmap'`)
 * to an object `{ decoder?, viewer? }`; reading must handle both shapes. The old
 * string modes are folded into the viewer formats they now stand for, so users
 * who previously picked a view don't lose that choice on upgrade.
 */

import { VIEWER_FORMATS, type ViewerFormat } from './viewer';

export interface ValueViewState {
  decoder?: string;
  viewer?: ViewerFormat;
}

export const VALUE_VIEW_STORAGE_KEY = 'rediscat.valueView';

/** Older keys fall off first, so a long session cannot grow this forever. */
const LIMIT = 200;

type Stored = Record<string, string | ValueViewState>;

function readAll(): Stored {
  try {
    const raw = localStorage.getItem(VALUE_VIEW_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed != null && typeof parsed === 'object' ? (parsed as Stored) : {};
  } catch {
    return {};
  }
}

/** The retired string modes, mapped onto the viewers that replaced them. */
const LEGACY_MODES: Record<string, ViewerFormat> = { text: 'raw', bitmap: 'bitset' };

function asViewer(value: string | undefined): ViewerFormat | undefined {
  if (!value) return undefined;
  if (LEGACY_MODES[value]) return LEGACY_MODES[value];
  return (VIEWER_FORMATS as string[]).includes(value) ? (value as ViewerFormat) : undefined;
}

/**
 * Normalize a stored entry — which may be a legacy plain string or a new object —
 * into the `{ decoder?, viewer? }` shape. Default values (`none`, `raw`) read as
 * "no choice": an older build may have written them, and holding them would
 * keep the panel from guessing a presentation for a key nobody chose for.
 */
function normalize(entry: string | ValueViewState | undefined): ValueViewState {
  if (!entry) return {};
  if (typeof entry === 'string') {
    const viewer = asViewer(entry);
    return viewer && viewer !== 'raw' ? { viewer } : {};
  }
  // Object shape: validate viewer if present, pass decoder through.
  const out: ValueViewState = {};
  if (entry.decoder && entry.decoder !== 'none') out.decoder = entry.decoder;
  const viewer = asViewer(entry.viewer);
  if (viewer && viewer !== 'raw') out.viewer = viewer;
  return out;
}

/** The full state (decoder + viewer) last used for this key. */
export function readValueView(key: string): ValueViewState {
  return normalize(readAll()[key]);
}

/** Remember the viewer mode for one key, preserving its decoder selection. */
export function writeValueView(key: string, state: Partial<ValueViewState>): void {
  try {
    const all = readAll();
    const current = normalize(all[key]);
    const next: ValueViewState = {
      ...current,
      ...(state.decoder !== undefined ? { decoder: state.decoder } : {}),
      ...(state.viewer !== undefined ? { viewer: state.viewer } : {}),
    };
    // Drop empty objects entirely to keep storage lean; default state needs no entry.
    const hasContent = (next.decoder && next.decoder !== 'none') || (next.viewer && next.viewer !== 'raw');
    if (hasContent) {
      all[key] = next;
    } else {
      delete all[key];
    }
    const keys = Object.keys(all);
    for (const stale of keys.slice(0, Math.max(0, keys.length - LIMIT))) {
      delete all[stale];
    }
    localStorage.setItem(VALUE_VIEW_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // Storage unavailable: the panel still switches for this visit.
  }
}
