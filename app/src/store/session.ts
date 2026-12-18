import { defaultDb } from '../lib/cluster';
import { api } from '../lib/ipc';
import { clearSession, readSession, writeSession } from '../lib/session';
import { useConnectionStore } from './connections';
import { detachedIds, takeDetached } from './detached';
import { useKeyspaceStore } from './keyspace';
import { useWorkspaceStore } from './workspace';

let ready = false;

/**
 * Reopens the tabs that were open when the app last closed.
 *
 * Runs after the profile list and backend session registry are loaded. A
 * profile that cannot be reached, or whose password is not saved, is skipped
 * quietly: the sidebar still offers it, and no password prompt is raised for a
 * connection the user did not just click.
 */
export async function restoreWorkspaceSession(): Promise<void> {
  const saved = readSession();
  // A connection that was in a window of its own comes back as an ordinary tab:
  // the windows are gone with the last run, and the session they belonged to
  // would otherwise be one nobody can reach.
  const moved = takeDetached();
  const tabs = [...(saved?.tabs ?? []).filter((id) => !moved.includes(id)), ...moved];
  if (tabs.length === 0) {
    clearSession();
    return;
  }
  const profiles = useConnectionStore.getState().profiles;
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));

  const reopened: string[] = [];
  for (const id of tabs) {
    const profile = byId.get(id);
    if (!profile) {
      continue;
    }
    try {
      await api.connect(id);
      reopened.push(id);
    } catch {
      // Skip this tab; the rest of the workspace still comes back.
    }
  }
  if (reopened.length === 0) {
    clearSession();
    return;
  }

  // Pull the live runtimes so the tab strip and status bar agree with the
  // backend, then rebuild the tabs in their saved order.
  await useConnectionStore.getState().restoreSessions();
  for (const id of reopened) {
    useWorkspaceStore.getState().openTab(id);
    const profile = byId.get(id);
    if (profile) {
      // A cluster serves one keyspace, so its tree reopens on db 0 rather than
      // on the number the profile happens to carry.
      useKeyspaceStore.getState().ensureConn(id, defaultDb(profile.mode, profile.db));
    }
  }
  for (const [id, view] of Object.entries(saved?.views ?? {})) {
    if (reopened.includes(id)) {
      // Opened, not merely switched to: a page the tab was left on is put back
      // on the strip, or the bar would show it without letting it be moved.
      useWorkspaceStore.getState().openView(id, view);
    }
  }
  useWorkspaceStore
    .getState()
    .setActive(
      saved?.active && reopened.includes(saved.active)
        ? saved.active
        : reopened[reopened.length - 1],
    );
}

/** Writes the open workspace down: the tabs on the strip, and the connections
 *  that left it for a window of their own but are still open — quitting keeps
 *  those too, and the next launch reopens them as ordinary tabs. */
function persist(state: ReturnType<typeof useWorkspaceStore.getState>): void {
  const moved = detachedIds().filter((id) => !state.tabIds.includes(id));
  const tabs = [...state.tabIds, ...moved];
  if (tabs.length === 0) {
    clearSession();
    return;
  }
  const views = Object.fromEntries(Object.entries(state.views).filter(([id]) => tabs.includes(id)));
  writeSession({ tabs, active: state.activeId ?? tabs[0], views });
}

/** Persists the workspace on every change; call once startup restoration ends. */
export function startSessionPersistence(): void {
  if (ready) {
    return;
  }
  ready = true;
  useWorkspaceStore.subscribe(persist);
  // The restore just moved the windows' connections into the tabs, which is a
  // change of its own: written down at once, in case this run ends early.
  persist(useWorkspaceStore.getState());
}
