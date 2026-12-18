import { create } from 'zustand';

import i18n from '../i18n';
import { api, toIpcError } from '../lib/ipc';
import type { ValueEnvelope, ValueFilter, ValuePage, ValueWriteOp } from '../lib/types';
import { applyWriteLocally } from '../lib/writeWindow';
import { useKeyspaceStore } from './keyspace';
import { refreshHistory } from './history';
import { useToastStore } from './toast';

/**
 * Per-key value inspector state. Unlike the keyspace entry — one per
 * connection — the inspector keeps one entry per (connection, db, key) so the
 * tabbed view can hold several keys open at once without them clobbering each
 * other. Reads are windowed by the backend; `loadMore` walks cursors and
 * ranges without refetching what is already on screen.
 */
export interface ValueEntry {
  connectionId: string;
  key: string | null;
  /** Database the inspected key lives in; drives refresh/loadMore. */
  db: number | null;
  envelope: ValueEnvelope | null;
  /** Structured filter currently applied to this key, or null for a plain read.
   *  Optional so entry literals outside the value store stay valid. */
  filter?: ValueFilter | null;
  loading: boolean;
  /** Background list-page fetch: keeps the current rows on screen instead of
     * blanking the whole inspector the way `loading` does. */
  paging?: boolean;
  saving: boolean;
  error: string | null;
  /** Bumped on every successful write, so a one-shot card can speak after a save. */
  savedSeq?: number;
  /** Whether the collection tools side panel is collapsed (list/set/zset keys). */
  sideCollapsed?: boolean;
}

function emptyValue(connectionId: string): ValueEntry {
  return {
    connectionId,
    key: null,
    db: null,
    envelope: null,
    filter: null,
    loading: false,
    paging: false,
    saving: false,
    error: null,
    savedSeq: 0,
    sideCollapsed: false,
  };
}

/**
 * Stable entry id for one inspected key. U+0000 can never appear in a key
 * typed into Redis, so a key that itself carries `:` (which most do) can never
 * collide with the separators.
 */
export function valueEntryId(connectionId: string, db: number, key: string): string {
  return `${connectionId}\u0000${db}\u0000${key}`;
}

/** Merge a freshly fetched page into the items already displayed. */
export function appendPage(current: ValuePage, incoming: ValuePage): ValuePage {
  if (current.kind !== incoming.kind) {
    return incoming;
  }
  switch (current.kind) {
    case 'string': {
      if (incoming.kind !== 'string') return incoming;
      return {
        ...current,
        data: current.data + incoming.data,
        dataB64: current.dataB64 + incoming.dataB64,
        offset: incoming.offset,
        nextOffset: incoming.nextOffset,
        totalBytes: incoming.totalBytes,
        encoding: incoming.encoding,
      };
    }
    case 'hash': {
      if (incoming.kind !== 'hash') return incoming;
      return { ...current, end: incoming.end, items: [...current.items, ...incoming.items] };
    }
    case 'set': {
      if (incoming.kind !== 'set') return incoming;
      return { ...current, end: incoming.end, items: [...current.items, ...incoming.items], itemsB64: [...current.itemsB64, ...incoming.itemsB64] };
    }
    case 'list': {
      if (incoming.kind !== 'list') return incoming;
      return { ...current, end: incoming.end, items: [...current.items, ...incoming.items], itemsB64: [...current.itemsB64, ...incoming.itemsB64] };
    }
    case 'zset': {
      if (incoming.kind !== 'zset') return incoming;
      return { ...current, end: incoming.end, items: [...current.items, ...incoming.items] };
    }
    default:
      return incoming;
  }
}

/** Whether the current page can be paged further with loadMore. */
export function canLoadMore(envelope: ValueEnvelope | null): boolean {
  if (!envelope || !envelope.truncated) {
    return false;
  }
  return (
    envelope.page.kind === 'string' ||
    envelope.page.kind === 'hash' ||
    envelope.page.kind === 'set' ||
    envelope.page.kind === 'list' ||
    envelope.page.kind === 'zset'
  );
}

/**
 * The receipt line for one write, keyed on what the command does rather than on
 * who asked: every panel reaches the server through `write`/`writeMany`, while
 * the callers drop the boolean they get back. Deciding it here is what keeps a
 * new write path from being silent again.
 */
