import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import { NOTIFY_EVENT_NAMES } from '../lib/keyspaceNotify';
import type { PubSubSubscription } from '../lib/types';
import {
  DEFAULT_SOURCES,
  EMPTY_EVENTS,
  EMPTY_PATTERNS,
  appendEvent,
  EVENT_LIMIT,
  EVENT_LIMIT_MAX,
  useKeyspaceNotifyStore,
  type NotifyConfigState,
} from './keyspaceNotify';

vi.mock('../lib/ipc', () => ({
  api: {
    pubsubSubscribe: vi.fn(),
    pubsubUnsubscribe: vi.fn(),
    consoleExec: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

const store = () => useKeyspaceNotifyStore.getState();

const feed = (id: string) => store().events[id] ?? EMPTY_EVENTS;
const wire = (id: string) => store().onWire[id] ?? EMPTY_PATTERNS;
const sources = (id: string) => store().sources[id] ?? DEFAULT_SOURCES;
const dbs = (id: string) => store().dbs[id] ?? null;
const on = (id: string) => Boolean(store().listening[id]);
const config = (id: string): NotifyConfigState =>
  store().configs[id] ?? { flags: null, error: null, loaded: false };

const hold = (name: string): PubSubSubscription => ({ name, pattern: true });

const BOTH = '__keyevent@*__:*';

function event(channel: string, payload: string) {
  return { id: 'a', messages: [{ channel, payload, fromPattern: true }] };
}

describe('keyspace notification store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    store().forgetConn('a');
    vi.mocked(api.pubsubSubscribe).mockResolvedValue([]);
    vi.mocked(api.pubsubUnsubscribe).mockResolvedValue([]);
  });

  it('puts the default scope on the wire with one hold', async () => {
    await store().setListening('a', true);
    expect(api.pubsubSubscribe).toHaveBeenCalledWith('a', hold(BOTH));
    expect(on('a')).toBe(true);
    expect(wire('a')).toEqual([hold(BOTH)]);
  });

  it('replaces the whole-keyspace hold when databases are chosen', async () => {
    await store().setListening('a', true);
    await store().setDbs('a', [2]);
    expect(api.pubsubUnsubscribe).toHaveBeenCalledWith('a', hold(BOTH));
    expect(api.pubsubSubscribe).toHaveBeenLastCalledWith('a', hold('__keyevent@2__:*'));
    expect(wire('a')).toEqual([hold('__keyevent@2__:*')]);
  });

  it('listening to the other side is one more hold, not a replacement', async () => {
    await store().setListening('a', true);
    await store().toggleSource('a', 'keyspace');
    expect(api.pubsubUnsubscribe).not.toHaveBeenCalled();
    expect(wire('a')).toEqual([hold(BOTH), hold('__keyspace@*__:*')]);
    // The selected sides keep the order the configuration string spells them.
    expect(sources('a')).toEqual(['keyspace', 'keyevent']);
  });

  it('refuses to drop the last side', async () => {
    await store().toggleSource('a', 'keyevent');
    expect(sources('a')).toEqual(['keyevent']);
    expect(api.pubsubSubscribe).not.toHaveBeenCalled();
    expect(api.pubsubUnsubscribe).not.toHaveBeenCalled();
  });

  it('pausing takes every hold off the wire and keeps the scope', async () => {
    await store().setListening('a', true);
    await store().setDbs('a', [4]);
    vi.clearAllMocks();
    await store().setListening('a', false);
    expect(api.pubsubUnsubscribe).toHaveBeenCalledWith('a', hold('__keyevent@4__:*'));
    expect(wire('a')).toEqual([]);
    expect(on('a')).toBe(false);
    // The reader's scope is not part of a pause.
    expect(dbs('a')).toEqual([4]);
  });

  it('a scope changed while paused touches no wire', async () => {
    await store().setDbs('a', [1]);
    await store().toggleSource('a', 'keyspace');
    expect(dbs('a')).toEqual([1]);
    expect(sources('a')).toEqual(['keyspace', 'keyevent']);
    expect(api.pubsubSubscribe).not.toHaveBeenCalled();
    expect(api.pubsubUnsubscribe).not.toHaveBeenCalled();
  });

  it('broadening the scope back to every database drops the per-database holds', async () => {
    await store().setListening('a', true);
    await store().setDbs('a', [1]);
    await store().setDbs('a', null);
    expect(wire('a')).toEqual([hold(BOTH)]);
  });

  it('a database list emptied out holds nothing while the switch stays on', async () => {
    await store().setListening('a', true);
    await store().setDbs('a', []);
    expect(api.pubsubUnsubscribe).toHaveBeenCalledWith('a', hold(BOTH));
    expect(wire('a')).toEqual([]);
    // The reader emptied the scope, not the page: the switch is still on.
    expect(on('a')).toBe(true);
    expect(dbs('a')).toEqual([]);
    store().receive(event('__keyevent@0__:set', 'user:1'));
    expect(feed('a')).toHaveLength(0);
  });

  it('a refused hold leaves the switch off rather than promising rows', async () => {
    vi.mocked(api.pubsubSubscribe).mockRejectedValueOnce(new Error('limit exceeded'));
    await expect(store().setListening('a', true)).rejects.toThrow('limit exceeded');
    expect(on('a')).toBe(false);
    expect(wire('a')).toEqual([]);
  });

  it('a hold refused halfway releases the one that did go through', async () => {
    // A scope of two holds, the first accepted and the second refused.
    await store().setDbs('a', [0]);
    await store().toggleSource('a', 'keyspace');
    vi.mocked(api.pubsubSubscribe)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('limit exceeded'));
    await expect(store().setListening('a', true)).rejects.toThrow('limit exceeded');
    expect(on('a')).toBe(false);
    expect(wire('a')).toEqual([]);
    // Nothing stays on the wire, so the page keeps paying for no rows.
    expect(api.pubsubUnsubscribe).toHaveBeenCalledWith('a', hold('__keyspace@0__:*'));
  });

  it('buffers only what the page is showing', async () => {
    await store().setListening('a', true);
    await store().setDbs('a', [0]);
    store().receive(event('__keyevent@0__:set', 'user:1'));
    // Another database, and the other side, are not this page's rows.
    store().receive(event('__keyevent@3__:set', 'user:2'));
    store().receive(event('__keyspace@0__:user:3', 'del'));
    // A channel that is not a notification becomes no row at all.
    store().receive(event('news', 'hello'));
    expect(feed('a').map((row) => row.keyName)).toEqual(['user:1']);
    expect(feed('a')[0]).toMatchObject({ source: 'keyevent', db: 0, event: 'set' });
  });

  it('keeps a push in the order the socket gave it', async () => {
    await store().setListening('a', true);
    store().receive({
      id: 'a',
      messages: [
        { channel: '__keyevent@0__:set', payload: 'k1', fromPattern: true },
        // Dropped in the middle of the push: the rows around it keep their order.
        { channel: 'news', payload: 'hello', fromPattern: true },
        { channel: '__keyevent@0__:del', payload: 'k2', fromPattern: true },
      ],
    });
    expect(feed('a').map((row) => row.keyName)).toEqual(['k1', 'k2']);
  });

  it('asks for the chosen events by name, one hold each', async () => {
    await store().setPicked('a', ['set', 'del']);
    await store().setListening('a', true);
    expect(api.pubsubSubscribe).toHaveBeenCalledWith('a', hold('__keyevent@*__:set'));
    expect(api.pubsubSubscribe).toHaveBeenCalledWith('a', hold('__keyevent@*__:del'));
    // Held in the catalog's order rather than the order they were ticked in.
    expect(wire('a')).toEqual([hold('__keyevent@*__:del'), hold('__keyevent@*__:set')]);
  });

  it('drops what was not asked for on the side that cannot filter', async () => {
    await store().setListening('a', true);
    await store().toggleSource('a', 'keyspace');
    await store().setPicked('a', ['del']);
    // A keyspace channel is named after the key, so every event arrives on it.
    store().receive(event('__keyspace@0__:user:1', 'del'));
    store().receive(event('__keyspace@0__:user:2', 'set'));
    expect(feed('a').map((row) => row.keyName)).toEqual(['user:1']);
  });

  it('an event list emptied out holds nothing while the switch stays on', async () => {
    await store().setListening('a', true);
    await store().setPicked('a', []);
    expect(wire('a')).toEqual([]);
    expect(on('a')).toBe(true);
    store().receive(event('__keyevent@0__:set', 'user:1'));
    expect(feed('a')).toHaveLength(0);
  });

  it('folds a list covering every name back into no narrowing', async () => {
    await store().setPicked('a', NOTIFY_EVENT_NAMES);
    expect(store().picked.a).toBeNull();
  });

  it('keeps only the newest rows when the ceiling is lowered', async () => {
    await store().setListening('a', true);
    for (let index = 0; index < 5; index += 1) {
      store().receive(event('__keyevent@0__:set', `k${index}`));
    }
    store().setLimit('a', 2);
    expect(feed('a').map((row) => row.keyName)).toEqual(['k3', 'k4']);
  });

  it('reports how many rows the ceiling let go', async () => {
    await store().setListening('a', true);
    store().setLimit('a', 2);
    for (let index = 0; index < 5; index += 1) {
      store().receive(event('__keyevent@0__:set', `k${index}`));
    }
    expect(feed('a').map((row) => row.keyName)).toEqual(['k3', 'k4']);
    expect(store().dropped.a).toBe(3);
  });

  it('does not count rows a lowered ceiling took off the screen', async () => {
    await store().setListening('a', true);
    for (let index = 0; index < 5; index += 1) {
      store().receive(event('__keyevent@0__:set', `k${index}`));
    }
    store().setLimit('a', 2);
    // The reader asked for fewer rows; the stream itself discarded nothing.
    expect(store().dropped.a ?? 0).toBe(0);
  });

  it('keeps the figure when the feed is emptied, and drops it with the session', async () => {
    await store().setListening('a', true);
    store().setLimit('a', 1);
    store().receive(event('__keyevent@0__:set', 'k0'));
    store().receive(event('__keyevent@0__:set', 'k1'));
    expect(store().dropped.a).toBe(1);
    store().clearFeed('a');
    expect(store().dropped.a).toBe(1);
    store().goIdle('a');
    expect(store().dropped.a).toBe(0);
    store().forgetConn('a');
    expect(store().dropped.a).toBeUndefined();
  });

  it('holds a typed ceiling between one row and the field maximum', () => {
    store().setLimit('a', 0);
    expect(store().limits.a).toBe(1);
    store().setLimit('a', EVENT_LIMIT_MAX + 1);
    expect(store().limits.a).toBe(EVENT_LIMIT_MAX);
  });

  it('drops rows while paused', () => {
    store().receive(event('__keyevent@0__:set', 'user:1'));
    expect(feed('a')).toHaveLength(0);
  });

  it('a dead socket pauses the page and empties what it held', async () => {
    await store().setListening('a', true);
    store().goSilent({ id: 'a', subscriptions: [], reason: 'closed' });
    expect(on('a')).toBe(false);
    expect(wire('a')).toEqual([]);
    await store().setListening('a', true);
    expect(wire('a')).toEqual([hold(BOTH)]);
  });

  it('reads the setting and writes one that carries the scope', async () => {
    vi.mocked(api.consoleExec).mockResolvedValueOnce({
      elapsedMs: 1,
      value: {
        kind: 'array',
        value: [
          { kind: 'string', value: 'notify-keyspace-events' },
          { kind: 'string', value: 'A' },
        ],
      },
    });
    await store().readConfig('a', 0);
    expect(config('a')).toEqual({ flags: 'A', error: null, loaded: true });

    vi.mocked(api.consoleExec).mockResolvedValueOnce({
      elapsedMs: 1,
      value: { kind: 'status', value: 'OK' },
    });
    await store().enable('a', 0);
    expect(api.consoleExec).toHaveBeenLastCalledWith(
      'a',
      0,
      'CONFIG SET notify-keyspace-events "AE"',
    );
    expect(config('a')).toEqual({ flags: 'AE', error: null, loaded: true });
  });

  it('records a refused read instead of pretending the setting is empty', async () => {
    vi.mocked(api.consoleExec).mockRejectedValueOnce(new Error('NOPERM this user'));
    await store().readConfig('a', 0);
    expect(config('a')).toEqual({
      flags: null,
      error: 'NOPERM this user',
      loaded: true,
    });
  });

  it('keeps the scope when the session ends and clears what lived on it', async () => {
    await store().setListening('a', true);
    await store().setDbs('a', [2]);
    await store().setPicked('a', ['set']);
    store().setLimit('a', 900);
    store().goIdle('a');
    // The four decisions are the reader's, and outlive the socket.
    expect(dbs('a')).toEqual([2]);
    expect(store().picked.a).toEqual(['set']);
    expect(store().limits.a).toBe(900);
    expect(sources('a')).toEqual(DEFAULT_SOURCES);
    // What described the socket does not.
    expect(on('a')).toBe(false);
    expect(wire('a')).toEqual([]);
    expect(config('a')).toEqual({ flags: null, error: null, loaded: false });
  });

  it('forgets everything a closed connection held', async () => {
    await store().setListening('a', true);
    store().receive(event('__keyevent@0__:set', 'user:1'));
    store().forgetConn('a');
    expect(store().listening.a).toBeUndefined();
    expect(store().events.a).toBeUndefined();
    expect(store().onWire.a).toBeUndefined();
    expect(store().sources.a).toBeUndefined();
    expect(store().dbs.a).toBeUndefined();
    expect(store().picked.a).toBeUndefined();
    expect(store().limits.a).toBeUndefined();
  });
});

