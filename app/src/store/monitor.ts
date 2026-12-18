import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { create } from 'zustand';

import { api, toIpcError } from '../lib/ipc';
import {
  clampLimit,
  dropFeedLimit,
  readClampedLimits,
  saveFeedLimit,
} from '../lib/feedLimits';
import {
  BUFFER_LIMIT,
  MONITOR_LIMIT_MAX,
  withGaps,
  type MonitorRow,
} from '../lib/monitor';
import type { IpcError, MonitorBatch, MonitorDroppedEvent } from '../lib/types';

/** Where each connection's figure is written down, beside every other scope. */
const LIMIT_STORE = 'rediscat.monitor.limits';

/// A feed with nothing in it, shared so a selector for an unknown connection
/// hands back the same array every time instead of re-rendering its reader.
export const EMPTY_ROWS: MonitorRow[] = [];

export interface MonitorFeed {
  rows: MonitorRow[];
  /** Lines the backend reader let go, counted since its socket opened. */
  backendDropped: number;
  /** Lines the bounded buffer and the waiting queue let go on this side. */
  trimmed: number;
  /** Both of the above: the figure the rail shows beside the kept lines. */
  dropped: number;
  running: boolean;
  paused: boolean;
  /** Why the socket stopped reporting, if it stopped on its own. */
  reason: string | null;
  error: IpcError | null;
}

const EMPTY_FEED: MonitorFeed = {
  rows: EMPTY_ROWS,
  backendDropped: 0,
  trimmed: 0,
  dropped: 0,
  running: false,
  paused: false,
  reason: null,
  error: null,
};

/** Newest-last append that keeps the buffer bounded to its tail. */
export function appendRows(
  rows: MonitorRow[],
  added: MonitorRow[],
  limit: number = BUFFER_LIMIT,
): MonitorRow[] {
  if (added.length === 0) {
    return rows;
  }
  // One push can overrun the figure on its own, so the kept tail is measured
  // from the newest line rather than from the head it used to sit behind.
  const tail = added.length > limit ? added.slice(added.length - limit) : added;
  const keep = limit - tail.length;
  if (rows.length <= keep) {
    return [...rows, ...tail];
  }
  return [...rows.slice(rows.length - keep), ...tail];
}

interface MonitorState {
  feeds: Record<string, MonitorFeed>;
  /** How many lines the buffer keeps for a connection. */
  limits: Record<string, number>;
  /** Whether the backend has been asked what this connection is doing. */
  probed: Record<string, boolean>;
  /** Open the socket. Starting again takes the stream over from whoever held it. */
  start: (connectionId: string) => Promise<void>;
  /** Stop showing lines while the socket keeps reading them. */
  pause: (connectionId: string) => Promise<void>;
  resume: (connectionId: string) => Promise<void>;
  /** Close the socket. The transcript stays on screen to be read. */
  stop: (connectionId: string) => Promise<void>;
  /** Asks the backend once per connection whether a monitor is already running. */
  sync: (connectionId: string) => Promise<void>;
  /** Applies one pushed batch; the gap of its first line joins onto the tail. */
  receive: (connectionId: string, batch: MonitorBatch) => void;
  /** Change how many lines this connection keeps, trimming what is over. */
  setLimit: (connectionId: string, limit: number) => void;
  /** Applies one `monitor://dropped` event: the feed is frozen where it stands. */
  goFrozen: (event: MonitorDroppedEvent) => void;
  clear: (connectionId: string) => void;
  /** A session ending: the flags go, the lines already read stay for reading. */
  goIdle: (connectionId: string) => void;
  forgetConn: (connectionId: string) => void;
}

let nextRowKey = 0;

/** The single listener that routes every `monitor://batch` push to its feed. */
let batchUnlisten: UnlistenFn | null = null;

