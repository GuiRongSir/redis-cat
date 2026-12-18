import { KeyRound, Loader2 } from 'lucide-react';
import { useEffect, useState, type CSSProperties } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';

import { api, toIpcError } from './lib/ipc';
import { eventMatchesCombo } from './lib/shortcuts';
import { useShortcutStore } from './store/shortcuts';
import { archiveOutcome } from './lib/archive';
import { errorText } from './lib/errors';
import { migrateOutcome } from './lib/migrate';
import { defaultDb } from './lib/cluster';
import { baseName } from './lib/export';
import type {
  ArchiveProgressEvent,
  ArchiveSettledEvent,
  BulkProgressEvent,
  BulkSettledEvent,
  ConnectionProfile,
  KeyspaceChangedEvent,
  MigrationProgressEvent,
  MigrationSettledEvent,
} from './lib/types';
import { RETURN_EVENT, type ReturnRequest } from './lib/windowTarget';
import { KEYSPACE_CHANGED_EVENT, applyKeyspaceChange } from './lib/keyspaceChange';
import { useConnectionStore } from './store/connections';
import { useArchiveStore } from './store/archive';
import { listenEditionChanges, useEditionStore } from './store/edition';
import { useBatchStore } from './store/batch';
import { detachedIds, markDetached, unmarkDetached } from './store/detached';
import { useMigrateStore } from './store/migrate';
import { useGroupStore } from './store/groups';
import { refreshHistory } from './store/history';
import { useKeyspaceStore } from './store/keyspace';
import { useRowPaneStore } from './store/rowPane';
import { restoreWorkspaceSession, startSessionPersistence } from './store/session';
import { useToastStore } from './store/toast';
import { useUiStore, isFullPagePanel } from './store/ui';
import { DEFAULT_VIEW, releaseView, useWorkspaceStore, type TabView } from './store/workspace';
import { ActivityRail } from './components/ActivityRail';
import { ConnectionDialog } from './components/ConnectionDialog';
import { ConnectionWorkspace } from './components/ConnectionWorkspace';
import { ConnectPasswordDialog } from './components/ConnectPasswordDialog';
import { ConfirmDeleteDialog } from './components/ConfirmDeleteDialog';
import { DisconnectConfirmDialog } from './components/DisconnectConfirmDialog';
import { ConfigDiffPanel } from './components/ConfigDiffPanel';
import { ErrorBanner, ToastViewport } from './components/Feedback';
import { Palette } from './components/Palette';
import { RdbPanel } from './components/RdbPanel';
import { HistoryPage } from './components/pages/HistoryPage';
import { SettingsCenter } from './components/pages/SettingsCenter';
import { TaskCenter } from './components/pages/TaskCenter';
import { Sidebar } from './components/Sidebar';
import { TabBar, type TabItem } from './components/TabBar';
import { ReadOnlySettingsContext } from './components/ValuePanel';
import { TabPage } from './components/TabPage';
import { TopBar } from './components/TopBar';
import { TooltipLayer } from './components/TooltipLayer';
import { Welcome } from './components/Welcome';

