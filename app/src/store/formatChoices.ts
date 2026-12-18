import { create } from "zustand";

import {
  moveEntry,
  normalizeAutoDecoders,
  normalizeAutoViewers,
  normalizeDecoderOrder,
  normalizeDecoders,
  normalizeViewerOrder,
  normalizeViewers,
  REQUIRED_DECODER,
  REQUIRED_VIEWER,
} from "../lib/formatChoices";
import type { ViewerFormat } from "../lib/viewer";

/**
 * Which built-in decoders and viewers the value panel offers, in what order,
 * and which of them are guessed automatically. All three are preferences:
 * they persist in `localStorage`, open with everything switched on in the
 * order this build ships, and narrow the menus of every value panel — the ones
 * already open read the store, so a change made here takes effect on them at
 * once.
 *
 * The locked entries are written here rather than trusted to the page: the
 * settings switch for them is disabled, but a stored set from another build
 * cannot leave a key unreadable either way.
 */

const DECODERS_KEY = "rediscat.enabledDecoders";
const VIEWERS_KEY = "rediscat.enabledViewers";
const DECODER_ORDER_KEY = "rediscat.decoderOrder";
const VIEWER_ORDER_KEY = "rediscat.viewerOrder";
const AUTO_DECODERS_KEY = "rediscat.autoDecoders";
const AUTO_VIEWERS_KEY = "rediscat.autoViewers";

function readList(key: string): string[] | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === "string")
      : null;
  } catch {
    return null;
  }
}

function writeList(key: string, value: readonly string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be blocked or full; the choice still holds for this visit.
  }
}

interface FormatChoiceState {
  /** Built-in decoders left switched on. */
  decoders: string[];
  /** Decoders whose payloads are recognised without the reader picking them. */
  autoDecoders: string[];
  /** The order the decoder menu lists them in; holds switched-off ones too. */
  decoderOrder: string[];
  /** Viewers left switched on. */
  viewers: ViewerFormat[];
  autoViewers: ViewerFormat[];
  viewerOrder: ViewerFormat[];
  setDecoder: (id: string, enabled: boolean) => void;
  setDecoderAuto: (id: string, auto: boolean) => void;
  moveDecoder: (id: string, before: string | null) => void;
  setViewer: (format: ViewerFormat, enabled: boolean) => void;
  setViewerAuto: (format: ViewerFormat, auto: boolean) => void;
  moveViewer: (format: ViewerFormat, before: ViewerFormat | null) => void;
  /** Everything back on and in build order, as a first run would have it. */
  reset: () => void;
}

export const useFormatChoiceStore = create<FormatChoiceState>((set, get) => ({
  decoders: normalizeDecoders(readList(DECODERS_KEY)),
  autoDecoders: normalizeAutoDecoders(readList(AUTO_DECODERS_KEY)),
  decoderOrder: normalizeDecoderOrder(readList(DECODER_ORDER_KEY)),
  viewers: normalizeViewers(readList(VIEWERS_KEY)),
  autoViewers: normalizeAutoViewers(readList(AUTO_VIEWERS_KEY)),
  viewerOrder: normalizeViewerOrder(readList(VIEWER_ORDER_KEY)),

  setDecoder: (id, enabled) => {
    if (id === REQUIRED_DECODER) {
      return;
    }
    const current = get().decoders;
    const next = normalizeDecoders(
      enabled ? [...current, id] : current.filter((value) => value !== id),
    );
    writeList(DECODERS_KEY, next);
    set({ decoders: next });
  },

  setDecoderAuto: (id, auto) => {
    if (id === REQUIRED_DECODER) {
      return;
    }
    const current = get().autoDecoders;
    const next = normalizeAutoDecoders(
      auto ? [...current, id] : current.filter((value) => value !== id),
    );
    writeList(AUTO_DECODERS_KEY, next);
    set({ autoDecoders: next });
  },

  moveDecoder: (id, before) => {
    const next = normalizeDecoderOrder(
      moveEntry(get().decoderOrder, id, before),
    );
    writeList(DECODER_ORDER_KEY, next);
    set({ decoderOrder: next });
  },

  setViewer: (format, enabled) => {
    if (format === REQUIRED_VIEWER) {
      return;
    }
    const current = get().viewers;
    const next = normalizeViewers(
      enabled
        ? [...current, format]
        : current.filter((value) => value !== format),
    );
    writeList(VIEWERS_KEY, next);
    set({ viewers: next });
  },

  setViewerAuto: (format, auto) => {
    if (format === REQUIRED_VIEWER) {
      return;
    }
    const current = get().autoViewers;
    const next = normalizeAutoViewers(
      auto ? [...current, format] : current.filter((value) => value !== format),
    );
    writeList(AUTO_VIEWERS_KEY, next);
    set({ autoViewers: next });
  },

  moveViewer: (format, before) => {
    const next = normalizeViewerOrder(
      moveEntry(get().viewerOrder, format, before),
    );
    writeList(VIEWER_ORDER_KEY, next);
    set({ viewerOrder: next });
  },

  reset: () => {
    const decoders = normalizeDecoders(null);
    const autoDecoders = normalizeAutoDecoders(null);
    const decoderOrder = normalizeDecoderOrder(null);
    const viewers = normalizeViewers(null);
    const autoViewers = normalizeAutoViewers(null);
    const viewerOrder = normalizeViewerOrder(null);
    writeList(DECODERS_KEY, decoders);
    writeList(AUTO_DECODERS_KEY, autoDecoders);
    writeList(DECODER_ORDER_KEY, decoderOrder);
    writeList(VIEWERS_KEY, viewers);
    writeList(AUTO_VIEWERS_KEY, autoViewers);
    writeList(VIEWER_ORDER_KEY, viewerOrder);
    set({
      decoders,
      autoDecoders,
      decoderOrder,
      viewers,
      autoViewers,
      viewerOrder,
    });
  },
}));