export const useMonitorStore = create<MonitorState>((set, get) => ({
  feeds: {},
  limits: readClampedLimits(LIMIT_STORE, MONITOR_LIMIT_MAX),
  probed: {},

  start: async (connectionId) => {
    // The feed and the counter are reset before the socket is opened, because a
    // new reader counts its discarded lines from zero — leaving the old total
    // beside a fresh stream would report lines this socket never saw.
    dropQueued(connectionId);
    set((state) => ({
      probed: { ...state.probed, [connectionId]: true },
      feeds: { ...state.feeds, [connectionId]: { ...EMPTY_FEED, running: true } },
    }));
    try {
      // The listener is mounted before the socket opens, so the first batch a
      // reader pushes has somewhere to land.
      await ensureBatchListener();
      await api.monitorStart(connectionId);
    } catch (cause) {
      set((state) => ({
        feeds: {
          ...state.feeds,
          [connectionId]: patch(state, connectionId, {
            running: false,
            error: toIpcError(cause),
          }),
        },
      }));
      throw cause;
    }
  },

  pause: async (connectionId) => {
    set((state) => ({
      feeds: { ...state.feeds, [connectionId]: patch(state, connectionId, { paused: true }) },
    }));
    await api.monitorPause(connectionId);
  },

  resume: async (connectionId) => {
    set((state) => ({
      feeds: { ...state.feeds, [connectionId]: patch(state, connectionId, { paused: false }) },
    }));
    await api.monitorResume(connectionId);
  },

  stop: (connectionId) =>
    api.monitorStop(connectionId).then(() => {
      set((state) => ({
        feeds: {
          ...state.feeds,
          [connectionId]: patch(state, connectionId, { running: false, paused: false }),
        },
      }));
    }),

  sync: async (connectionId) => {
    if (get().probed[connectionId]) {
      return;
    }
    // A panel that mounted again has to learn what it is looking at: the socket
    // outlived the component, so "running" is the backend's answer, not a memory.
    const running = await api.monitorRunning(connectionId);
    set((state) => ({
      probed: { ...state.probed, [connectionId]: true },
      feeds: { ...state.feeds, [connectionId]: patch(state, connectionId, { running }) },
    }));
  },

  receive: (connectionId, batch) => {
    // A push is a queue entry rather than a commit: the reader hears about it
    // once the frame that shows it comes round.
    queueLines(connectionId, batch, get().limits[connectionId] ?? BUFFER_LIMIT);
  },

  setLimit: (connectionId, limit) => {
    const next = clampLimit(limit, MONITOR_LIMIT_MAX, BUFFER_LIMIT);
    // What is over the new figure goes now, so the transcript on screen is
    // never longer than the figure it reports.
    set((state) => {
      const feed = state.feeds[connectionId];
      if (!feed) {
        return { limits: { ...state.limits, [connectionId]: next } };
      }
      const rows = feed.rows.length > next ? feed.rows.slice(feed.rows.length - next) : feed.rows;
      return {
        limits: { ...state.limits, [connectionId]: next },
        feeds: { ...state.feeds, [connectionId]: { ...feed, rows } },
      };
    });
    saveFeedLimit(LIMIT_STORE, connectionId, next);
  },

  goFrozen: (event) => {
    set((state) => ({
      feeds: {
        ...state.feeds,
        [event.id]: patch(state, event.id, (feed) => {
          // A reader that closes reports its own cumulative figure; it knows
          // nothing about what this side trimmed, so keep that part and never
          // let a smaller closing figure walk the tally backwards.
          const backendDropped = Math.max(feed.backendDropped, event.dropped);
          return {
            running: false,
            paused: false,
            backendDropped,
            trimmed: feed.trimmed,
            dropped: backendDropped + feed.trimmed,
            reason: event.reason,
          };
        }),
      },
    }));
  },

  clear: (connectionId) =>
    set((state) => {
      // What is still queued was read before the click and belongs to the
      // transcript the reader just emptied, not to the one they asked for.
      dropQueued(connectionId);
      // What the reader discarded is a fact about the socket, not about the
      // lines on screen, so clearing the transcript leaves the count alone; a
      // fresh socket resets it from the other end.
      return {
        feeds: { ...state.feeds, [connectionId]: patch(state, connectionId, { rows: [] }) },
      };
    }),

  goIdle: (connectionId) => {
    // The lines read before the session ended still happened, so what is queued
    // for this frame lands before the flags go.
    flushQueued();
    set((state) => ({
      feeds: {
        ...state.feeds,
        [connectionId]: patch(state, connectionId, { running: false, paused: false }),
      },
    }));
  },

  forgetConn: (connectionId) => {
    dropQueued(connectionId);
    set((state) => {
      const { [connectionId]: _feed, ...feeds } = state.feeds;
      const { [connectionId]: _limit, ...limits } = state.limits;
      const { [connectionId]: _probed, ...probed } = state.probed;
      return { feeds, limits, probed };
    });
    // The profile is gone, so what was remembered for it is gone too — a figure
    // left behind would attach itself to whatever reused the id.
    dropFeedLimit(LIMIT_STORE, connectionId);
  },
}));

/**
 * Subscribes once to the batch event and routes each push to the feed its id
 * names. A batched push over the event emitter is how every other long-running
 * stream in this app reaches the interface; the listener lives with the store so
 * lines keep landing while the monitor page is unmounted.
 */
