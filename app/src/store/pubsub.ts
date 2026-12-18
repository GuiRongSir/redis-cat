import { create } from 'zustand';

import {
  clampLimit,
  dropFeedLimit,
  readClampedLimits,
  saveFeedLimit,
} from '../lib/feedLimits';
import { api, toIpcError } from '../lib/ipc';
import { isNotifyChannel } from '../lib/keyspaceNotify';
import type {
  IpcError,
  PubSubDroppedEvent,
  PubSubMessage,
  PubSubMessagesEvent,
  PubSubOverview,
  PubSubSubscription,
} from '../lib/types';

/**
 * Rows kept per connection out of the box. A hot channel is a fire hose, so
 * the feed only ever holds its newest tail — but the size of that tail is the
 * reader's to decide, up to the bound below.
 */
export const MESSAGE_LIMIT = 10_000;

/**
 * The most rows a connection will hold.
 *
 * The figure names what the store tolerates rather than what the field offers:
 * a long tail is the reader's business, but past this point the buffer stops
 * being a transcript of the recent past and becomes a memory leak with a
 * scrollbar.
 */
export const MESSAGE_LIMIT_MAX = 100_000;

/** Where each connection's figure is written down, beside every other scope. */
const LIMIT_STORE = 'rediscat.pubsub.limits';

export interface PubSubMessageRow extends PubSubMessage {
  key: number;
  /** When it reached this client, in epoch milliseconds. */
  at: number;
}

/// A selector that hands back a fresh `[]` every render keeps re-rendering the
/// panel that reads it, so absent connections share one frozen empty list.
export const EMPTY_SUBSCRIPTIONS: PubSubSubscription[] = [];
export const EMPTY_ROWS: PubSubMessageRow[] = [];

export interface PubSubOverviewState {
  data: PubSubOverview | null;
  loading: boolean;
  error: IpcError | null;
}

export function sameSubscription(
  left: PubSubSubscription,
  right: PubSubSubscription,
): boolean {
  return left.name === right.name && left.pattern === right.pattern;
}

/** `SUBSCRIBE news` and `PSUBSCRIBE news` are different holds, not duplicates. */
export function withoutSubscription(
  list: PubSubSubscription[],
  target: PubSubSubscription,
): PubSubSubscription[] {
  return list.filter((item) => !sameSubscription(item, target));
}

