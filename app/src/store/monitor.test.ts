import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import { BUFFER_LIMIT, MONITOR_LIMIT_MAX, type MonitorRow } from '../lib/monitor';
import type { MonitorBatch, MonitorLine } from '../lib/types';
import { EMPTY_ROWS, appendRows, useMonitorStore } from './monitor';

vi.mock('../lib/ipc', () => ({
  api: {
    monitorStart: vi.fn(),
    monitorPause: vi.fn(),
    monitorResume: vi.fn(),
    monitorStop: vi.fn(),
    monitorRunning: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

function line(atUs: number, patch: Partial<MonitorLine> = {}): MonitorLine {
  return {
    atUs,
    db: 0,
    client: '127.0.0.1:60193',
    command: 'GET',
    argsPreview: 'probe:1',
    argsQuoted: '"probe:1"',
    argCount: 1,
    ...patch,
  };
}

function batch(lines: MonitorLine[], dropped = 0): MonitorBatch {
  return { lines, dropped };
}

const feed = (id: string) => useMonitorStore.getState().feeds[id];
const rows = (id: string) => feed(id)?.rows ?? EMPTY_ROWS;

function row(key: number, atUs: number): MonitorRow {
  return { ...line(atUs), key, gapUs: null };
}

describe('buffer', () => {
  it('keeps lines oldest first', () => {
    const held = appendRows(appendRows(EMPTY_ROWS, [row(1, 1_000)]), [row(2, 2_000)]);
    expect(held.map((item) => item.key)).toEqual([1, 2]);
  });

  it('drops the head once the tail is full', () => {
    const held = Array.from({ length: BUFFER_LIMIT }, (_unused, index) =>
      row(index, index * 1_000),
    );
    const next = appendRows(held, [row(BUFFER_LIMIT, 0), row(BUFFER_LIMIT + 1, 0)]);
    expect(next).toHaveLength(BUFFER_LIMIT);
    expect(next[0]?.key).toBe(2);
    expect(next[next.length - 1]?.key).toBe(BUFFER_LIMIT + 1);
  });

  it('hands the same array back for an empty push, so a quiet moment costs no render', () => {
    const held = [row(1, 1_000)];
    expect(appendRows(held, [])).toBe(held);
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  useMonitorStore.setState({ feeds: {}, limits: {}, probed: {} });
});

describe('starting and stopping', () => {
  it('marks the feed running and starts its discarded count from zero', async () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)], 9));
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    await useMonitorStore.getState().start('a');
    expect(feed('a').running).toBe(true);
    expect(rows('a')).toEqual([]);
    expect(feed('a').dropped).toBe(0);
  });

  it('reports a socket it could not open instead of leaving a running flag up', async () => {
    vi.mocked(api.monitorStart).mockRejectedValue(new Error('MONITOR is disabled'));
    await expect(useMonitorStore.getState().start('a')).rejects.toBeTruthy();
    expect(feed('a').running).toBe(false);
    expect(feed('a').error?.message).toBe('MONITOR is disabled');
  });

  it('closes the socket and keeps the transcript that was already read', async () => {
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    vi.mocked(api.monitorStop).mockResolvedValue(true);
    await useMonitorStore.getState().start('a');
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000)]));
    await useMonitorStore.getState().stop('a');
    expect(feed('a').running).toBe(false);
    expect(rows('a')).toHaveLength(2);
  });
});

describe('pushed batches', () => {
  it('joins the first line of a push onto the tail of the feed', async () => {
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    await useMonitorStore.getState().start('a');
    useMonitorStore.getState().receive('a', batch([line(1_000_000), line(1_000_084)]));
    useMonitorStore.getState().receive('a', batch([line(1_000_100)]));
    const held = rows('a');
    expect(held.map((item) => item.gapUs)).toEqual([null, 84, 16]);
  });

  it('carries the reader\'s cumulative count of what it let go', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)], 37));
    expect(feed('a').dropped).toBe(37);
    // A push with nothing in it still tells the feed the count moved.
    useMonitorStore.getState().receive('a', batch([], 41));
    expect(rows('a')).toHaveLength(1);
    expect(feed('a').dropped).toBe(41);
  });

  it('numbers rows so no two of them can collide, whatever the server stamped', async () => {
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    await useMonitorStore.getState().start('a');
    useMonitorStore.getState().receive('a', batch([line(5), line(5)]));
    expect(new Set(rows('a').map((item) => item.key)).size).toBe(2);
  });
});