async function ensureBatchListener() {
  if (batchUnlisten) {
    return;
  }
  batchUnlisten = await listen<MonitorBatch & { id: string }>('monitor://batch', (event) => {
    const { id, lines, dropped } = event.payload;
    useMonitorStore.getState().receive(id, { lines, dropped });
  });
}

function patch(
  state: MonitorState,
  connectionId: string,
  changes: Partial<MonitorFeed> | ((feed: MonitorFeed) => Partial<MonitorFeed>),
): MonitorFeed {
  const feed = state.feeds[connectionId] ?? EMPTY_FEED;
  return { ...feed, ...(typeof changes === 'function' ? changes(feed) : changes) };
}

/* ---------------------------------------------------------- frame batching */

/**
 * Lines waiting for the frame that will show them.
 *
 * The backend hands a batch over as soon as two hundred lines fill it, so a
 * busy server pushes faster than the interface can paint, and every push used
 * to rebuild the whole buffer and repaint the transcript. Gathering them here
 * makes a burst one commit, so the page redraws at the display's rate however
 * fast the server writes — the gate the keyspace feed already goes through.
 */
const queued: Record<string, MonitorBatch> = {};
/** Lines the waiting queue let go, held until the frame that reports them. */
const heldBack: Record<string, number> = {};
let flushFrame = 0;

function dropQueued(connectionId: string): void {
  delete queued[connectionId];
  delete heldBack[connectionId];
}

function scheduleFlush(): void {
  // Without a frame clock (the test runner) there is nothing to wait for, and a
  // synchronous flush keeps the store's contract: a push is a line once
  // `receive` returns.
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

function queueLines(connectionId: string, batch: MonitorBatch, limit: number): void {
  const waiting = queued[connectionId];
  if (waiting) {
    // Appended in place: a burst lands here many times per frame, and copying
    // the run that is already waiting would make the queue quadratic in it.
    for (const line of batch.lines) {
      waiting.lines.push(line);
    }
    waiting.dropped = batch.dropped;
  } else {
    queued[connectionId] = { lines: [...batch.lines], dropped: batch.dropped };
  }
  const entry = queued[connectionId]!;
  // A window that never paints — the app in the background — must not let the
  // queue outgrow the buffer it is about to be merged into. The cut is taken at
  // twice the figure so it stays off the path every push walks.
  if (entry.lines.length > limit * 2) {
    // What the queue lets go is a line the reader did deliver, so it belongs in
    // the same figure as the rows the buffer trims — the keyspace page counts
    // its queue cuts the same way.
    const cut = entry.lines.length - limit;
    heldBack[connectionId] = (heldBack[connectionId] ?? 0) + cut;
    entry.lines.splice(0, cut);
  }
  scheduleFlush();
}

function flushQueued(): void {
  const ids = Object.keys(queued);
  if (ids.length === 0) {
    return;
  }
  const batches = ids.map((id) => [id, queued[id]!] as const);
  // What each queue let go travels with its batch, the way the keyspace feed
  // carries its cut, so the frame that shows the kept rows also reports the lost.
  const cut = { ...heldBack };
  for (const id of ids) {
    delete queued[id];
    delete heldBack[id];
  }
  useMonitorStore.setState((state) => {
    const feeds = { ...state.feeds };
    let key = nextRowKey;
    for (const [id, batch] of batches) {
      const feed = feeds[id] ?? EMPTY_FEED;
      // The gaps are measured once, on the merged run, so a seam the merge
      // created does not read as a pause in the stream.
      const last = feed.rows.length > 0 ? feed.rows[feed.rows.length - 1]!.atUs : null;
      const limit = state.limits[id] ?? BUFFER_LIMIT;
      const added = withGaps(batch, last, key);
      const merged = [...feed.rows, ...added];
      const over = merged.length > limit ? merged.length - limit : 0;
      const rows = over > 0 ? merged.slice(over) : merged;
      key += batch.lines.length;
      // Two independent figures make the one on screen: what the reader let go
      // (its cumulative count) and what this side trimmed to stay bounded. The
      // first never walks back, the second only ever grows until a new socket.
      const backendDropped = Math.max(feed.backendDropped, batch.dropped);
      const trimmed = feed.trimmed + over + (cut[id] ?? 0);
      feeds[id] = {
        ...feed,
        rows,
        backendDropped,
        trimmed,
        dropped: backendDropped + trimmed,
        error: null,
      };
    }
    nextRowKey = key;
    return { feeds };
  });
}
