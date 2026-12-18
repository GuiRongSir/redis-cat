import { create } from 'zustand';

import { api, toIpcError } from '../lib/ipc';
import {
  enableCommand,
  EVENT_LIMIT,
  EVENT_LIMIT_MAX,
  notifyConfigFor,
  notifyPatterns,
  NOTIFY_EVENT_NAMES,
  NOTIFY_SETTING,
  NOTIFY_SOURCES,
  parseNotifyChannel,
  readNotifyConfig,
  type NotifyEventRow,
  type NotifySource,
} from '../lib/keyspaceNotify';
import { dropNotifyScope, readNotifyScopes, saveNotifyScope } from '../lib/notifyScope';
import type {
  PubSubDroppedEvent,
  PubSubMessagesEvent,
  PubSubSubscription,
} from '../lib/types';

/** The two figures every reader of this store already names. */
export { EVENT_LIMIT, EVENT_LIMIT_MAX } from '../lib/keyspaceNotify';

/** One event on a side nobody asked to narrow yet: the event side. A row
 *  already names its source, so hearing both at once would double every row. */
export const DEFAULT_SOURCES: NotifySource[] = ['keyevent'];

/// Shared empty values, so a selector never hands a panel a fresh array.
export const EMPTY_EVENTS: NotifyEventRow[] = [];
export const EMPTY_PATTERNS: PubSubSubscription[] = [];

export interface NotifyConfigState {
  /** The flag string the server reports; null when it reports none at all. */
  flags: string | null;
  /** The server's refusal, or the transport's, when the read failed. */
  error: string | null;
  /** Whether a read has ever answered: until it has, no prompt is shown. */
  loaded: boolean;
}

