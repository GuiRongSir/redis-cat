import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import { readSession, writeSession } from '../lib/session';
import { emptyProfile } from '../lib/types';
import { useConnectionStore } from './connections';
import { restoreWorkspaceSession, startSessionPersistence } from './session';
import { useWorkspaceStore } from './workspace';

vi.mock('../lib/ipc', () => ({
  api: {
    connect: vi.fn(),
    activeConnections: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: String(error),
    detail: null,
    retryable: false,
  }),
}));

function installStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  });
}

const profile = (id: string) => ({ ...emptyProfile(), id, name: id.toUpperCase() });

describe('workspace session restore', () => {
  beforeEach(() => {
    installStorage();
    vi.mocked(api.connect).mockReset();
    vi.mocked(api.activeConnections).mockReset();
    useConnectionStore.setState({
      profiles: [profile('a'), profile('b')],
      runtimes: {},
      loading: false,
      passwordPromptId: null,
    });
    useWorkspaceStore.setState({ tabIds: [], activeId: null, views: {}, refreshes: {} });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('reopens saved tabs in order and restores the focused view', async () => {
    writeSession({ tabs: ['a', 'b'], active: 'a', views: { a: 'console' } });
    vi.mocked(api.connect).mockResolvedValue({ id: 'a' } as never);
    vi.mocked(api.activeConnections).mockResolvedValue([{ id: 'a' }, { id: 'b' }] as never);

    await restoreWorkspaceSession();

    const workspace = useWorkspaceStore.getState();
    expect(workspace.tabIds).toEqual(['a', 'b']);
    expect(workspace.activeId).toBe('a');
    expect(workspace.views.a).toBe('console');
  });

  it('skips a connection that fails to open and keeps the others', async () => {
    writeSession({ tabs: ['a', 'b'], active: 'b', views: {} });
    vi.mocked(api.connect).mockImplementation(async (id: string) => {
      if (id === 'b') {
        throw new Error('auth failed');
      }
      return { id } as never;
    });
    vi.mocked(api.activeConnections).mockResolvedValue([{ id: 'a' }] as never);

    await restoreWorkspaceSession();

    const workspace = useWorkspaceStore.getState();
    expect(workspace.tabIds).toEqual(['a']);
    expect(workspace.activeId).toBe('a');
  });

  it('does nothing without a saved session', async () => {
    await restoreWorkspaceSession();
    expect(api.connect).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().tabIds).toEqual([]);
  });

  it('persists tab changes and clears the record when the last tab closes', () => {
    startSessionPersistence();
    useWorkspaceStore.getState().openTab('a');
    useWorkspaceStore.getState().setView('a', 'slowlog');
    expect(readSession()).toEqual({ tabs: ['a'], active: 'a', views: { a: 'slowlog' } });

    useWorkspaceStore.getState().closeTab('a');
    expect(readSession()).toBeNull();
  });
});
