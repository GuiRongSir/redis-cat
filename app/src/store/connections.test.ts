import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConnectionProfile, ConnectionRuntime } from '../lib/types';
import { api } from '../lib/ipc';
import { emptyProfile } from '../lib/types';
import { useConnectionStore } from './connections';
import { useKeyspaceStore } from './keyspace';
import { useWorkspaceStore } from './workspace';

vi.mock('../lib/ipc', () => ({
  api: {
    appInfo: vi.fn(),
    listConnections: vi.fn(),
    saveConnection: vi.fn(),
    deleteConnection: vi.fn(),
    testConnection: vi.fn(),
    connect: vi.fn(),
    disconnect: vi.fn(),
    connectionStatus: vi.fn(),
    activeConnections: vi.fn(),
    keyspaceScan: vi.fn(),
    keyspaceCancel: vi.fn(),
    keyspaceStatus: vi.fn(),
    keyspaceList: vi.fn(),
    keyspaceTree: vi.fn(),
  },
  toIpcError: (error: unknown) => {
    const candidate = error as { code?: string; message?: string };
    return {
      code: candidate?.code ?? 'internal',
      message: candidate?.message ?? String(error),
      detail: null,
      retryable: false,
    };
  },
  isIpcError: () => false,
}));

function profileFixture(id: string, db: number): ConnectionProfile {
  return { ...emptyProfile(), id, name: id.toUpperCase(), db };
}

function runtimeFixture(id: string): ConnectionRuntime {
  return {
    id,
    status: 'connected',
    serverVersion: '7.2.4',
    mode: 'standalone',
    role: 'master',
    databases: 16,
    latencyMs: 3,
    capabilities: {
      redisVersion: '7.2.4',
      hasJson: false,
      hasSearch: false,
      hasTimeseries: false,
      hasBloom: false,
      supportsScanType: false,
      supportsClientKillId: false,
      supportsShardedPubsub: false,
    },
    lastError: null,
  };
}

describe('connection store sessions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useConnectionStore.setState({
      profiles: [],
      runtimes: {},
      loading: false,
      error: null,
      passwordPromptId: null,
      connectErrors: {},
    });
    useKeyspaceStore.setState({ conns: {}, dbs: {} });
    useWorkspaceStore.setState({ tabIds: [], activeId: null });
  });

  it('connect stores the runtime and seeds the keyspace entry', async () => {
    useConnectionStore.setState({ profiles: [profileFixture('a', 4)] });
    vi.mocked(api.connect).mockResolvedValue(runtimeFixture('a'));

    const runtime = await useConnectionStore.getState().connect('a');

    expect(api.connect).toHaveBeenCalledWith('a', undefined, undefined);
    expect(useConnectionStore.getState().runtimes.a).toEqual(runtime);
    expect(useKeyspaceStore.getState().conns.a.activeDb).toBe(4);
  });

  it('a rejected login asks for a password, then retries for this session only', async () => {
    useConnectionStore.setState({ profiles: [profileFixture('a', 0)] });
    vi.mocked(api.connect)
      .mockRejectedValueOnce({ code: 'authFailed', message: 'NOAUTH Authentication required.' })
      .mockResolvedValueOnce(runtimeFixture('a'));

    await expect(useConnectionStore.getState().connect('a')).rejects.toMatchObject({
      code: 'authFailed',
    });
    expect(useConnectionStore.getState().passwordPromptId).toBe('a');
    expect(useConnectionStore.getState().connectErrors.a).toMatchObject({
      code: 'authFailed',
    });

    await useConnectionStore.getState().connect('a', 'typed-once', 'ssh-once');

    expect(api.connect).toHaveBeenLastCalledWith('a', 'typed-once', 'ssh-once');
    expect(useConnectionStore.getState().passwordPromptId).toBeNull();
    expect(useConnectionStore.getState().connectErrors.a).toBeUndefined();
    expect(useConnectionStore.getState().runtimes.a).toBeDefined();
  });

  it('connect keeps the failure for the info page and a retry clears it', async () => {
    useConnectionStore.setState({ profiles: [profileFixture('a', 0)] });
    const failure = { code: 'timeout', message: 'slow' };
    vi.mocked(api.connect).mockRejectedValueOnce(failure).mockResolvedValueOnce(runtimeFixture('a'));

    await expect(useConnectionStore.getState().connect('a')).rejects.toBeDefined();
    expect(useConnectionStore.getState().runtimes.a).toBeUndefined();
    expect(useConnectionStore.getState().passwordPromptId).toBeNull();
    expect(useConnectionStore.getState().connectErrors.a).toBeDefined();

    await useConnectionStore.getState().connect('a');
    expect(useConnectionStore.getState().connectErrors.a).toBeUndefined();
  });

  it('clearConnectError drops one connection failure only', async () => {
    useConnectionStore.setState({
      connectErrors: {
        a: { code: 'timeout', message: 'slow', detail: null, retryable: false },
        b: { code: 'timeout', message: 'slow', detail: null, retryable: false },
      },
    });

    useConnectionStore.getState().clearConnectError('a');

    expect(useConnectionStore.getState().connectErrors.a).toBeUndefined();
    expect(useConnectionStore.getState().connectErrors.b).toBeDefined();
  });

  it('disconnect clears runtime, tab and keyspace state', async () => {
    useConnectionStore.setState({ runtimes: { a: runtimeFixture('a') } });
    useKeyspaceStore.getState().ensureConn('a', 0);
    useWorkspaceStore.setState({ tabIds: ['a'], activeId: 'a' });
    vi.mocked(api.disconnect).mockResolvedValue(true);

    await useConnectionStore.getState().disconnect('a');

    expect(useConnectionStore.getState().runtimes.a).toBeUndefined();
    expect(useWorkspaceStore.getState().tabIds).toEqual([]);
    expect(useKeyspaceStore.getState().conns.a).toBeUndefined();
  });

  it('remove drops the profile plus every dependent slice', async () => {
    useConnectionStore.setState({
      profiles: [profileFixture('a', 0), profileFixture('b', 0)],
      runtimes: { a: runtimeFixture('a') },
    });
    useKeyspaceStore.getState().ensureConn('a', 0);
    useWorkspaceStore.setState({ tabIds: ['a'], activeId: 'a' });
    vi.mocked(api.deleteConnection).mockResolvedValue(true);

    const removed = await useConnectionStore.getState().remove('a');

    expect(removed).toBe(true);
    expect(useConnectionStore.getState().profiles.map((profile) => profile.id)).toEqual(['b']);
    expect(useConnectionStore.getState().runtimes.a).toBeUndefined();
    expect(useWorkspaceStore.getState().activeId).toBeNull();
    expect(useKeyspaceStore.getState().conns.a).toBeUndefined();
  });

  it('restoreSessions adopts backend truth and prunes stale tabs', async () => {
    useWorkspaceStore.setState({ tabIds: ['a', 'ghost'], activeId: 'ghost' });
    vi.mocked(api.activeConnections).mockResolvedValue([runtimeFixture('a')]);

    await useConnectionStore.getState().restoreSessions();

    expect(useConnectionStore.getState().runtimes.a).toBeDefined();
    expect(useWorkspaceStore.getState().tabIds).toEqual(['a']);
    expect(useWorkspaceStore.getState().activeId).toBe('a');
  });
});