describe('pausing', () => {
  it('holds the feed while the socket keeps reading, and gives it back', async () => {
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    vi.mocked(api.monitorPause).mockResolvedValue(true);
    vi.mocked(api.monitorResume).mockResolvedValue(true);
    await useMonitorStore.getState().start('a');
    await useMonitorStore.getState().pause('a');
    expect(feed('a').paused).toBe(true);
    expect(feed('a').running).toBe(true);
    await useMonitorStore.getState().resume('a');
    expect(feed('a').paused).toBe(false);
  });

  it('flips the flag before the call lands, so a line mid-flight is judged as asked', async () => {
    let release: () => void = () => undefined;
    vi.mocked(api.monitorPause).mockImplementation(
      () => new Promise<boolean>((resolve) => {
        release = () => resolve(true);
      }),
    );
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    await useMonitorStore.getState().start('a');
    const pending = useMonitorStore.getState().pause('a');
    expect(feed('a').paused).toBe(true);
    release();
    await pending;
    expect(vi.mocked(api.monitorPause)).toHaveBeenCalledOnce();
  });
});

describe('a socket that went silent', () => {
  it('freezes the feed where it stands and says why', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)]));
    useMonitorStore.getState().goFrozen({ id: 'a', reason: 'connection closed', dropped: 12 });
    expect(feed('a').running).toBe(false);
    expect(feed('a').reason).toBe('connection closed');
    expect(feed('a').dropped).toBe(12);
    expect(rows('a')).toHaveLength(1);
  });

  it('records the reason even for a feed this client has never seen', () => {
    useMonitorStore.getState().goFrozen({ id: 'a', reason: 'connection closed', dropped: 0 });
    expect(feed('a').running).toBe(false);
    expect(feed('a').reason).toBe('connection closed');
  });

  it('keeps locally trimmed lines when the closing event carries no reader count', () => {
    useMonitorStore.getState().setLimit('a', 2);
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000), line(3_000)]));
    expect(feed('a').trimmed).toBe(1);
    useMonitorStore.getState().goFrozen({ id: 'a', reason: 'connection closed', dropped: 0 });
    expect(feed('a').dropped).toBe(1);
    expect(feed('a').trimmed).toBe(1);
  });

  it('never walks the reader count backwards when a smaller closing figure arrives', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)], 20));
    useMonitorStore.getState().goFrozen({ id: 'a', reason: 'connection closed', dropped: 4 });
    expect(feed('a').dropped).toBe(20);
  });
});

describe('clearing and forgetting', () => {
  it('empties the transcript without un-reporting what the socket discarded', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)], 8));
    useMonitorStore.getState().clear('a');
    expect(rows('a')).toEqual([]);
    expect(feed('a').dropped).toBe(8);
  });

  it('keeps the lines when a session ends, and loses all when the connection does', async () => {
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    await useMonitorStore.getState().start('a');
    useMonitorStore.getState().receive('a', batch([line(1_000)]));
    useMonitorStore.getState().goIdle('a');
    expect(feed('a').running).toBe(false);
    expect(rows('a')).toHaveLength(1);
    useMonitorStore.getState().forgetConn('a');
    expect(feed('a')).toBeUndefined();
    expect(useMonitorStore.getState().limits.a).toBeUndefined();
  });
});

describe('the kept figure', () => {
  it('drops what the buffer is already over when the figure is lowered', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000), line(3_000)]));
    useMonitorStore.getState().setLimit('a', 2);
    expect(rows('a').map((item) => item.atUs)).toEqual([2_000, 3_000]);
    expect(useMonitorStore.getState().limits.a).toBe(2);
  });

  it('keeps the newest lines when one batch overruns the figure', () => {
    useMonitorStore.getState().setLimit('a', 2);
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000), line(3_000)]));
    expect(rows('a').map((item) => item.atUs)).toEqual([2_000, 3_000]);
  });

  it('holds a typed figure to the bound, and a nonsense one to the default', () => {
    useMonitorStore.getState().setLimit('a', 500_000);
    expect(useMonitorStore.getState().limits.a).toBe(MONITOR_LIMIT_MAX);
    useMonitorStore.getState().setLimit('a', 0);
    expect(useMonitorStore.getState().limits.a).toBe(1);
    useMonitorStore.getState().setLimit('a', Number.NaN);
    expect(useMonitorStore.getState().limits.a).toBe(BUFFER_LIMIT);
  });
});

