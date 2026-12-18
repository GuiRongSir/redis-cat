import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type { PubSubSubscription } from '../lib/types';
import {
  MESSAGE_LIMIT,
  MESSAGE_LIMIT_MAX,
  EMPTY_ROWS,
  EMPTY_SUBSCRIPTIONS,
  appendRows,
  sameSubscription,
  usePubSubStore,
  withoutSubscription,
  type PubSubMessageRow,
} from './pubsub';

vi.mock('../lib/ipc', () => ({
  api: {
    pubsubSubscribe: vi.fn(),
    pubsubUnsubscribe: vi.fn(),
    pubsubSubscriptions: vi.fn(),
    pubsubPublish: vi.fn(),
    pubsubOverview: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

const channel = (name: string): PubSubSubscription => ({ name, pattern: false });
const pattern = (name: string): PubSubSubscription => ({ name, pattern: true });

const rail = (id: string) => usePubSubStore.getState().wanted[id] ?? EMPTY_SUBSCRIPTIONS;
const feed = (id: string) => usePubSubStore.getState().messages[id] ?? EMPTY_ROWS;
const on = (id: string) => Boolean(usePubSubStore.getState().listening[id]);

function row(at: number, payload: string): PubSubMessageRow {
  return { key: at, at, channel: 'news', payload, fromPattern: false };
}

describe('subscription identity', () => {
  it('tells an exact channel apart from a pattern of the same name', () => {
    expect(sameSubscription(channel('news'), pattern('news'))).toBe(false);
    expect(sameSubscription(channel('news'), channel('news'))).toBe(true);
  });

  it('removes only the hold that was asked for', () => {
    const left = withoutSubscription([channel('news'), pattern('news.*')], channel('news'));
    expect(left).toEqual([pattern('news.*')]);
    // Dropping what is not held leaves the list alone rather than emptying it.
    expect(withoutSubscription(left, channel('alerts'))).toEqual(left);
  });
});

describe('feed buffer', () => {
  it('keeps rows newest last', () => {
    const rows = appendRows(appendRows(EMPTY_ROWS, row(1, 'a')), row(2, 'b'));
    expect(rows.map((item) => item.payload)).toEqual(['a', 'b']);
  });

  it('drops the oldest once the buffer is full', () => {
    let rows: PubSubMessageRow[] = [];
    for (let index = 0; index < MESSAGE_LIMIT + 10; index += 1) {
      rows = appendRows(rows, row(index, `m${index}`));
    }
    expect(rows).toHaveLength(MESSAGE_LIMIT);
    expect(rows[0]?.payload).toBe('m10');
    expect(rows[rows.length - 1]?.payload).toBe(`m${MESSAGE_LIMIT + 9}`);
  });

  it('keeps the tail a reader asks for instead of the default one', () => {
    let rows: PubSubMessageRow[] = [];
    for (let index = 0; index < 12; index += 1) {
      rows = appendRows(rows, row(index, `m${index}`), 10);
    }
    expect(rows).toHaveLength(10);
    expect(rows[0]?.payload).toBe('m2');
  });
});

describe('pubsub store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePubSubStore.setState({
      wanted: {},
      listening: {},
      messages: {},
      limits: {},
      overviews: {},
    });
  });

  const hear = (id: string, payload: string) =>
    usePubSubStore
      .getState()
      .receive({ id, messages: [{ channel: 'news', payload, fromPattern: false }] });

  it('starts stopped: nothing is heard before the switch is thrown', () => {
    hear('a', 'dropped');
    expect(feed('a')).toHaveLength(0);
    expect(on('a')).toBe(false);
  });

  it('adopts the server list as the rail and reads the switch off it', async () => {
    vi.mocked(api.pubsubSubscriptions).mockResolvedValue([
      channel('news'),
      channel('news'),
      pattern('alerts.*'),
    ]);
    await usePubSubStore.getState().sync('a');
    expect(rail('a')).toEqual([channel('news'), pattern('alerts.*')]);
    expect(on('a')).toBe(true);
  });

  it('starts stopped when the server is holding nothing', async () => {
    vi.mocked(api.pubsubSubscriptions).mockResolvedValue([]);
    await usePubSubStore.getState().sync('a');
    expect(rail('a')).toEqual([]);
    expect(on('a')).toBe(false);
  });

  // Once the rail is this client's, a reload must not rewrite it: the channels
  // it remembers while stopped are not something the server can hand back.
  it('leaves the rail alone once it owns it', async () => {
    vi.mocked(api.pubsubSubscriptions).mockResolvedValue([channel('server')]);
    await usePubSubStore.getState().sync('a');
    usePubSubStore.setState({ wanted: { a: [channel('kept')] }, listening: { a: false } });
    await usePubSubStore.getState().sync('a');
    expect(rail('a')).toEqual([channel('kept')]);
    expect(api.pubsubSubscriptions).toHaveBeenCalledTimes(1);
  });

  it('remembers a channel without touching the wire while stopped', async () => {
    await usePubSubStore.getState().hold('a', channel('news'));
    expect(rail('a')).toEqual([channel('news')]);
    expect(api.pubsubSubscribe).not.toHaveBeenCalled();
  });

  it('subscribes a channel the moment it is added to a live connection', async () => {
    usePubSubStore.setState({ listening: { a: true } });
    vi.mocked(api.pubsubSubscribe).mockResolvedValue([channel('news')]);
    await usePubSubStore.getState().hold('a', channel('news'));
    expect(api.pubsubSubscribe).toHaveBeenCalledWith('a', channel('news'));
    expect(rail('a')).toEqual([channel('news')]);
  });

  it('keeps an exact channel and a pattern of the same name as two holds', async () => {
    usePubSubStore.setState({ listening: { a: true } });
    vi.mocked(api.pubsubSubscribe).mockResolvedValue([]);
    await usePubSubStore.getState().hold('a', channel('news'));
    await usePubSubStore.getState().hold('a', pattern('news'));
    await usePubSubStore.getState().hold('a', channel('news'));
    expect(rail('a')).toEqual([channel('news'), pattern('news')]);
    expect(api.pubsubSubscribe).toHaveBeenCalledTimes(2);
  });

  it('forgets a channel the server refused to take', async () => {
    usePubSubStore.setState({ listening: { a: true } });
    vi.mocked(api.pubsubSubscribe).mockRejectedValue(new Error('too many subscriptions'));
    await expect(usePubSubStore.getState().hold('a', channel('news'))).rejects.toThrow();
    expect(rail('a')).toEqual([]);
  });

  it('removes a remembered channel without touching the wire while stopped', async () => {
    usePubSubStore.setState({ wanted: { a: [channel('news'), pattern('alerts.*')] } });
    await usePubSubStore.getState().release('a', channel('news'));
    expect(rail('a')).toEqual([pattern('alerts.*')]);
    expect(api.pubsubUnsubscribe).not.toHaveBeenCalled();
  });

  it('restores the rail when the server refuses to drop a channel', async () => {
    usePubSubStore.setState({
      wanted: { a: [channel('news')] },
      listening: { a: true },
    });
    vi.mocked(api.pubsubUnsubscribe).mockRejectedValue(new Error('no such subscription'));
    await expect(usePubSubStore.getState().release('a', channel('news'))).rejects.toThrow();
    expect(rail('a')).toEqual([channel('news')]);
  });

  it('puts every remembered channel on the wire when the switch is thrown', async () => {
    usePubSubStore.setState({ wanted: { a: [channel('news'), pattern('alerts.*')] } });
    vi.mocked(api.pubsubSubscribe).mockResolvedValue([]);
    await usePubSubStore.getState().setListening('a', true);
    expect(api.pubsubSubscribe).toHaveBeenNthCalledWith(1, 'a', channel('news'));
    expect(api.pubsubSubscribe).toHaveBeenNthCalledWith(2, 'a', pattern('alerts.*'));
    expect(on('a')).toBe(true);
    expect(rail('a')).toHaveLength(2);
  });

  it('takes them all off the wire and keeps the rail when it is thrown back', async () => {
    usePubSubStore.setState({
      wanted: { a: [channel('news'), pattern('alerts.*')] },
      listening: { a: true },
    });
    vi.mocked(api.pubsubUnsubscribe).mockResolvedValue([]);
    await usePubSubStore.getState().setListening('a', false);
    expect(api.pubsubUnsubscribe).toHaveBeenCalledTimes(2);
    expect(rail('a')).toHaveLength(2);
    expect(on('a')).toBe(false);
  });

  it('falls back to stopped when the wire refuses half the list', async () => {
    usePubSubStore.setState({ wanted: { a: [channel('news'), pattern('alerts.*')] } });
    vi.mocked(api.pubsubSubscribe)
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('connection refused'));
    await expect(usePubSubStore.getState().setListening('a', true)).rejects.toThrow();
    // Nothing is trusted to be on the wire, so the rail stays put and the
    // reader can throw the switch again to retry what did not take.
    expect(on('a')).toBe(false);
    expect(rail('a')).toHaveLength(2);
  });

  it('buffers messages while listening and ignores them once stopped', async () => {
    usePubSubStore.setState({ listening: { a: true } });
    hear('a', 'hi');
    expect(feed('a').map((item) => item.payload)).toEqual(['hi']);

    usePubSubStore.setState({ listening: { a: false } });
    hear('a', 'dropped');
    expect(feed('a')).toHaveLength(1);

    usePubSubStore.setState({ listening: { a: true } });
    usePubSubStore
      .getState()
      .receive({
        id: 'a',
        messages: [{ channel: 'news', payload: 'again', fromPattern: true }],
      });
    expect(feed('a').map((item) => item.payload)).toEqual(['hi', 'again']);
  });

  it('appends a push in the order the socket gave it', () => {
    usePubSubStore.setState({ listening: { a: true } });
    usePubSubStore.getState().receive({
      id: 'a',
      messages: [
        { channel: 'news', payload: 'one', fromPattern: false },
        { channel: 'news', payload: 'two', fromPattern: true },
      ],
    });
    expect(feed('a').map((item) => item.payload)).toEqual(['one', 'two']);
  });

  it('routes an event to its own connection only', () => {
    usePubSubStore.setState({ listening: { b: true } });
    usePubSubStore.getState().receive({
      id: 'b',
      messages: [{ channel: 'other', payload: 'x', fromPattern: false }],
    });
    expect(feed('a')).toHaveLength(0);
    expect(feed('b')).toHaveLength(1);
  });

  it('stops a dead socket at the rail it remembered and at the transcript it holds', () => {
    usePubSubStore.setState({
      wanted: { a: [channel('news')] },
      listening: { a: true },
      messages: { a: [row(1, 'kept')] },
    });
    usePubSubStore
      .getState()
      .goSilent({ id: 'a', subscriptions: [channel('news')], reason: 'gone' });
    expect(rail('a')).toEqual([channel('news')]);
    expect(on('a')).toBe(false);
    expect(feed('a')).toHaveLength(1);
  });

  it('removes the rows the reader picked and leaves the rest of the transcript', () => {
    usePubSubStore.setState({ messages: { a: [row(1, 'x'), row(2, 'y'), row(3, 'z')] } });
    usePubSubStore.getState().removeRows('a', ['2']);
    expect(feed('a').map((item) => item.payload)).toEqual(['x', 'z']);
    // An id the buffer no longer holds — a row the cap already dropped — is not
    // an error and must not empty anything.
    usePubSubStore.getState().removeRows('a', ['99']);
    expect(feed('a').map((item) => item.payload)).toEqual(['x', 'z']);
  });

  it('forgets everything for a connection that closed', () => {
    usePubSubStore.setState({
      wanted: { a: [channel('news')], b: [channel('other')] },
      listening: { a: true },
      messages: { a: [row(1, 'x')], b: [row(2, 'y')] },
      limits: { a: 20 },
    });
    usePubSubStore.getState().forgetConn('a');
    expect(usePubSubStore.getState().wanted.a).toBeUndefined();
    expect(usePubSubStore.getState().listening.a).toBeUndefined();
    expect(usePubSubStore.getState().messages.a).toBeUndefined();
    expect(usePubSubStore.getState().limits.a).toBeUndefined();
    expect(rail('b')).toEqual([channel('other')]);
  });

  it('trims the tail when the kept figure is lowered, and holds a typed one to the bound', () => {
    usePubSubStore.setState({ messages: { a: [row(1, 'x'), row(2, 'y'), row(3, 'z')] } });
    usePubSubStore.getState().setLimit('a', 2);
    expect(feed('a').map((item) => item.payload)).toEqual(['y', 'z']);
    expect(usePubSubStore.getState().limits.a).toBe(2);

    usePubSubStore.getState().setLimit('a', 500_000);
    expect(usePubSubStore.getState().limits.a).toBe(MESSAGE_LIMIT_MAX);

    usePubSubStore.getState().setLimit('a', Number.NaN);
    expect(usePubSubStore.getState().limits.a).toBe(MESSAGE_LIMIT);
  });

  it('keeps only the figure a connection was given when the next message arrives', () => {
    usePubSubStore.setState({ listening: { a: true }, limits: { a: 2 } });
    hear('a', 'x');
    hear('a', 'y');
    hear('a', 'z');
    expect(feed('a').map((item) => item.payload)).toEqual(['y', 'z']);
  });
});