const WRITE_RECEIPT: Record<ValueWriteOp['kind'], string> = {
  // A whole payload replaced, so the sentence names the value.
  setString: 'value.updated',
  setBinary: 'value.updated',
  jsonSet: 'value.updated',
  setBit: 'value.updated',
  // One entry written into a container. Redis answers HSET / SADD / ZADD the same
  // way whether the entry was there already, so this says neither added nor
  // updated — it says the write landed.
  hashSet: 'value.saved',
  listPush: 'value.saved',
  listSet: 'value.saved',
  setAdd: 'value.saved',
  zsetAdd: 'value.saved',
  geoAdd: 'value.saved',
  streamAdd: 'value.saved',
  hashDelete: 'value.removed',
  listDelete: 'value.removed',
  listTrim: 'value.removed',
  setRemove: 'value.removed',
  zsetRemove: 'value.removed',
  streamDelete: 'value.removed',
  streamTrim: 'value.removed',
};

/**
 * One batch gets one line. A batch that both removes and writes is a rename —
 * the entry is still there under another name, so it is not reported as a
 * removal, and counting it as two saved entries would read like two edits.
 */
export function writeReceipt(ops: ValueWriteOp[]): string {
  if (ops.length === 1) {
    return i18n.t(WRITE_RECEIPT[ops[0].kind]);
  }
  const removed = ops.filter((op) => WRITE_RECEIPT[op.kind] === 'value.removed').length;
  const written = ops.length - removed;
  if (removed > 0 && written > 0) {
    return i18n.t('value.saved');
  }
  return removed > 0
    ? i18n.t('value.removedMany', { total: removed })
    : i18n.t('value.savedMany', { total: written });
}

/** Success and refusal both speak here, so no caller has to remember to. */
function report(kind: 'success' | 'error', message: string): void {
  useToastStore.getState().push(kind, message);
}

/** A refusal names the action and quotes the server, which is the whole detail. */
function reportFailure(cause: unknown): string {
  const message = toIpcError(cause).message;
  report('error', i18n.t('value.writeFailed', { message }));
  return message;
}

function nextWindow(page: ValuePage): { cursor: number; offset: number } {
  switch (page.kind) {
    case 'string':
      return { cursor: 0, offset: page.nextOffset };
    case 'set':
    case 'list':
    case 'zset':
      return { cursor: 0, offset: page.start + page.items.length };
    default:
      return { cursor: 0, offset: 0 };
  }
}

/**
 * Where a write lands and whether it speaks. `receipt: false` is for the two
 * panels that name the thing they changed (a hash field, a geo member) and
 * would otherwise say it twice.
 */
export interface WriteOptions {
  reload?: boolean;
  receipt?: boolean;
}

export interface ValueState {
  /** Keyed by `valueEntryId`; every open tab owns exactly one entry. */
  entries: Record<string, ValueEntry>;
  load: (connectionId: string, db: number, key: string) => Promise<void>;
  loadMore: (id: string) => Promise<void>;
  /** Fetch a single list window at `offset`, replacing the page (no append). */
  loadPage: (id: string, offset: number) => Promise<void>;
  /**
   * Apply a structured filter to an open key and replace its first page.
   * Passing null clears the filter and restores the ordinary windowed read.
   */
  loadFiltered: (id: string, filter: ValueFilter | null) => Promise<void>;
  refresh: (id: string) => Promise<void>;
  /**
   * Apply a typed write against the entry's database. The receipt line comes
   * from `writeReceipt` unless the caller passes `receipt: false` because it
   * already says something more specific (a named row, a named member).
   */
  write: (id: string, op: ValueWriteOp, options?: WriteOptions) => Promise<boolean>;
  /**
   * Apply several writes in sequence (the insert dialog fills one command per
   * row), reloading the window once at the end instead of per command.
   * `reload: false` leaves the view untouched until the person refreshes it.
   */
  writeMany: (id: string, ops: ValueWriteOp[], options?: WriteOptions) => Promise<boolean>;
  /**
   * Write a brand-new key that has no entry yet (the create dialog). The entry
   * is seeded first so `write` has a database to talk to.
   */
  writeKey: (
    connectionId: string,
    db: number,
    key: string,
    op: ValueWriteOp,
    options?: WriteOptions,
  ) => Promise<boolean>;
  removeKey: (connectionId: string, db: number, key: string) => Promise<boolean>;
  renameKey: (connectionId: string, db: number, from: string, to: string) => Promise<boolean>;
  /** Copy a key to a new name in the same database, keeping its value and TTL. */
  copyKey: (connectionId: string, db: number, from: string, to: string) => Promise<boolean>;
  setTtl: (connectionId: string, db: number, key: string, ttlMs: number | null) => Promise<boolean>;
  /** Drop a single entry (tab closed). */
  forgetEntry: (id: string) => void;
  /** Drop every entry of a connection (connection closed). */
  forget: (connectionId: string) => void;
  /** Flip the collection tools side panel between collapsed and expanded. */
  toggleSidePanel: (id: string) => void;
}