describe('reopening the panel', () => {
  it('asks the backend what it is looking at, once', async () => {
    vi.mocked(api.monitorRunning).mockResolvedValue(true);
    await useMonitorStore.getState().sync('a');
    await useMonitorStore.getState().sync('a');
    expect(vi.mocked(api.monitorRunning)).toHaveBeenCalledOnce();
    expect(feed('a').running).toBe(true);
  });

  it('does not ask again after it has already opened a socket of its own', async () => {
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    vi.mocked(api.monitorRunning).mockResolvedValue(false);
    await useMonitorStore.getState().start('a');
    await useMonitorStore.getState().sync('a');
    expect(vi.mocked(api.monitorRunning)).not.toHaveBeenCalled();
    expect(feed('a').running).toBe(true);
  });
});

describe('frame batching', () => {
  const frames: FrameRequestCallback[] = [];

  /** The frame the interface would paint: every push waiting on it lands now. */
  function paint(): void {
    for (const callback of frames.splice(0)) {
      callback(0);
    }
  }

  beforeEach(() => {
    frames.length = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
  });

  afterEach(() => {
    // A frame still owed here would otherwise be handed to the next test.
    paint();
    vi.unstubAllGlobals();
  });

  it('holds a push until the frame that shows it', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)]));
    expect(rows('a')).toHaveLength(0);
    paint();
    expect(rows('a').map((item) => item.atUs)).toEqual([1_000]);
  });

  it('gathers every push of one frame into a single commit', () => {
    const commits: number[] = [];
    const stop = useMonitorStore.subscribe((state) => {
      commits.push(state.feeds.a?.rows.length ?? 0);
    });
    useMonitorStore.getState().receive('a', batch([line(1_000), line(1_084)]));
    useMonitorStore.getState().receive('a', batch([line(1_100), line(1_116)]));
    paint();
    stop();
    expect(commits).toEqual([4]);
    expect(rows('a').map((item) => item.gapUs)).toEqual([null, 84, 16, 16]);
  });

  it('numbers merged pushes as one run, whatever the server stamped', () => {
    useMonitorStore.getState().receive('a', batch([line(5), line(5)]));
    useMonitorStore.getState().receive('a', batch([line(5)]));
    paint();
    expect(new Set(rows('a').map((item) => item.key)).size).toBe(3);
  });

  it('reports the dropped figure the newest push carried', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)], 12));
    useMonitorStore.getState().receive('a', batch([], 30));
    // Nothing has been committed yet, so there is no figure on screen to move.
    expect(feed('a')).toBeUndefined();
    paint();
    expect(feed('a').dropped).toBe(30);
    expect(rows('a')).toHaveLength(1);
  });

  it('counts the rows the buffer trims as dropped, like the keyspace page', () => {
    useMonitorStore.getState().setLimit('a', 2);
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000), line(3_000)]));
    paint();
    expect(rows('a').map((item) => item.atUs)).toEqual([2_000, 3_000]);
    expect(feed('a').trimmed).toBe(1);
    expect(feed('a').dropped).toBe(1);
  });

  it('adds the buffer trims of later frames onto the same figure', () => {
    useMonitorStore.getState().setLimit('a', 2);
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000), line(3_000)]));
    paint();
    useMonitorStore.getState().receive('a', batch([line(4_000), line(5_000), line(6_000)]));
    paint();
    expect(rows('a').map((item) => item.atUs)).toEqual([5_000, 6_000]);
    expect(feed('a').trimmed).toBe(4);
    expect(feed('a').dropped).toBe(4);
  });

  it('reports reader drops and local trims as one figure', () => {
    useMonitorStore.getState().setLimit('a', 2);
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000), line(3_000)], 7));
    paint();
    expect(feed('a').backendDropped).toBe(7);
    expect(feed('a').trimmed).toBe(1);
    expect(feed('a').dropped).toBe(8);
  });

  it('keeps the newest lines when a frame overruns the figure', () => {
    useMonitorStore.getState().setLimit('a', 2);
    useMonitorStore.getState().receive('a', batch([line(1_000), line(2_000), line(3_000)]));
    paint();
    expect(rows('a').map((item) => item.atUs)).toEqual([2_000, 3_000]);
  });

  it('drops what was queued when the transcript is cleared', () => {
    useMonitorStore.getState().receive('a', batch([line(1_000)]));
    useMonitorStore.getState().clear('a');
    paint();
    expect(rows('a')).toEqual([]);
  });

  it('puts the lines already read on screen when the session ends', async () => {
    vi.mocked(api.monitorStart).mockResolvedValue(undefined);
    await useMonitorStore.getState().start('a');
    useMonitorStore.getState().receive('a', batch([line(1_000)]));
    useMonitorStore.getState().goIdle('a');
    expect(feed('a').running).toBe(false);
    expect(rows('a')).toHaveLength(1);
  });
});