/** Newest-last append that keeps the buffer bounded to its tail. */
export function appendEvent(
  rows: NotifyEventRow[],
  row: NotifyEventRow,
  limit: number = EVENT_LIMIT,
): NotifyEventRow[] {
  const next = [...rows, row];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/**
 * One reconcile at a time per connection. Two quick clicks in the database menu
 * would otherwise put a subscribe and an unsubscribe of the same pattern in
 * flight together, and the slower one would win.
 */
const chains: Record<string, Promise<unknown>> = {};

function queueTask<T>(id: string, task: () => Promise<T>): Promise<T> {
  const previous = chains[id] ?? Promise.resolve();
  const next = previous.then(task, task);
  chains[id] = next.catch(() => undefined);
  return next;
}

function samePattern(left: PubSubSubscription, right: PubSubSubscription): boolean {
  return left.name === right.name && left.pattern === right.pattern;
}

interface KeyspaceNotifyState {
  /** Databases this connection hears. Null means every database, an empty list
   *  means none of them — which is what the menu's select-all row leaves behind
   *  when it is clicked a second time. */
  dbs: Record<string, number[] | null>;
  /** Sides this connection hears. Never empty. */
  sources: Record<string, NotifySource[]>;
  /** Event names asked for. Null means every event the catalog knows; an empty
   *  list means none of them, which is the select-all row's second click. */
  picked: Record<string, string[] | null>;
  /** How many rows the buffer keeps for a connection. */
  limits: Record<string, number>;
  /** Whether the scope is on the wire. Absent means paused. */
  listening: Record<string, boolean>;
  /** Buffered feed per connection, newest last. */
  events: Record<string, NotifyEventRow[]>;
  /** Rows the buffer let go to keep its tail, counted per connection. Only the
   *  ceiling discards anything here: the wire is narrowed before it reaches us. */
  dropped: Record<string, number>;
  configs: Record<string, NotifyConfigState>;
  /** The patterns actually held, so pausing and resuming is a difference
   *  rather than a replay of everything the reader ever chose. */
  onWire: Record<string, PubSubSubscription[]>;
  /** Replace the database scope; null means every database, and an empty list
   *  means none of them. */
  setDbs: (id: string, dbs: number[] | null) => Promise<void>;
  /** Add or drop one side. The last side cannot be dropped. */
  toggleSource: (id: string, source: NotifySource) => Promise<void>;
  /** Replace the events asked for; null means all of them, and an empty list
   *  means none of them. */
  setPicked: (id: string, picked: string[] | null) => Promise<void>;
  /** Change how many rows this connection keeps, trimming what is over. */
  setLimit: (id: string, limit: number) => void;
  /** On: every pattern of the scope. Off: none of them. The scope survives. */
  setListening: (id: string, listening: boolean) => Promise<void>;
  /** Re-read the server's own `notify-keyspace-events`. */
  readConfig: (id: string, db: number) => Promise<void>;
  /** Write a setting that carries what this page subscribes to. */
  enable: (id: string, db: number) => Promise<void>;
  /** Applies one `pubsub://messages` push; a paused connection drops the rows. */
  receive: (event: PubSubMessagesEvent) => void;
  /** Applies one `pubsub://dropped` event: the socket died, so nothing is heard. */
  goSilent: (event: PubSubDroppedEvent) => void;
  clearFeed: (id: string) => void;
  /** The session ended: the scope stays written down, everything that was on
   *  the wire does not. Reconnecting reads the same four decisions back. */
  goIdle: (id: string) => void;
  forgetConn: (id: string) => void;
}

let nextRowKey = 0;

export const EMPTY_CONFIG: NotifyConfigState = { flags: null, error: null, loaded: false };

/**
 * The scope as it was left, read before any socket exists.
 *
 * Only the four decisions come back: the feed, the holds and the switch
 * describe a socket, and the new one has none of them yet. A connection that
 * left nothing behind simply starts on the defaults.
 */
const saved = readNotifyScopes();
const savedDbs: Record<string, number[] | null> = {};
const savedSources: Record<string, NotifySource[]> = {};
const savedPicked: Record<string, string[] | null> = {};
const savedLimits: Record<string, number> = {};
for (const [id, scope] of Object.entries(saved)) {
  if (scope.dbs !== undefined) {
    savedDbs[id] = scope.dbs;
  }
  if (scope.sources !== undefined) {
    savedSources[id] = scope.sources;
  }
  if (scope.picked !== undefined) {
    savedPicked[id] = scope.picked;
  }
  if (scope.limit !== undefined) {
    savedLimits[id] = scope.limit;
  }
}

export const useKeyspaceNotifyStore = create<KeyspaceNotifyState>((set, get) => {
  /**
   * Write the four decisions down as they now stand.
   *
   * Called after every change rather than on the way out, since a window can
   * close without one: what is remembered is the settled state, not the
   * gesture that produced it.
   */
  function remember(id: string) {
    const state = get();
    saveNotifyScope(id, {
      dbs: state.dbs[id] ?? null,
      sources: state.sources[id] ?? DEFAULT_SOURCES,
      picked: state.picked[id] ?? null,
      limit: state.limits[id] ?? EVENT_LIMIT,
    });
  }

  /**
   * Put the wire on exactly the patterns the current scope names.
   *
   * What is held is read from `onWire` rather than from the previous selection,
   * so a failed call leaves a truthful record behind: the patterns that did go
   * through are still listed, and the next attempt only adds what is missing.
   */
  async function reconcile(id: string) {
    const state = get();
    const desired = state.listening[id]
      ? notifyPatterns(
          state.dbs[id] ?? null,
          state.sources[id] ?? DEFAULT_SOURCES,
          state.picked[id] ?? null,
        )
      : [];
    const held = state.onWire[id] ?? EMPTY_PATTERNS;
    const drop = held.filter((pattern) => !desired.some((want) => samePattern(want, pattern)));
    const add = desired.filter((pattern) => !held.some((have) => samePattern(have, pattern)));
    try {
      for (const pattern of drop) {
        await api.pubsubUnsubscribe(id, pattern);
        set((snapshot) => ({
          onWire: {
            ...snapshot.onWire,
            [id]: (snapshot.onWire[id] ?? EMPTY_PATTERNS).filter(
              (have) => !samePattern(have, pattern),
            ),
          },
        }));
      }
      for (const pattern of add) {
        await api.pubsubSubscribe(id, pattern);
        set((snapshot) => ({
          onWire: {
            ...snapshot.onWire,
            [id]: [...(snapshot.onWire[id] ?? EMPTY_PATTERNS), pattern],
          },
        }));
      }
    } catch (error) {
      // Half a scope is not a subscription: whatever did reach the wire is let
      // go again, so a switch that fell back to stopped holds nothing — and so
      // the page does not keep paying for rows it will discard.
      for (const pattern of get().onWire[id] ?? EMPTY_PATTERNS) {
        await api.pubsubUnsubscribe(id, pattern).catch(() => undefined);
      }
      // The one state nothing is promised, and the reader throws it again.
      set((snapshot) => ({
        listening: { ...snapshot.listening, [id]: false },
        onWire: { ...snapshot.onWire, [id]: [] },
      }));
      throw error;
    }
  }

  return {
    dbs: savedDbs,
    sources: savedSources,
    picked: savedPicked,
    limits: savedLimits,
    listening: {},
    events: {},
    dropped: {},
    configs: {},
    onWire: {},

    setDbs: (id, dbs) => {
      const next = dbs === null ? null : [...new Set(dbs)].sort((left, right) => left - right);
      set((state) => ({ dbs: { ...state.dbs, [id]: next } }));
      remember(id);
      return queueTask(id, () => reconcile(id));
    },

    setPicked: (id, picked) => {
      // Kept in the catalog's order, so the wire does not re-order itself every
      // time a name is ticked, and folded back to "all" once the ticks cover
      // every name — the same shape the select-all row leaves behind.
      const next =
        picked === null
          ? null
          : NOTIFY_EVENT_NAMES.every((name) => picked.includes(name))
            ? null
            : NOTIFY_EVENT_NAMES.filter((name) => picked.includes(name));
      set((state) => ({ picked: { ...state.picked, [id]: next } }));
      remember(id);
      return queueTask(id, () => reconcile(id));
    },

    setLimit: (id, limit) => {
      // The field is the reader's, the bounds are this store's: a typed figure
      // is clamped here rather than at the one place it is typed, so every
      // future caller inherits the same rule.
      const next = Number.isFinite(limit)
        ? Math.min(EVENT_LIMIT_MAX, Math.max(1, Math.floor(limit)))
        : EVENT_LIMIT;
      set((state) => {
        const rows = state.events[id] ?? EMPTY_EVENTS;
        return {
          limits: { ...state.limits, [id]: next },
          events: {
            ...state.events,
            [id]: rows.length > next ? rows.slice(rows.length - next) : rows,
          },
        };
      });
      remember(id);
    },

    toggleSource: (id, source) => {
      const current = get().sources[id] ?? DEFAULT_SOURCES;
      const chosen = current.includes(source)
        ? current.filter((entry) => entry !== source)
        : [...current, source];
      if (chosen.length === 0) {
        // A page that hears neither side has nothing to show; the last one stays.
        return Promise.resolve();
      }
      const next = NOTIFY_SOURCES.filter((entry) => chosen.includes(entry));
      set((state) => ({ sources: { ...state.sources, [id]: next } }));
      remember(id);
      return queueTask(id, () => reconcile(id));
    },

    setListening: (id, listening) => {
      // The switch moves first: a row that arrives while these calls are still
      // out belongs to the state the reader asked for, not the one on the wire.
      set((state) => ({ listening: { ...state.listening, [id]: listening } }));
      return queueTask(id, () => reconcile(id));
    },

    readConfig: async (id, db) => {
      try {
        const result = await api.consoleExec(id, db, `CONFIG GET ${NOTIFY_SETTING}`);
        const reading = readNotifyConfig(result.value);
        set((state) => ({
          configs: {
            ...state.configs,
            [id]: { flags: reading.flags, error: reading.error, loaded: true },
          },
        }));
      } catch (error) {
        set((state) => ({
          configs: {
            ...state.configs,
            [id]: {
              flags: state.configs[id]?.flags ?? null,
              error: toIpcError(error).message,
              loaded: true,
            },
          },
        }));
      }
    },

    enable: async (id, db) => {
      const current = get().configs[id]?.flags ?? null;
      const sources = get().sources[id] ?? DEFAULT_SOURCES;
      // The chosen events carry classes of their own, so the write has to cover
      // them as well as the two sides.
      const flags = notifyConfigFor(current, sources, get().picked[id] ?? null);
      await api.consoleExec(id, db, enableCommand(flags));
      set((state) => ({
        configs: { ...state.configs, [id]: { flags, error: null, loaded: true } },
      }));
    },

    receive: (event) => {
      const state = get();
      const { id, messages } = event;
      if (!state.listening[id]) {
        return;
      }
      // The wire already narrows this, but a pattern can outlive the click that
      // removed it, and the keyspace side cannot be narrowed at the wire at all;
      // the buffer keeps to what the page is showing now.
      const dbs = state.dbs[id] ?? null;
      const sources = state.sources[id] ?? DEFAULT_SOURCES;
      const picked = state.picked[id] ?? null;
      const limit = state.limits[id] ?? EVENT_LIMIT;
      const at = Date.now();
      for (const message of messages) {
        const parsed = parseNotifyChannel(message.channel, message.payload);
        if (!parsed) {
          continue;
        }
        if (dbs !== null && !dbs.includes(parsed.db)) {
          continue;
        }
        if (!sources.includes(parsed.source)) {
          continue;
        }
        if (picked !== null && !picked.includes(parsed.event)) {
          continue;
        }
        queueRow(id, { ...parsed, key: nextRowKey++, at }, limit);
      }
    },

    goSilent: (event) => {
      // The socket died with everything it held; the scope survives, so
      // throwing the switch again puts the same patterns on a fresh one.
      set((state) => ({
        listening: { ...state.listening, [event.id]: false },
        onWire: { ...state.onWire, [event.id]: [] },
      }));
    },

    goIdle: (id) => {
      // The session ended on purpose: the scope is a decision and stays, while
      // the feed, the holds and the setting read off the server describe a
      // socket there is no longer any of.
      dropQueued(id);
      set((state) => {
        const { [id]: _config, ...configs } = state.configs;
        return {
          listening: { ...state.listening, [id]: false },
          onWire: { ...state.onWire, [id]: [] },
          events: { ...state.events, [id]: [] },
          // The rows are gone with the socket, and a figure counting what they
          // cost would be a number about nothing.
          dropped: { ...state.dropped, [id]: 0 },
          configs,
        };
      });
    },

    clearFeed: (id) => {
      // What is still queued was received before the click and belongs to the
      // feed the reader just emptied, not to the one they asked for.
      dropQueued(id);
      set((state) => ({ events: { ...state.events, [id]: [] } }));
    },

    forgetConn: (id) => {
      delete chains[id];
      dropQueued(id);
      set((state) => {
        const { [id]: _dbs, ...dbs } = state.dbs;
        const { [id]: _sources, ...sources } = state.sources;
        const { [id]: _picked, ...picked } = state.picked;
        const { [id]: _limits, ...limits } = state.limits;
        const { [id]: _listening, ...listening } = state.listening;
        const { [id]: _events, ...events } = state.events;
        const { [id]: _dropped, ...dropped } = state.dropped;
        const { [id]: _config, ...configs } = state.configs;
        const { [id]: _wire, ...onWire } = state.onWire;
        return { dbs, sources, picked, limits, listening, events, dropped, configs, onWire };
      });
      // The profile is gone, so what was remembered for it is gone too — a
      // scope left behind would attach itself to whatever reused the id.
      dropNotifyScope(id);
    },
  };
});

/* ---------------------------------------------------------- frame batching */

/**
 * Rows waiting for the frame that will show them.
 *
 * A busy keyspace pushes events faster than the interface can paint, and each
 * push used to rewrite the buffer and repaint every row of the grid. Gathering
 * them here makes a burst one commit, so the grid redraws at the display's rate
 * no matter how fast the server writes.
 */
const queued: Record<string, NotifyEventRow[]> = {};
/** What the queue itself let go, waiting for the frame that reports it. */
const heldBack: Record<string, number> = {};
let flushFrame = 0;

function dropQueued(id: string): void {
  delete queued[id];
  delete heldBack[id];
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

function queueRow(id: string, row: NotifyEventRow, limit: number): void {
  const rows = queued[id] ?? [];
  rows.push(row);
  // A window that never paints — the app in the background — must not let the
  // queue outgrow the buffer it is about to be merged into, and what the cut
  // lets go is counted: the rail reports it like any other discarded row.
  if (rows.length > limit) {
    heldBack[id] = (heldBack[id] ?? 0) + (rows.length - limit);
    queued[id] = rows.slice(rows.length - limit);
  } else {
    queued[id] = rows;
  }
  scheduleFlush();
}

function flushQueued(): void {
  const ids = Object.keys(queued);
  if (ids.length === 0) {
    return;
  }
  const batches = ids.map((id) => [id, queued[id]] as const);
  // What the queue let go goes out with the frame carrying the rest of the run.
  const cut = { ...heldBack };
  for (const id of ids) {
    delete queued[id];
    delete heldBack[id];
  }
  useKeyspaceNotifyStore.setState((state) => {
    const events = { ...state.events };
    let dropped = state.dropped;
    for (const [id, added] of batches) {
      if (added.length === 0) {
        continue;
      }
      const merged = [...(events[id] ?? EMPTY_EVENTS), ...added];
      const limit = state.limits[id] ?? EVENT_LIMIT;
      const over = merged.length > limit ? merged.length - limit : 0;
      events[id] = over > 0 ? merged.slice(over) : merged;
      // Only the ceiling discards rows on this page, so the figure is the
      // number of rows that fell out of the tail — nothing is guessed at.
      const lost = over + (cut[id] ?? 0);
      if (lost > 0) {
        if (dropped === state.dropped) {
          dropped = { ...state.dropped };
        }
        dropped[id] = (dropped[id] ?? 0) + lost;
      }
    }
    return { events, dropped };
  });
}
