import { create } from 'zustand';

import { defaultDb } from '../lib/cluster';
import { sortProfiles } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import type { ConnectionProfile, ConnectionRuntime, IpcError, SaveConnectionInput } from '../lib/types';
import { useWorkspaceStore } from './workspace';
import { useKeyspaceStore } from './keyspace';
import { useKeyspaceNotifyStore } from './keyspaceNotify';
import { useMonitorStore } from './monitor';
import { usePubSubStore } from './pubsub';

interface ConnectionState {
  profiles: ConnectionProfile[];
  runtimes: Record<string, ConnectionRuntime>;
  loading: boolean;
  error: IpcError | null;
  /** Connection awaiting a password because the last attempt failed to auth. */
  passwordPromptId: string | null;
  /** Last failed connect per connection, shown inline on its info page. */
  connectErrors: Record<string, IpcError>;
  load: () => Promise<void>;
  save: (input: SaveConnectionInput) => Promise<ConnectionProfile>;
  remove: (id: string) => Promise<boolean>;
  connect: (id: string, password?: string, sshSecret?: string) => Promise<ConnectionRuntime>;
  clearConnectError: (id: string) => void;
  disconnect: (id: string) => Promise<void>;
  /**
   * Releases the copies of a connection's data this window painted, for a
   * connection that moved to a window of its own. The session stays live and
   * stays known here; only the tab and what it held go.
   */
  detach: (id: string) => void;
  /**
   * Drops every local trace of a connection whose session ended in another
   * window. The backend is untouched: this window only forgets what it held.
   */
  forget: (id: string) => void;
  dismissPasswordPrompt: () => void;
  /** Re-pull live sessions from the backend (window reload recovery). */
  restoreSessions: () => Promise<void>;
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  profiles: [],
  runtimes: {},
  loading: true,
  error: null,
  passwordPromptId: null,
  connectErrors: {},
  load: async () => {
    set({ loading: true, error: null });
    try {
      const profiles = await api.listConnections();
      set({ profiles: sortProfiles(profiles), loading: false });
    } catch (error) {
      set({ error: toIpcError(error), loading: false });
    }
  },
  save: async (input) => {
    const saved = await api.saveConnection(input);
    set((state) => ({
      profiles: sortProfiles([
        ...state.profiles.filter((profile) => profile.id !== saved.id),
        saved,
      ]),
    }));
    return saved;
  },
  remove: async (id) => {
    const removed = await api.deleteConnection(id);
    if (removed) {
      set((state) => {
        const { [id]: _dropped, ...runtimes } = state.runtimes;
        const { [id]: _error, ...connectErrors } = state.connectErrors;
        return {
          profiles: state.profiles.filter((profile) => profile.id !== id),
          runtimes,
          connectErrors,
          passwordPromptId: state.passwordPromptId === id ? null : state.passwordPromptId,
        };
      });
      useWorkspaceStore.getState().closeTab(id);
      useKeyspaceStore.getState().forgetConn(id);
      usePubSubStore.getState().forgetConn(id);
      // The notification page's holds went with its socket; leaving them
      // listed would make a later connect think they were still on the wire.
      useKeyspaceNotifyStore.getState().forgetConn(id);
      useMonitorStore.getState().forgetConn(id);
    }
    return removed;
  },
  connect: async (id, password, sshSecret) => {
    if (get().connectErrors[id]) {
      set((state) => {
        const { [id]: _cleared, ...connectErrors } = state.connectErrors;
        return { connectErrors };
      });
    }
    let runtime: ConnectionRuntime;
    try {
      runtime = await api.connect(id, password, sshSecret);
    } catch (error) {
      const failure = toIpcError(error);
      // Every failed attempt leaves its reason on the info page so the detail
      // view can show the server's own words; an auth rejection also asks for
      // the missing or stale password.
      set((state) => ({
        passwordPromptId: failure.code === 'authFailed' ? id : state.passwordPromptId,
        connectErrors: { ...state.connectErrors, [id]: failure },
      }));
      throw failure;
    }
    set((state) => {
      const { [id]: _cleared, ...connectErrors } = state.connectErrors;
      return {
        runtimes: { ...state.runtimes, [id]: runtime },
        passwordPromptId: state.passwordPromptId === id ? null : state.passwordPromptId,
        connectErrors,
      };
    });
    const profile = get().profiles.find((item) => item.id === id);
    // A cluster has one keyspace, so the tree opens on db 0 whatever the stored
    // profile says; the server would refuse any other number.
    useKeyspaceStore.getState().ensureConn(id, defaultDb(runtime.mode, profile?.db ?? 0));
    return runtime;
  },
  disconnect: async (id) => {
    await api.disconnect(id);
    set((state) => {
      const { [id]: _dropped, ...runtimes } = state.runtimes;
      const { [id]: _error, ...connectErrors } = state.connectErrors;
      return {
        runtimes,
        connectErrors,
        passwordPromptId: state.passwordPromptId === id ? null : state.passwordPromptId,
      };
    });
    useWorkspaceStore.getState().closeTab(id);
    useKeyspaceStore.getState().resetConn(id);
    // The subscriber socket went with the session, so its feed and holds go
    // too. The scope it was reading stays written down: the next connect is
    // the same connection, and the reader should not have to choose the same
    // databases and events again.
    usePubSubStore.getState().forgetConn(id);
    useKeyspaceNotifyStore.getState().goIdle(id);
    // The monitor socket went with it as well, but the commands it already read
    // are a transcript of what the server did — kept, so it can still be read.
    useMonitorStore.getState().goIdle(id);
  },
  dismissPasswordPrompt: () => set({ passwordPromptId: null }),
  clearConnectError: (id) => {
    if (!get().connectErrors[id]) {
      return;
    }
    set((state) => {
      const { [id]: _cleared, ...connectErrors } = state.connectErrors;
      return { connectErrors };
    });
  },
  detach: (id) => {
    // The tab goes first: closing it writes down the page it was left on, which
    // is where the connection comes back to.
    useWorkspaceStore.getState().closeTab(id);
    useKeyspaceStore.getState().forgetConn(id);
    usePubSubStore.getState().forgetConn(id);
    useKeyspaceNotifyStore.getState().forgetConn(id);
    useMonitorStore.getState().forgetConn(id);
  },
  forget: (id) => {
    set((state) => {
      const { [id]: _dropped, ...runtimes } = state.runtimes;
      const { [id]: _error, ...connectErrors } = state.connectErrors;
      return {
        runtimes,
        connectErrors,
        passwordPromptId: state.passwordPromptId === id ? null : state.passwordPromptId,
      };
    });
    get().detach(id);
  },
  restoreSessions: async () => {
    try {
      const runtimes = await api.activeConnections();
      const byId: Record<string, ConnectionRuntime> = {};
      for (const runtime of runtimes) {
        byId[runtime.id] = runtime;
      }
      // The backend registry is the source of truth for live sessions.
      set({ runtimes: byId });
      useWorkspaceStore.getState().syncTabs(Object.keys(byId));
    } catch {
      // The tab strip is decorative when the backend is unreachable.
    }
  },
}));