export const useValueStore = create<ValueState>((set, get) => {
  // Unlike the keyspace entry, the inspector seeds itself: a freshly opened tab
  // has no stored entry yet.
  const patch = (id: string, connectionId: string, changes: Partial<ValueEntry>) =>
    set((state) => {
      const entry = state.entries[id] ?? emptyValue(connectionId);
      return { entries: { ...state.entries, [id]: { ...entry, ...changes } } };
    });

  const drop = (id: string) =>
    set((state) => {
      if (!state.entries[id]) {
        return state;
      }
      const { [id]: _dropped, ...entries } = state.entries;
      return { entries };
    });

  // Every read of an entry takes a ticket; a reply carrying an older ticket is
  // dropped, so a slow first read can never overwrite a newer one.
  const readSeq = new Map<string, number>();
  const beginRead = (id: string) => {
    const seq = (readSeq.get(id) ?? 0) + 1;
    readSeq.set(id, seq);
    return seq;
  };
  const isCurrent = (id: string, seq: number) => readSeq.get(id) === seq;

  /**
   * Every value read goes through here so an unfiltered call keeps its
   * original five arguments — an explicit `undefined` sixth argument would
   * change the shape callers and tests see at the IPC boundary.
   */
  const readPage = (
    connectionId: string,
    db: number,
    key: string,
    cursor: number,
    offset: number,
    filter: ValueFilter | null,
  ) =>
    filter
      ? api.keyspaceValue(connectionId, db, key, cursor, offset, filter)
      : api.keyspaceValue(connectionId, db, key, cursor, offset);

  const notifyKeyspace = (connectionId: string, db: number) => {
    // The backend index already knows about created/deleted keys; just
    // re-fetch the visible window so badges and counts line up.
    void useKeyspaceStore.getState().loadRows(connectionId, db);
    // The write just landed in the persisted history; keep the panel current.
    refreshHistory();
  };

  /**
   * What a write that only changed one key's content owes the rest of the app:
   * the operation history, because the command just landed there. Not a re-read
   * of the row list — no key appeared or disappeared, and re-fetching it was
   * what made the left pane blink after every saved row. An emptied collection
   * is the exception, because Redis deletes the key once its last entry is gone.
   */
  const notifyWritten = (connectionId: string, db: number, reply: ValueEnvelope) => {
    if (reply.page.kind === 'empty') {
      notifyKeySet(connectionId, db);
    } else {
      refreshHistory();
    }
  };

  /**
   * Same reconciliation for a write that changed *which keys exist* (a delete
   * or a rename) rather than only one key's content: the browse tree has to be
   * re-read too, or a removed key stays listed with its folder counting it,
   * which keeps that folder's checkbox from ever reading as fully selected.
   */
  const notifyKeySet = (connectionId: string, db: number) => {
    void useKeyspaceStore.getState().refreshAfterWrite(connectionId, db);
    refreshHistory();
  };

  return {
    entries: {},
    load: async (connectionId, db, key) => {
      const id = valueEntryId(connectionId, db, key);
      const seq = beginRead(id);
      // Reloading the key that's already in this tab keeps its envelope so the
      // body updates in place; a freshly opened tab clears to the spinner.
      const prior = get().entries[id];
      patch(id, connectionId, {
        key,
        db,
        loading: true,
        paging: false,
        error: null,
        ...(prior ? {} : { envelope: null }),
      });
      try {
        const envelope = await readPage(connectionId, db, key, 0, 0, prior?.filter ?? null);
        // The tab may have been closed, or read again, while this was in
        // flight; never resurrect a dropped entry and never go backwards.
        if (!isCurrent(id, seq) || !get().entries[id]) {
          return;
        }
        patch(id, connectionId, { envelope, loading: false });
      } catch (error) {
        if (!isCurrent(id, seq) || !get().entries[id]) {
          return;
        }
        patch(id, connectionId, { loading: false, error: toIpcError(error).message });
      }
    },
    loadMore: async (id) => {
      const entry = get().entries[id];
      if (!entry?.envelope || entry.loading || entry.db === null || entry.key === null) {
        return;
      }
      const { connectionId, db, key } = entry;
      const { cursor, offset } = nextWindow(entry.envelope.page);
      patch(id, connectionId, { loading: true });
      try {
        const fresh = await readPage(connectionId, db, key, cursor, offset, entry.filter ?? null);
        patch(id, connectionId, {
          envelope: { ...fresh, page: appendPage(entry.envelope.page, fresh.page) },
          loading: false,
        });
      } catch (error) {
        patch(id, connectionId, { loading: false, error: toIpcError(error).message });
      }
    },
    loadPage: async (id, offset) => {
      const entry = get().entries[id];
      if (!entry?.envelope || entry.loading || entry.db === null || entry.key === null) {
        return;
      }
      const { connectionId, db, key } = entry;
      // Refresh only the list window: keep the current rows visible and use a
      // dedicated `paging` flag so the body is never blanked by a full spinner.
      patch(id, connectionId, { paging: true, error: null });
      try {
        const fresh = await readPage(connectionId, db, key, 0, offset, entry.filter ?? null);
        // A rename or a tab close during the read leaves nothing to patch.
        if (!get().entries[id]) {
          return;
        }
        patch(id, connectionId, { envelope: fresh, paging: false });
      } catch (error) {
        patch(id, connectionId, { paging: false, error: toIpcError(error).message });
      }
    },
    loadFiltered: async (id, filter) => {
      const entry = get().entries[id];
      if (!entry?.key || entry.db === null) {
        return;
      }
      const { connectionId, db, key } = entry;
      const seq = beginRead(id);
      patch(id, connectionId, { filter, loading: true, paging: false, error: null });
      try {
        const envelope = await readPage(connectionId, db, key, 0, 0, filter);
        if (!isCurrent(id, seq) || !get().entries[id]) {
          return;
        }
        patch(id, connectionId, { envelope, filter, loading: false });
      } catch (error) {
        if (!isCurrent(id, seq) || !get().entries[id]) {
          return;
        }
        patch(id, connectionId, { loading: false, error: toIpcError(error).message });
      }
    },
    refresh: async (id) => {
      const entry = get().entries[id];
      if (entry?.key && entry.db !== null) {
        await get().load(entry.connectionId, entry.db, entry.key);
      }
    },
    write: async (id, op, options) => get().writeMany(id, [op], options),
    writeMany: async (id, ops, options) => {
      if (ops.length === 0) {
        return false;
      }
      const entry = get().entries[id];
      const target = entry?.db;
      if (!entry || target === undefined || target === null) {
        patch(id, entry?.connectionId ?? '', { error: 'No database selected for write' });
        return false;
      }
      const reload = options?.reload !== false;
      patch(id, entry.connectionId, { saving: true, error: null });
      try {
        let reply = await api.valueWrite(entry.connectionId, target, ops[0]);
        for (const op of ops.slice(1)) {
          reply = await api.valueWrite(entry.connectionId, target, op);
        }
        // A write that landed is what the "after saving" card listens for; a
        // failed call never gets here, so the sequence only moves on success.
        const savedSeq = (get().entries[id]?.savedSeq ?? 0) + 1;
        if (reload) {
          if (entry.filter) {
            // The write reply is an unfiltered page 0; folding it into a
            // filtered grid would bring back rows the filter excluded. Read
            // the first filtered page instead. A failed re-read leaves the
            // write itself intact and falls back to the local fold.
            const key = entry.key ?? ops[0].key;
            try {
              const fresh = await readPage(entry.connectionId, target, key, 0, 0, entry.filter);
              patch(id, entry.connectionId, {
                envelope: fresh,
                saving: false,
                db: target,
                savedSeq,
              });
            } catch {
              const window = get().entries[id]?.envelope?.page;
              patch(id, entry.connectionId, {
                envelope: {
                  ...reply,
                  page: window ? applyWriteLocally(window, reply.page, ops) : reply.page,
                },
                saving: false,
                db: target,
                savedSeq,
              });
            }
          } else {
            // The reply is a whole fresh read from offset 0. Taking it as it
            // stands re-sorts the grid and slides the row that was just edited
            // somewhere else on screen, which reads as the page flashing. The
            // window keeps its own rows and only the entries this batch wrote
            // are folded into it; metadata (length, encoding, memory) is taken
            // from the reply, since that part of a fresh read is authoritative.
            const window = get().entries[id]?.envelope?.page;
            patch(id, entry.connectionId, {
              envelope: { ...reply, page: window ? applyWriteLocally(window, reply.page, ops) : reply.page },
              saving: false,
              db: target,
              savedSeq,
            });
          }
        } else {
          // The view keeps the pre-write rows on purpose; the envelope is left
          // as it is until the person reloads the key themselves.
          patch(id, entry.connectionId, { saving: false, db: target, savedSeq });
        }
        notifyWritten(entry.connectionId, target, reply);
        if (options?.receipt !== false) {
          report('success', writeReceipt(ops));
        }
        return true;
      } catch (error) {
        patch(id, entry.connectionId, { saving: false, error: reportFailure(error) });
        return false;
      }
    },
    writeKey: async (connectionId, db, key, op, options) => {
      const id = valueEntryId(connectionId, db, key);
      if (!get().entries[id]) {
        patch(id, connectionId, { key, db });
      }
      return get().write(id, op, options);
    },
    removeKey: async (connectionId, db, key) => {
      const id = valueEntryId(connectionId, db, key);
      patch(id, connectionId, { saving: true, error: null });
      try {
        await api.keyDelete(connectionId, db, key);
        // The key no longer exists, so neither should its entry; the caller
        // closes the matching tab (and picks the next neighbour).
        drop(id);
        notifyKeySet(connectionId, db);
        report('success', i18n.t('value.keyDeleted'));
        return true;
      } catch (error) {
        patch(id, connectionId, { saving: false, error: reportFailure(error) });
        return false;
      }
    },
    renameKey: async (connectionId, db, from, to) => {
      const id = valueEntryId(connectionId, db, from);
      patch(id, connectionId, { saving: true, error: null });
      try {
        await api.keyRename(connectionId, db, from, to);
        // The moved key gets a fresh entry under its new id; the caller
        // retargets the tab, which reloads it in place.
        drop(id);
        notifyKeySet(connectionId, db);
        report('success', i18n.t('value.keyRenamed'));
        return true;
      } catch (error) {
        patch(id, connectionId, { saving: false, error: reportFailure(error) });
        return false;
      }
    },
    copyKey: async (connectionId, db, from, to) => {
      const id = valueEntryId(connectionId, db, from);
      patch(id, connectionId, { saving: true, error: null });
      try {
        await api.keyCopy(connectionId, db, from, to);
        patch(id, connectionId, { saving: false });
        // The source stays open; only the keyspace gains a new row.
        notifyKeySet(connectionId, db);
        report('success', i18n.t('value.keyCopied'));
        return true;
      } catch (error) {
        patch(id, connectionId, { saving: false, error: reportFailure(error) });
        return false;
      }
    },
    setTtl: async (connectionId, db, key, ttlMs) => {
      const id = valueEntryId(connectionId, db, key);
      patch(id, connectionId, { saving: true, error: null });
      try {
        await api.keySetTtl(connectionId, db, key, ttlMs);
        patch(id, connectionId, { saving: false });
        await get().refresh(id);
        notifyKeyspace(connectionId, db);
        report('success', i18n.t('value.ttlUpdated'));
        return true;
      } catch (error) {
        patch(id, connectionId, { saving: false, error: reportFailure(error) });
        return false;
      }
    },
    forgetEntry: (id) => drop(id),
    forget: (connectionId) =>
      set((state) => {
        const entries = Object.fromEntries(
          Object.entries(state.entries).filter(([, entry]) => entry.connectionId !== connectionId),
        );
        return { entries };
      }),
    toggleSidePanel: (id) =>
      set((state) => {
        const entry = state.entries[id];
        if (!entry) {
          return state;
        }
        return { entries: { ...state.entries, [id]: { ...entry, sideCollapsed: !entry.sideCollapsed } } };
      }),
  };
});