export function App() {
  const { t, i18n } = useTranslation();
  const { theme, locale, activePanel, sidebarCollapsed, sidebarWidth } = useUiStore();
  const connect = useConnectionStore((state) => state.connect);
  const openTab = useWorkspaceStore((state) => state.openTab);
  const { profiles, runtimes, loading, error, load, remove, disconnect, detach, restoreSessions } =
    useConnectionStore();
  const passwordPromptId = useConnectionStore((state) => state.passwordPromptId);
  const dismissPasswordPrompt = useConnectionStore((state) => state.dismissPasswordPrompt);
  const tabIds = useWorkspaceStore((state) => state.tabIds);
  const activeTabId = useWorkspaceStore((state) => state.activeId);
  const tabViews = useWorkspaceStore((state) => state.views);
  const visitedViews = useWorkspaceStore((state) => state.visited);
  const setActiveTab = useWorkspaceStore((state) => state.setActive);
  const setView = useWorkspaceStore((state) => state.setView);
  const openView = useWorkspaceStore((state) => state.openView);
  const requestRefresh = useWorkspaceStore((state) => state.requestRefresh);
  const moveTab = useWorkspaceStore((state) => state.moveTab);
  const closeTab = useWorkspaceStore((state) => state.closeTab);
  const loadGroups = useGroupStore((state) => state.load);
  const pushToast = useToastStore((state) => state.push);

  const [query, setQuery] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogProfile, setDialogProfile] = useState<ConnectionProfile | null>(null);
  const [dialogFocusReadOnly, setDialogFocusReadOnly] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ConnectionProfile | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [disconnectTarget, setDisconnectTarget] = useState<ConnectionProfile | null>(null);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // A tab's workspace mounts the first time it comes to the front and stays
  // mounted from then on. Restored background tabs therefore do not open a
  // session page (and scan its keyspace) before anyone looks at them.
  const [awake, setAwake] = useState<string[]>([]);
  if (activeTabId && !awake.includes(activeTabId)) {
    setAwake([...awake, activeTabId]);
  }

  useEffect(() => {
    void load()
      .then(() => restoreSessions())
      .then(() => restoreWorkspaceSession())
      .finally(() => startSessionPersistence());
    void loadGroups();
    // Prime the persisted history so the history page and the task counts have
    // data before the first write lands.
    refreshHistory();
    void useEditionStore.getState().initialize();
  }, [load, restoreSessions, loadGroups]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listenEditionChanges().then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // A scrollbar names a scroll in progress, so the app marks the box while it
  // moves and lets the thumb fade out once it rests. The gutter is kept either
  // way: a list must not lurch sideways the moment it starts to scroll.
  useEffect(() => {
    const resting = new WeakMap<Element, number>();
    const onScroll = (event: Event) => {
      const box = event.target;
      if (!(box instanceof HTMLElement)) {
        return;
      }
      box.classList.add('is-scrolling');
      const pending = resting.get(box);
      if (pending !== undefined) {
        window.clearTimeout(pending);
      }
      resting.set(
        box,
        window.setTimeout(() => {
          resting.delete(box);
          box.classList.remove('is-scrolling');
        }, 900),
      );
    };
    document.addEventListener('scroll', onScroll, true);
    return () => document.removeEventListener('scroll', onScroll, true);
  }, []);

  // Key archives run on a task of their own, outliving the panel that started
  // them, so their progress and their final report are taken in once, here.
  useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    void Promise.all([
      listen<ArchiveProgressEvent>('archive://progress', (event) => {
        if (!disposed) {
          useArchiveStore.getState().applyProgress(event.payload);
        }
      }),
      listen<ArchiveSettledEvent>('archive://settled', (event) => {
        if (disposed) {
          return;
        }
        const store = useArchiveStore.getState();
        store.applySettled(event.payload);
        const outcome = archiveOutcome(event.payload);
        const { kind, path, conflicts, stopped } = event.payload;
        const count = event.payload.affected.toLocaleString();
        const failed = conflicts.length.toLocaleString();
        const file = path ? baseName(path) : '';
        if (outcome === 'error') {
          pushToast('error', event.payload.error ?? t('archive.failed'));
        } else if (outcome === 'stopped') {
          pushToast('info', t('archive.toastStoppedOnError', { n: count, failed }));
        } else if (outcome === 'cancelled') {
          pushToast(
            'info',
            kind === 'import'
              ? t('archive.toastImportCancelled', { n: count })
              : file
                ? t('archive.toastCancelled', { file })
                : t('archive.toastCancelledNoFile', { n: count }),
          );
        } else if (kind === 'import') {
          // A restore and a replay are both an import: say what landed, and
          // only mention refusals when there were some.
          pushToast(
            'success',
            stopped
              ? t('archive.toastStoppedOnError', { n: count, failed })
              : conflicts.length > 0
                ? t('archive.toastImportPartial', { n: count, failed })
                : t('archive.toastImportDone', { n: count }),
          );
        } else if (file) {
          pushToast('success', t('archive.toastDone', { n: count, file }));
        } else {
          pushToast('success', t('archive.toastDoneNoFile', { n: count }));
        }
      }),
    ])
      .then((fns) => {
        if (disposed) {
          fns.forEach((fn) => fn());
        } else {
          unlisteners.push(...fns);
        }
      })
      .catch(() => {
        // Plain browser preview has no Tauri event bus; the strip stays empty.
      });
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [pushToast, t]);

  // A migration walk runs on a task of its own, outliving the panel that started
  // it, so its progress and its final report are taken in once, here — the same
  // way the key archives are. A walk that stopped partway leaves a resumable
  // offer behind, which the store re-reads on its own.
  useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    void Promise.all([
      listen<MigrationProgressEvent>('migrate://progress', (event) => {
        if (!disposed) {
          useMigrateStore.getState().applyProgress(event.payload);
        }
      }),
      listen<MigrationSettledEvent>('migrate://settled', (event) => {
        if (disposed) {
          return;
        }
        useMigrateStore.getState().applySettled(event.payload);
        const outcome = migrateOutcome(event.payload);
        const moved = event.payload.moved.toLocaleString();
        if (outcome === 'error') {
          pushToast('error', event.payload.error ?? t('migrate.failed'));
        } else if (outcome === 'stopped') {
          pushToast('info', t('migrate.toastStopped', { moved }));
        } else if (outcome === 'cancelled') {
          pushToast('info', t('migrate.toastCancelled', { moved }));
        } else if (outcome === 'partial') {
          pushToast('success', t('migrate.toastPartial', { moved }));
        } else {
          pushToast('success', t('migrate.toastDone', { moved }));
        }
      }),
    ])
      .then((fns) => {
        if (disposed) {
          fns.forEach((fn) => fn());
        } else {
          unlisteners.push(...fns);
        }
      })
      .catch(() => {
        // A plain browser preview has no Tauri event bus; the walk still runs.
      });
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [pushToast, t]);

  // A bulk delete or expiry runs on a task of its own too: the window has
  // already been answered by the command that started it, so the meter and the
  // final tally can only arrive here.
  useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];
    void Promise.all([
      listen<BulkProgressEvent>('bulk://progress', (event) => {
        if (!disposed) {
          useBatchStore.getState().applyProgress(event.payload);
        }
      }),
      listen<BulkSettledEvent>('bulk://settled', (event) => {
        if (!disposed) {
          useBatchStore.getState().applySettled(event.payload);
        }
      }),
    ])
      .then((fns) => {
        if (disposed) {
          fns.forEach((fn) => fn());
        } else {
          unlisteners.push(...fns);
        }
      })
      .catch(() => {
        // Plain browser preview has no Tauri event bus; the run still works.
      });
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  // A connection can leave the strip for a window of its own and come back: the
  // window posts itself here before it closes, and this window takes the tab
  // back on the page it was showing.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<ReturnRequest>(RETURN_EVENT, (event) => {
      const { id, view, key, row, alone } = event.payload;
      // A key, a row or a page moved out of a connection's own window returns
      // there: this window has no strip for a connection that lives elsewhere.
      if ((key || row || alone) && detachedIds().includes(id)) {
        return;
      }
      unmarkDetached(id);
      const state = useConnectionStore.getState();
      const profile = state.profiles.find((entry) => entry.id === id);
      if (!profile) {
        // Deleted while it was out: there is nothing to put back in a tab.
        return;
      }
      const session = state.runtimes[id];
      if (session?.status === 'connected') {
        const keyspace = useKeyspaceStore.getState();
        if (alone) {
          // The page comes back to a connection that stayed here, so the tree
          // and the database in front are already the ones it left; only a
          // workspace that outlived its browsing state needs seeding again.
          keyspace.ensureConn(id, defaultDb(session.mode, profile.db));
        } else {
          // The window took the tree with it; the tab rebuilds on the database
          // the session opens on, the same way a window does. A key comes back to
          // the database it lived in instead.
          const db = key?.db ?? defaultDb(session.mode, profile.db);
          keyspace.ensureConn(id, db);
          keyspace.setActiveDb(id, db);
          if (key) {
            // Selection drives the inspector: pointing it at the key puts its tab
            // back on the strip, on the database it was carried from.
            keyspace.selectKey(id, key.db, key.key);
          }
          if (row) {
            // A row's window hands back the pane it was opened from: the tab
            // lands on the row's page, and the grid opens the row there.
            useRowPaneStore.getState().request({ connectionId: id, ...row });
          }
        }
      }
      useUiStore.getState().showWorkspace();
      openTab(id);
      openView(id, view);
      // The window may be the one that was put away: a connection handed back
      // has to be visible, not merely remembered.
      const current = getCurrentWindow();
      void current
        .show()
        .then(() => current.setFocus())
        .catch(() => {});
    })
      .then((off) => {
        if (disposed) {
          off();
        } else {
          unlisten = off;
        }
      })
      .catch(() => {
        // No event bus (a browser preview): nothing was ever detached.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [openTab, openView]);

  // A write in another window — a key moved out on its own, or a connection
  // shown in a window of its own — lands in the index every window reads, but
  // the pages this window already fetched are its own copies. The database the
  // write touched is re-read here instead of waiting for the next refresh.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<KeyspaceChangedEvent>(KEYSPACE_CHANGED_EVENT, (event) => {
      if (!disposed) {
        applyKeyspaceChange(event.payload);
      }
    })
      .then((off) => {
        if (disposed) {
          off();
        } else {
          unlisten = off;
        }
      })
      .catch(() => {
        // No event bus (a browser preview): there is no second window either.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // A session can also end in that window — disconnected, or its profile
  // deleted — and this window would otherwise keep a connection it can no
  // longer reach. Only windows say this: a session ended here is already gone.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listen<string>('session://closed', (event) => {
      const id = event.payload;
      if (!detachedIds().includes(id)) {
        return;
      }
      unmarkDetached(id);
      useConnectionStore.getState().forget(id);
      // A deleted profile leaves the rail too, not just the strip.
      void useConnectionStore.getState().load();
    })
      .then((off) => {
        if (disposed) {
          off();
        } else {
          unlisten = off;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      // While a shortcut is being recorded, its keys belong to the recorder.
      if (useShortcutStore.getState().capturing) return;
      if (document.querySelector('dialog[open]')) return;

      const { shortcuts } = useShortcutStore.getState();
      if (eventMatchesCombo(event, shortcuts.commandPalette)) {
        event.preventDefault();
        // A second press closes the panel instead of leaving it open.
        setPaletteOpen((open) => !open);
      } else if (eventMatchesCombo(event, shortcuts.newConnection)) {
        event.preventDefault();
        setPaletteOpen(false);
        openCreate();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [openCreate]);

  // The active tab is the single source of truth for which connection is in
  // focus: the sidebar highlights it and the workspace renders its panel.
  const activeProfile =
    activeTabId && tabIds.includes(activeTabId)
      ? profiles.find((profile) => profile.id === activeTabId) ?? null
      : null;
  const isLive = activeTabId ? runtimes[activeTabId]?.status === 'connected' : false;

  /** The sub-page a tab resolves to right now; idle sessions only have info. */
  function viewOf(id: string): TabView {
    const runtime = runtimes[id];
    if (runtime?.status !== 'connected') {
      return 'info';
    }
    const view = tabViews[id] ?? DEFAULT_VIEW;
    // A tab left on the cluster or sentinel page whose connection is not of that
    // mode anymore has nothing to read there, so it comes back on keys. ACL
    // accounts are per node, so a cluster connection has no single list either.
    if (view === 'cluster' || view === 'sentinel') {
      return runtime.mode === view ? view : 'keys';
    }
    if (view === 'acl' && runtime.mode === 'cluster') {
      return 'keys';
    }
    return view;
  }

  /**
   * Reload the page currently in front of `id`. The ticket is per page, so the
   * pages kept mounted beside it are left exactly as they were.
   */
  function refreshView(id: string) {
    requestRefresh(id, viewOf(id));
  }

  const tabs = tabIds
    .map((id) => {
      const profile = profiles.find((item) => item.id === id);
      return profile
        ? {
            id,
            name: profile.name,
            live: runtimes[id]?.status === 'connected',
            readOnly: profile.readOnly,
            color: profile.color,
          }
        : null;
    })
    .filter((tab): tab is TabItem => tab !== null);

  // A single open connection is not a choice between sessions, so TabBar hides
  // its whole strip and the row goes to the panels. Same condition as TabBar's
  // own: here it moves the collapsed-rail clearance down to the sub-page bar,
  // which becomes the top row, and hands that bar the connection's name the
  // session strip would otherwise have carried.
  const singleTab = tabs.length <= 1;

  const passwordProfile = passwordPromptId
    ? profiles.find((profile) => profile.id === passwordPromptId) ?? null
    : null;

  function openCreate() {
    setDialogFocusReadOnly(false);
    setDialogProfile(null);
    setDialogOpen(true);
  }

  function openEdit(profile: ConnectionProfile) {
    setDialogFocusReadOnly(false);
    setDialogProfile(profile);
    setDialogOpen(true);
  }

  /** Open a connection's advanced settings at the read-only switch. */
  function openReadOnlySettings(id: string) {
    const profile = profiles.find((item) => item.id === id);
    if (!profile) {
      return;
    }
    setDialogFocusReadOnly(true);
    setDialogProfile(profile);
    setDialogOpen(true);
  }

  function closeDialog() {
    setDialogOpen(false);
  }

  /** Re-pull the connection list and group tree, so the rail reflects the backend. */
  function refreshConnections() {
    void Promise.all([load(), loadGroups()]);
  }

  function handleSaved(saved: ConnectionProfile) {
    setDialogOpen(false);
    // Focus the saved connection in its own tab (shows its detail until live).
    // One that lives in a window of its own stays there: editing it is not a
    // reason to open a second copy in the strip.
    if (!detachedIds().includes(saved.id)) {
      openTab(saved.id);
    }
    pushToast('success', t('toast.saved'));
  }

  function reportError(cause: unknown) {
    pushToast('error', errorText(t, cause));
  }

  /** A rejected login opens the password prompt instead of complaining twice. */
  function reportConnectError(cause: unknown) {
    if (toIpcError(cause).code !== 'authFailed') {
      reportError(cause);
    }
  }

  /** The page a connection was left on when its tab last closed, if any. */
  function rememberedPage(id: string): TabView | null {
    return useWorkspaceStore.getState().pages[id] ?? null;
  }

  /** Retries a failed connect with the secrets typed for this session only. */
  async function connectWithPassword(id: string, password: string, sshSecret?: string) {
    await connect(id, password, sshSecret);
    openTab(id);
    openView(id, rememberedPage(id) ?? DEFAULT_VIEW);
    collapseRailAfterOpen();
  }

  /** Closing a tab drops it; a live session asks before it is disconnected. */
  function closeTabOrDisconnect(id: string) {
    if (runtimes[id]?.status === 'connected') {
      const profile = profiles.find((entry) => entry.id === id);
      if (profile) {
        setDisconnectTarget(profile);
        return;
      }
      // A session whose profile is gone has nothing left to confirm against.
      void disconnect(id).catch(reportError);
    } else {
      closeTab(id);
    }
  }

  /** Every way of ending a session asks first; see DisconnectConfirmDialog. */
  function requestDisconnect(profile: ConnectionProfile) {
    setDisconnectError(null);
    setDisconnectTarget(profile);
  }

  async function handleDisconnect() {
    if (!disconnectTarget) {
      return;
    }
    setDisconnecting(true);
    try {
      await disconnect(disconnectTarget.id);
      setDisconnectTarget(null);
    } catch (cause) {
      // Reported in the panel: the dialog stays open and the button is the retry.
      setDisconnectError(errorText(t, cause));
    } finally {
      setDisconnecting(false);
    }
  }

  /** Focus a connection in its own tab, establishing a session if it's idle. */
  function openConnection(profile: ConnectionProfile) {
    if (focusDetached(profile.id)) {
      return;
    }
    const reveal = (view?: TabView) => {
      openTab(profile.id);
      if (view) {
        openView(profile.id, view);
      }
      collapseRailAfterOpen();
    };
    // A session that is already live keeps the page it was left on; only a new
    // one has to choose, and it lands where the connection was last left — on
    // the server's own readings the first time.
    if (runtimes[profile.id]?.status === 'connected') {
      reveal();
      return;
    }
    void connect(profile.id)
      .then(() => reveal(rememberedPage(profile.id) ?? DEFAULT_VIEW))
      .catch(() => {
        // The failure is kept on the connection and read inline on its info
        // page, the same way a failed test connection reads. The rail stays
        // as it was so the list is still at hand after a failed open.
        useUiStore.getState().showWorkspace();
        openTab(profile.id);
        openView(profile.id, 'info');
      });
  }

  /**
   * Single-click focus from the sidebar: reveal the connection in its tab. A tab
   * opened again has already been re-seeded on the page it closed with, and a
   * tab already open keeps the page in front; only a connection with nothing
   * remembered has to choose, and it lands on the server's readings. An idle tab
   * shows its info page either way — that page is not the answer, only what a
   * session-less tab has.
   */
  function focusConnection(profile: ConnectionProfile) {
    if (focusDetached(profile.id)) {
      return;
    }
    const workspace = useWorkspaceStore.getState();
    const reopening = !workspace.tabIds.includes(profile.id);
    useUiStore.getState().showWorkspace();
    openTab(profile.id);
    if (reopening && !workspace.pages[profile.id]) {
      openView(profile.id, DEFAULT_VIEW);
    }
  }

  /** Right-click "connection info": jump that tab to the info sub-page. */
  function showInfo(profile: ConnectionProfile) {
    if (focusDetached(profile.id)) {
      return;
    }
    useUiStore.getState().showWorkspace();
    openTab(profile.id);
    openView(profile.id, 'info');
  }

  /**
   * Move a connection out of the strip and into a window of its own. The window
   * reads the session back from the backend registry, so nothing travels with
   * it but the page it was showing; the tab, and the copies of its data this
   * window painted, stay behind and are released.
   */
  function openInWindow(profile: ConnectionProfile) {
    void api
      .openConnectionWindow(profile.id, viewOf(profile.id))
      .then(() => {
        // Marked before the tab closes: the workspace write that follows keeps
        // the connection in the session, as a window rather than a tab.
        markDetached(profile.id);
        detach(profile.id);
      })
      .catch(reportError);
  }

  /** The tab strip's own entry names a tab; the menu names a connection. */
  function detachTab(id: string) {
    const profile = profiles.find((entry) => entry.id === id);
    if (profile) {
      openInWindow(profile);
    }
  }

  /**
   * Move one of a connection's pages out of the strip and into a window of its
   * own. The page leaves the strip only once its window exists, so a window that
   * could not be opened leaves the strip exactly as it was.
   */
  function detachView(id: string, view: TabView) {
    const profile = profiles.find((entry) => entry.id === id);
    if (!profile) {
      return;
    }
    const db =
      useKeyspaceStore.getState().conns[id]?.activeDb ??
      defaultDb(runtimes[id]?.mode ?? profile.mode, profile.db);
    void api
      .openViewWindow(id, view, db)
      .then(() => releaseView(id, view))
      .catch(reportError);
  }

  /**
   * A connection that lives in a window of its own is reached there: asking for
   * it again brings that window forward instead of opening a second copy in the
   * strip, which would leave two shells on one session.
   */
  function focusDetached(id: string): boolean {
    if (!detachedIds().includes(id)) {
      return false;
    }
    void api.openConnectionWindow(id, viewOf(id)).catch(reportError);
    return true;
  }

  /** Fold the connections rail once a connection is opened, if the setting is on. */
  function collapseRailAfterOpen() {
    const ui = useUiStore.getState();
    // A module page in front steps aside, otherwise the connection would open
    // somewhere the user cannot see.
    ui.showWorkspace();
    if (ui.autoCollapseOnOpen) {
      ui.collapseSidebar();
    }
  }

  /** Jump straight to a connection's console, connecting first if idle. */
  function openConsole(profile: ConnectionProfile) {
    if (focusDetached(profile.id)) {
      return;
    }
    const reveal = () => {
      openView(profile.id, 'console');
      openTab(profile.id);
      collapseRailAfterOpen();
    };
    if (runtimes[profile.id]?.status === 'connected') {
      reveal();
      return;
    }
    void connect(profile.id)
      .then(reveal)
      .catch(reportConnectError);
  }

  /** Re-scan the active database of a live session, or connect an idle one. */
  function refreshConnection(profile: ConnectionProfile) {
    if (runtimes[profile.id]?.status !== 'connected') {
      void connect(profile.id).catch(reportConnectError);
      return;
    }
    const activeDb =
      useKeyspaceStore.getState().conns[profile.id]?.activeDb ??
      defaultDb(profile.mode, profile.db);
    void useKeyspaceStore
      .getState()
      .startScan(profile.id, activeDb, false, profile.scanBatchSize)
      .catch(reportError);
  }

  async function handleDelete() {
    if (!deleteTarget) {
      return;
    }
    setDeleting(true);
    try {
      const removed = await remove(deleteTarget.id);
      if (removed) {
        pushToast('success', t('toast.deleted'));
      } else {
        pushToast('error', t('errors.notFound'));
      }
      setDeleteTarget(null);
    } catch (cause) {
      reportError(cause);
    } finally {
      setDeleting(false);
    }
  }

  function renderConnections() {
    return (
      <Sidebar
        profiles={profiles}
        loading={loading}
        failed={Boolean(error)}
        query={query}
        selectedId={activeTabId}
        tabIds={tabIds}
        onQueryChange={setQuery}
        onSelect={focusConnection}
        onOpen={openConnection}
        onInfo={showInfo}
        onEdit={openEdit}
        onRefresh={refreshConnection}
        onOpenConsole={openConsole}
        onDisconnect={requestDisconnect}
        onDetach={openInWindow}
        onCloseTab={(profile) => closeTab(profile.id)}
        onDelete={(profile) => setDeleteTarget(profile)}
        onCreate={openCreate}
        onRetry={refreshConnections}
        onReload={refreshConnections}
      />
    );
  }

  /**
   * The module currently in front of the workspace. Every module but the
   * connections list is one of these: they own the main area and share one
   * head-and-body frame, so a visit never leaves the reader somewhere else.
   */
  function renderModulePage() {
    switch (activePanel) {
      case 'history':
        return <HistoryPage />;
      case 'rdb':
        return <RdbPanel />;
      case 'tasks':
        return <TaskCenter />;
      case 'compare':
        return <ConfigDiffPanel />;
      case 'settings':
        return <SettingsCenter />;
      default:
        return null;
    }
  }

  const fullPage = isFullPagePanel(activePanel);

  return (
    <div
      className="app"
      /* A dragged width is held as the shell's own variable, so the column, the
         folded topbar and the batch dock that read it all move together. */
      style={sidebarWidth ? ({ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties) : undefined}
    >
      {/* The left column carries its own thin top strip, so the workspace to
          its right starts at the very top edge of the window. */}
      <div className={`app__left${fullPage ? ' app__left--full' : sidebarCollapsed ? ' app__left--bare' : ''}`}>
        <TopBar />
        <div className="app__body">
          <ActivityRail />
          {/* One column beside the rail holds the connections list; the strip's
              toggle hides the whole of it. Every other module is a page that
              owns the main area, so the column steps out for as long as one of
              them is in front. */}
          {sidebarCollapsed || fullPage ? null : renderConnections()}
        </div>
      </div>

      <main
        className={`workspace${fullPage ? ' workspace--asleep' : sidebarCollapsed ? ' workspace--rail' : ''}${
          singleTab ? ' workspace--single' : ''
        }`
      }>
        <TabBar
          tabs={tabs}
          activeId={activeTabId}
          onSelect={setActiveTab}
          onReorder={moveTab}
          onClose={closeTabOrDisconnect}
          onRefresh={refreshView}
          onDetach={detachTab}
          onReadOnlyClick={openReadOnlySettings}
        />
        {!activeProfile ? (
          loading ? (
            <div className="workspace__state">
              <Loader2 size={16} className="spin" aria-hidden="true" />
              <span>{t('connections.loading')}</span>
            </div>
          ) : error ? (
            <div className="workspace__state workspace__state--error">
              <ErrorBanner error={error} onRetry={() => void load()} />
            </div>
          ) : profiles.length === 0 ? (
            <Welcome onCreate={openCreate} />
          ) : (
            <div className="workspace__state">
              <span className="prompt-icon">
                <KeyRound size={18} aria-hidden="true" />
              </span>
              <h2 className="prompt-title">{t('detail.emptyTitle')}</h2>
              <p className="prompt-body">{t('detail.emptyBody')}</p>
            </div>
          )
        ) : (
          /* One slice per open tab: every page a tab has visited stays
             mounted (and hidden) so switching tabs or sub-pages never
             remounts a panel, and never refetches its data. */
          tabIds.map((id) => {
            const profile = profiles.find((item) => item.id === id);
            if (!profile || !awake.includes(id)) {
              return null;
            }
            const runtime = runtimes[id] ?? null;
            const view = viewOf(id);
            const seen = visitedViews[id] ?? [];
            // A page is only in front while the workspace itself is awake. A
            // full-page module — settings, profile, the history — hides every
            // tab slice at once without touching which tab or which sub-page was
            // chosen, and the browser drops the caret the console was holding
            // inside a hidden subtree on its way out.
            return (
              <ConnectionWorkspace
                key={id}
                profile={profile}
                view={view}
                live={runtime?.status === 'connected'}
                mode={runtime?.mode ?? profile.mode}
                active={id === activeTabId}
                connectionName={singleTab ? profile.name : null}
                // The page in front is always mounted, even before its first
                // visit has been recorded in the store.
                visited={seen.includes(view) ? seen : [...seen, view]}
                onSelectView={(next) => setView(id, next)}
                onDetachView={(next) => detachView(id, next)}
                onRefresh={() => requestRefresh(id, view)}
                onEdit={() => openEdit(profile)}
                onCloseConnection={() => closeTabOrDisconnect(id)}
                // Only a live session has a page to show elsewhere.
                windowAction={
                  runtime?.status === 'connected'
                    ? { kind: 'detach', run: () => detachTab(id) }
                    : null
                }
                renderPage={(page, onFront) => (
                  <ReadOnlySettingsContext.Provider
                    value={() => openReadOnlySettings(profile.id)}
                  >
                    <TabPage
                      profile={profile}
                      runtime={runtime}
                      page={page}
                      onFront={onFront && !fullPage}
                      onEdit={() => openEdit(profile)}
                      onDelete={() => setDeleteTarget(profile)}
                      onDisconnect={() => requestDisconnect(profile)}
                    />
                  </ReadOnlySettingsContext.Provider>
                )}
              />
            );
          })
        )}
      </main>

      {/* The workspace only steps aside while a page is in front, and stays
          mounted so switching back neither loses state nor refetches. */}
      {fullPage ? renderModulePage() : null}

      {dialogOpen ? (
        <ConnectionDialog
          key={dialogProfile?.id ?? 'new'}
          profile={dialogProfile}
          onClose={closeDialog}
          onSaved={handleSaved}
          initialTab={dialogFocusReadOnly ? 'advanced' : undefined}
        />
      ) : null}

      <ConfirmDeleteDialog
        profile={deleteTarget}
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void handleDelete()}
      />

      <DisconnectConfirmDialog
        profile={disconnectTarget}
        busy={disconnecting}
        error={disconnectError}
        onCancel={() => {
          setDisconnectError(null);
          setDisconnectTarget(null);
        }}
        onConfirm={() => void handleDisconnect()}
      />

      <ConnectPasswordDialog
        key={passwordProfile?.id ?? 'password'}
        profile={passwordProfile}
        onCancel={dismissPasswordPrompt}
        onConnect={(password, sshSecret) => {
          if (!passwordProfile) {
            return Promise.resolve();
          }
          return connectWithPassword(passwordProfile.id, password, sshSecret);
        }}
      />

      <Palette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        profiles={profiles}
        hasSession={isLive}
        activeMode={activeProfile?.mode ?? null}
        onCreate={() => {
          setPaletteOpen(false);
          openCreate();
        }}
        onOpenConnection={openConnection}
      />

      <ToastViewport />

      <TooltipLayer />

      <span className="sr-only" aria-live="polite">
        {i18n.language}
      </span>
    </div>
  );
}