/** Newest-last append that keeps the feed bounded to its tail. */
export function appendRows(
  rows: PubSubMessageRow[],
  row: PubSubMessageRow,
  limit: number = MESSAGE_LIMIT,
): PubSubMessageRow[] {
  const next = [...rows, row];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

interface PubSubState {
  /** What the reader asked to hear — the rail's own list, on the wire or not. */
  wanted: Record<string, PubSubSubscription[]>;
  /** Whether the connection is actually hearing. Absent means stopped. */
  listening: Record<string, boolean>;
  /** Buffered feed per connection, newest last. */
  messages: Record<string, PubSubMessageRow[]>;
  /** How many rows the buffer keeps for a connection. */
  limits: Record<string, number>;
  overviews: Record<string, PubSubOverviewState>;
  /** Remember one channel; put it on the wire too when the switch is on. */
  hold: (connectionId: string, subscription: PubSubSubscription) => Promise<void>;
  /** Forget one channel — and take it off the wire when the switch is on. */
  release: (connectionId: string, subscription: PubSubSubscription) => Promise<void>;
  /**
   * The master switch: every remembered channel goes on the wire, or all of
   * them come off it. Remembering survives either way, so switching off is not
   * a way to lose a list.
   */
  setListening: (connectionId: string, listening: boolean) => Promise<void>;
  /** Re-reads what the server holds — but only ever the first time per connection. */
  sync: (connectionId: string) => Promise<void>;
  /** Returns how many clients the server counted as receivers. */
  publish: (connectionId: string, channel: string, message: string) => Promise<number>;
  loadOverview: (connectionId: string, pattern?: string) => Promise<void>;
  /** Applies one `pubsub://messages` push; a stopped connection drops the rows. */
  receive: (event: PubSubMessagesEvent) => void;
  /** Change how many rows this connection keeps, trimming what is over. */
  setLimit: (connectionId: string, limit: number) => void;
  /** Applies one `pubsub://dropped` event: the socket died, so nothing is heard. */
  goSilent: (event: PubSubDroppedEvent) => void;
  /** Drop rows the reader picked out of the local buffer; the server is not asked. */
  removeRows: (connectionId: string, keys: string[]) => void;
  clearFeed: (connectionId: string) => void;
  forgetConn: (connectionId: string) => void;
}

let nextRowKey = 0;

const EMPTY_OVERVIEW: PubSubOverviewState = { data: null, loading: false, error: null };

export const usePubSubStore = create<PubSubState>((set, get) => ({
  wanted: {},
  listening: {},
  messages: {},
  limits: readClampedLimits(LIMIT_STORE, MESSAGE_LIMIT_MAX),
  overviews: {},

  hold: async (connectionId, subscription) => {
    const list = get().wanted[connectionId] ?? EMPTY_SUBSCRIPTIONS;
    if (list.some((item) => sameSubscription(item, subscription))) {
      return;
    }
    set((state) => ({
      wanted: { ...state.wanted, [connectionId]: [...list, subscription] },
    }));
    if (!get().listening[connectionId]) {
      return;
    }
    try {
      await api.pubsubSubscribe(connectionId, subscription);
    } catch (error) {
      // A channel the server would not take is no more remembered than it is
      // heard, or the rail would be promising something it cannot deliver.
      set((state) => ({
        wanted: {
          ...state.wanted,
          [connectionId]: withoutSubscription(
            state.wanted[connectionId] ?? EMPTY_SUBSCRIPTIONS,
            subscription,
          ),
        },
      }));
      throw error;
    }
  },

  release: async (connectionId, subscription) => {
    // Optimistically local: the chip goes on click because the call almost never
    // fails, and comes straight back if it did and the server still hears it.
    const before = get().wanted[connectionId] ?? EMPTY_SUBSCRIPTIONS;
    set((state) => ({
      wanted: { ...state.wanted, [connectionId]: withoutSubscription(before, subscription) },
    }));
    if (!get().listening[connectionId]) {
      return;
    }
    try {
      await api.pubsubUnsubscribe(connectionId, subscription);
    } catch (error) {
      set((state) => ({ wanted: { ...state.wanted, [connectionId]: before } }));
      throw error;
    }
  },

  setListening: async (connectionId, listening) => {
    const list = get().wanted[connectionId] ?? EMPTY_SUBSCRIPTIONS;
    // The switch moves first: a row that arrives while these calls are still out
    // belongs to whichever state the reader asked for, not the one still on wire.
    set((state) => ({ listening: { ...state.listening, [connectionId]: listening } }));
    for (const subscription of list) {
      try {
        if (listening) {
          await api.pubsubSubscribe(connectionId, subscription);
        } else {
          await api.pubsubUnsubscribe(connectionId, subscription);
        }
      } catch (error) {
        // Half a list is not a subscription. Fall back to stopped — the one
        // state nothing is trusted to be on — and let the reader try again.
        set((state) => ({ listening: { ...state.listening, [connectionId]: false } }));
        throw error;
      }
    }
  },

  sync: async (connectionId) => {
    // The server's list is only where this client's rail comes from the first
    // time it is asked; after that the rail is its own, remembered even while
    // nothing is subscribed.
    if (connectionId in get().wanted) {
      return;
    }
    const list = dedupe(
      // Keyspace notifications ride the same socket but belong to their own
      // page: a hold this one never asked for is a hold it must not silence.
      (await api.pubsubSubscriptions(connectionId)).filter(
        (item) => !isNotifyChannel(item.name),
      ),
    );
    set((state) => ({
      wanted: { ...state.wanted, [connectionId]: list },
      listening: { ...state.listening, [connectionId]: list.length > 0 },
    }));
  },

  publish: (connectionId, channel, message) => api.pubsubPublish(connectionId, channel, message),

  loadOverview: async (connectionId, pattern) => {
    set((state) => ({
      overviews: {
        ...state.overviews,
        [connectionId]: { ...(state.overviews[connectionId] ?? EMPTY_OVERVIEW), loading: true },
      },
    }));
    try {
      const data = await api.pubsubOverview(connectionId, pattern);
      set((state) => ({
        overviews: { ...state.overviews, [connectionId]: { data, loading: false, error: null } },
      }));
    } catch (error) {
      set((state) => ({
        overviews: {
          ...state.overviews,
          [connectionId]: {
            data: state.overviews[connectionId]?.data ?? null,
            loading: false,
            error: toIpcError(error),
          },
        },
      }));
    }
  },

  receive: (event) => {
    const { id, messages } = event;
    const state = get();
    if (!state.listening[id]) {
      return;
    }
    // A push already carries the socket's own order, so it is appended as it
    // stands; the frame batching below still decides when the grid redraws.
    const limit = limitOf(state, id);
    const at = Date.now();
    for (const message of messages) {
      queueRow(id, { ...message, key: nextRowKey++, at }, limit);
    }
  },

  setLimit: (connectionId, limit) => {
    const next = clampLimit(limit, MESSAGE_LIMIT_MAX, MESSAGE_LIMIT);
    // What is over the new figure goes now, so the transcript on screen is
    // never longer than the figure it reports.
    set((state) => {
      const rows = state.messages[connectionId];
      if (!rows) {
        return { limits: { ...state.limits, [connectionId]: next } };
      }
      return {
        limits: { ...state.limits, [connectionId]: next },
        messages: {
          ...state.messages,
          [connectionId]: rows.length > next ? rows.slice(rows.length - next) : rows,
        },
      };
    });
    saveFeedLimit(LIMIT_STORE, connectionId, next);
  },

  goSilent: (event) => {
    // The socket died, so the switch is off — but the rail stays: what the
    // reader asked to hear survives a dead connection, and switching back on
    // puts the whole list on a fresh socket.
    set((state) => ({ listening: { ...state.listening, [event.id]: false } }));
  },

  // The grid names rows by their buffer key, which only this client ever saw;
  // an id that no longer matches — a row the cap already dropped — costs nothing.
  removeRows: (connectionId, keys) =>
    set((state) => {
      const rows = state.messages[connectionId] ?? EMPTY_ROWS;
      if (rows.length === 0) {
        return {};
      }
      const dropped = new Set(keys);
      return {
        messages: {
          ...state.messages,
          [connectionId]: rows.filter((row) => !dropped.has(String(row.key))),
        },
      };
    }),

  clearFeed: (connectionId) => {
    // What is still queued arrived before the click and belongs to the feed the
    // reader just emptied, not to the one they asked for.
    dropQueued(connectionId);
    set((state) => ({ messages: { ...state.messages, [connectionId]: [] } }));
  },

  forgetConn: (connectionId) => {
    dropQueued(connectionId);
    set((state) => {
      const { [connectionId]: _wanted, ...wanted } = state.wanted;
      const { [connectionId]: _listening, ...listening } = state.listening;
      const { [connectionId]: _messages, ...messages } = state.messages;
      const { [connectionId]: _limit, ...limits } = state.limits;
      const { [connectionId]: _overview, ...overviews } = state.overviews;
      return { wanted, listening, messages, limits, overviews };
    });
    // The profile is gone, so what was remembered for it is gone too — a figure
    // left behind would attach itself to whatever reused the id.
    dropFeedLimit(LIMIT_STORE, connectionId);
  },
}));

/** Keeps the registry's order while refusing a name it reported twice. */
function dedupe(list: PubSubSubscription[]): PubSubSubscription[] {
  const seen: PubSubSubscription[] = [];
  for (const item of list) {
    if (!seen.some((held) => sameSubscription(held, item))) {
      seen.push(item);
    }
  }
  return seen;
}

/** The figure a connection keeps, falling back to the page's default. */
function limitOf(state: PubSubState, id: string): number {
  return state.limits[id] ?? MESSAGE_LIMIT;
}

/* ---------------------------------------------------------- frame batching */

/**
 * Rows waiting for the frame that will show them.
 *
 * A hot channel pushes messages faster than the interface can paint, and each
 * push used to rewrite the buffer and repaint every row of the grid. Gathering
 * them here makes a burst one commit, so the grid redraws at the display's rate
 * no matter how fast the server writes.
 */
const queued: Record<string, PubSubMessageRow[]> = {};
let flushFrame = 0;

function dropQueued(connectionId: string): void {
  delete queued[connectionId];
}

function scheduleFlush(): void {
  // Without a frame clock (the test runner) there is nothing to wait for, and a
  // synchronous flush keeps the store's contract: a push is a row once receive
  // returns.
  if (typeof requestAnimationFrame !== 'function') {
    flushQueued();
    return;
  }
  if (flushFrame) {
    return;
  }
  flushFrame = requestAnimationFrame(() => {
    flushFrame = 0;
    flushQueued();
  });
}

function queueRow(connectionId: string, row: PubSubMessageRow, limit: number): void {
  const rows = queued[connectionId] ?? [];
  rows.push(row);
  // A window that never paints — the app in the background — must not let the
  // queue outgrow the buffer it is about to be merged into.
  queued[connectionId] = rows.length > limit ? rows.slice(rows.length - limit) : rows;
  scheduleFlush();
}

function flushQueued(): void {
  const ids = Object.keys(queued);
  if (ids.length === 0) {
    return;
  }
  const batches = ids.map((id) => [id, queued[id]] as const);
  for (const id of ids) {
    delete queued[id];
  }
  usePubSubStore.setState((state) => {
    const messages = { ...state.messages };
    for (const [id, added] of batches) {
      if (added.length === 0) {
        continue;
      }
      const limit = limitOf(state, id);
      const merged = [...(messages[id] ?? EMPTY_ROWS), ...added];
      messages[id] = merged.length > limit ? merged.slice(merged.length - limit) : merged;
    }
    return { messages };
  });
}
