/**
 * The decoders and viewers this build ships, and how a preference narrowing
 * them is read.
 *
 * The two locked entries — `none` for the decoder and `raw` for the viewer —
 * are the ways of not touching the payload, so a key can always be read as it
 * is stored. Everything else can be switched off in preferences, and a
 * switched-off choice is neither offered in the value panel's menus nor applied
 * to a key that remembered it: the panel falls back to the locked entry.
 *
 * Custom decoders are not part of this set. They are added and removed one by
 * one on the settings page, and every one that exists is offered.
 */

import { VIEWER_FORMATS, type ViewerFormat } from "./viewer";

/** Built-in decoder wire ids, in the order the menus list them. */
export const BUILTIN_DECODERS = [
  "none",
  "base64",
  "gzip",
  "deflate",
  "zstd",
  "lz4",
  "brotli",
  "msgpack",
  "pickle",
] as const;

export type BuiltinDecoder = (typeof BUILTIN_DECODERS)[number];

/** The decoder that leaves the bytes alone, and the viewer that shows text as
 *  it was read. Both stay on whatever the preference says. */
export const REQUIRED_DECODER: BuiltinDecoder = "none";
export const REQUIRED_VIEWER: ViewerFormat = "raw";

function isBuiltinDecoder(id: string): id is BuiltinDecoder {
  return (BUILTIN_DECODERS as readonly string[]).includes(id);
}

function isViewerFormat(format: string): format is ViewerFormat {
  return (VIEWER_FORMATS as readonly string[]).includes(format);
}

/**
 * A stored enabled set reduced to what this build still ships, in menu order.
 * An absent set is every entry; the locked entries are always in it, so a
 * stored empty list can only mean "all the others are off".
 */
export function normalizeDecoders(
  enabled: readonly string[] | null | undefined,
): string[] {
  if (!enabled) {
    return [...BUILTIN_DECODERS];
  }
  return BUILTIN_DECODERS.filter(
    (id) => id === REQUIRED_DECODER || enabled.includes(id),
  );
}

export function normalizeViewers(
  enabled: readonly string[] | null | undefined,
): ViewerFormat[] {
  if (!enabled) {
    return [...VIEWER_FORMATS];
  }
  return VIEWER_FORMATS.filter(
    (format) => format === REQUIRED_VIEWER || enabled.includes(format),
  );
}

/**
 * The order a stored list keeps: known entries first in the order they were
 * written, then whatever this build added since — so a list dragged into a
 * preference survives an upgrade without losing entries to it.
 */
export function normalizeDecoderOrder(
  order: readonly string[] | null | undefined,
): string[] {
  return normalizeOrder(order, BUILTIN_DECODERS, isBuiltinDecoder);
}

export function normalizeViewerOrder(
  order: readonly string[] | null | undefined,
): ViewerFormat[] {
  return normalizeOrder(order, VIEWER_FORMATS, isViewerFormat);
}

function normalizeOrder<T extends string>(
  order: readonly string[] | null | undefined,
  shipped: readonly T[],
  known: (id: string) => id is T,
): T[] {
  if (!order) {
    return [...shipped];
  }
  const seen = new Set<string>();
  const result: T[] = [];
  for (const id of order) {
    if (known(id) && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  for (const id of shipped) {
    if (!seen.has(id)) {
      result.push(id);
    }
  }
  return result;
}

/** The decoders whose payloads are recognised on sight. Everything is on by
 *  default; a decoder switched off here is still available by hand. */
export function normalizeAutoDecoders(
  auto: readonly string[] | null | undefined,
): string[] {
  if (!auto) {
    return [...BUILTIN_DECODERS];
  }
  return BUILTIN_DECODERS.filter((id) => auto.includes(id));
}

export function normalizeAutoViewers(
  auto: readonly string[] | null | undefined,
): ViewerFormat[] {
  if (!auto) {
    return [...VIEWER_FORMATS];
  }
  return VIEWER_FORMATS.filter((format) => auto.includes(format));
}

/**
 * Whether a decoder id may be applied. A custom id answers yes: those are
 * managed in their own list, and switching one off is deleting it.
 */
export function decoderEnabled(
  id: string,
  enabled: readonly string[],
): boolean {
  if (!isBuiltinDecoder(id)) {
    return true;
  }
  return id === REQUIRED_DECODER || enabled.includes(id);
}

export function viewerEnabled(
  format: ViewerFormat,
  enabled: readonly ViewerFormat[],
): boolean {
  return format === REQUIRED_VIEWER || enabled.includes(format);
}

/** The decoder to apply, with a switched-off one read as "leave the bytes". */
export function resolveDecoder(id: string, enabled: readonly string[]): string {
  return decoderEnabled(id, enabled) ? id : REQUIRED_DECODER;
}

/** The viewer to apply, with a switched-off one read as "as it was read". */
export function resolveViewer(
  format: ViewerFormat,
  enabled: readonly ViewerFormat[],
): ViewerFormat {
  return viewerEnabled(format, enabled) ? format : REQUIRED_VIEWER;
}

/**
 * The decoder an unremembered key opens on: the one its bytes announce, but
 * only while that decoder is both offered and switched to automatic. A guess
 * whose switch is off is no guess at all, so the bytes stay as stored until
 * the reader picks the decoder themselves.
 */
export function autoPickDecoder(
  sniffed: string | null | undefined,
  enabled: readonly string[],
  auto: readonly string[],
): string {
  if (!sniffed) {
    return REQUIRED_DECODER;
  }
  if (!isBuiltinDecoder(sniffed)) {
    return sniffed;
  }
  return decoderEnabled(sniffed, enabled) && auto.includes(sniffed)
    ? sniffed
    : REQUIRED_DECODER;
}

/** The viewer an unremembered key opens on, by the same rule as the decoder. */
export function autoPickViewer(
  sniffed: ViewerFormat | null | undefined,
  enabled: readonly ViewerFormat[],
  auto: readonly ViewerFormat[],
): ViewerFormat {
  if (!sniffed || sniffed === REQUIRED_VIEWER) {
    return REQUIRED_VIEWER;
  }
  return viewerEnabled(sniffed, enabled) && auto.includes(sniffed)
    ? sniffed
    : REQUIRED_VIEWER;
}

/**
 * A menu's entries: what is switched on, in the order the reader dragged them
 * into. Both `none` and `raw` are always present, so a key can always be shown
 * as stored.
 */
export function decoderMenu(
  order: readonly string[],
  enabled: readonly string[],
): string[] {
  return normalizeDecoderOrder(order).filter((id) =>
    decoderEnabled(id, enabled),
  );
}

export function viewerMenu(
  order: readonly string[],
  enabled: readonly ViewerFormat[],
): ViewerFormat[] {
  return normalizeViewerOrder(order).filter((format) =>
    viewerEnabled(format, enabled),
  );
}

/** One entry moved ahead of another; `null` sends it to the end of the list. */
export function moveEntry<T extends string>(
  list: readonly T[],
  id: T,
  before: T | null,
): T[] {
  const rest = list.filter((value) => value !== id);
  if (before === null) {
    return [...rest, id];
  }
  const at = rest.indexOf(before);
  return at < 0 ? [...rest, id] : [...rest.slice(0, at), id, ...rest.slice(at)];
}