describe('frame batching', () => {
  const frames: ((time: number) => void)[] = [];

  beforeEach(() => {
    usePubSubStore.setState({
      wanted: {},
      listening: {},
      messages: {},
      limits: {},
      overviews: {},
    });
    frames.length = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: (time: number) => void) => {
      frames.push(callback);
      return frames.length;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('gathers a burst into the one commit the frame shows', () => {
    usePubSubStore.setState({ listening: { a: true } });
    let commits = 0;
    const stop = usePubSubStore.subscribe(() => {
      commits += 1;
    });
    usePubSubStore
      .getState()
      .receive({ id: 'a', messages: [{ channel: 'news', payload: 'x', fromPattern: false }] });
    usePubSubStore
      .getState()
      .receive({ id: 'a', messages: [{ channel: 'news', payload: 'y', fromPattern: false }] });
    // Two pushes, one frame: the grid has nothing to redraw until it runs.
    expect(frames).toHaveLength(1);
    expect(feed('a')).toHaveLength(0);
    frames.shift()?.(0);
    expect(commits).toBe(1);
    expect(feed('a').map((item) => item.payload)).toEqual(['x', 'y']);
    stop();
  });

  it('drops what was queued before the feed was emptied', () => {
    usePubSubStore.setState({ listening: { a: true } });
    usePubSubStore
      .getState()
      .receive({ id: 'a', messages: [{ channel: 'news', payload: 'x', fromPattern: false }] });
    usePubSubStore.getState().clearFeed('a');
    frames.shift()?.(0);
    expect(feed('a')).toHaveLength(0);
  });
});