describe('frame batching', () => {
  const frames: ((time: number) => void)[] = [];

  beforeEach(() => {
    store().forgetConn('a');
    frames.length = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => {
      frames.push(callback);
      return frames.length;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gathers a burst into the one commit the frame shows', async () => {
    await store().setListening('a', true);
    let commits = 0;
    const stop = useKeyspaceNotifyStore.subscribe(() => {
      commits += 1;
    });
    store().receive(event('__keyevent@0__:set', 'k0'));
    store().receive(event('__keyevent@0__:set', 'k1'));
    // Two pushes, one frame: the grid has nothing to redraw until it runs.
    expect(frames).toHaveLength(1);
    expect(feed('a')).toHaveLength(0);
    frames.shift()?.(0);
    expect(commits).toBe(1);
    expect(feed('a').map((row) => row.keyName)).toEqual(['k0', 'k1']);
    stop();
  });

  it('drops what was queued before the feed was emptied', async () => {
    await store().setListening('a', true);
    store().receive(event('__keyevent@0__:set', 'k0'));
    store().clearFeed('a');
    frames.shift()?.(0);
    expect(feed('a')).toHaveLength(0);
  });

  it('counts what the queue let go of before its frame came', async () => {
    await store().setListening('a', true);
    store().setLimit('a', 2);
    for (let index = 0; index < 5; index += 1) {
      store().receive(event('__keyevent@0__:set', `k${index}`));
    }
    expect(store().dropped.a ?? 0).toBe(0);
    frames.shift()?.(0);
    expect(feed('a').map((row) => row.keyName)).toEqual(['k3', 'k4']);
    expect(store().dropped.a).toBe(3);
  });
});

describe('event buffer', () => {
  it('keeps the newest tail once the buffer is full', () => {
    let rows = EMPTY_EVENTS;
    for (let index = 0; index < EVENT_LIMIT + 5; index += 1) {
      rows = appendEvent(rows, {
        key: index,
        at: index,
        source: 'keyevent',
        db: 0,
        event: 'set',
        keyName: `k${index}`,
        channel: '__keyevent@0__:set',
      });
    }
    expect(rows).toHaveLength(EVENT_LIMIT);
    expect(rows[0]?.keyName).toBe('k5');
    expect(rows[rows.length - 1]?.keyName).toBe(`k${EVENT_LIMIT + 4}`);
  });
});
