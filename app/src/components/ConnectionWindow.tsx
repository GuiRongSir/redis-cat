import { Loader2, Lock, SquareArrowOutDownLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';

import { defaultDb } from '../lib/cluster';
import { errorText } from '../lib/errors';
import { api } from '../lib/ipc';
import { KEYSPACE_CHANGED_EVENT, applyKeyspaceChange } from '../lib/keyspaceChange';
import type { ConnectionProfile, KeyspaceChangedEvent } from '../lib/types';
import { RETURN_EVENT, type ReturnRequest } from '../lib/windowTarget';
import { useConnectionStore } from '../store/connections';
import { useKeyspaceStore } from '../store/keyspace';
import { useRowPaneStore } from '../store/rowPane';
import { useToastStore } from '../store/toast';
import { useUiStore } from '../store/ui';
import {
  DEFAULT_STRIP,
  releaseView,
  setPreferencesWritable,
  useWorkspaceStore,
  type TabView,
} from '../store/workspace';
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog';
import { ConnectionDialog } from './ConnectionDialog';
import { ConnectionWorkspace } from './ConnectionWorkspace';
import { DisconnectConfirmDialog } from './DisconnectConfirmDialog';
import { ToastViewport } from './Feedback';
import { TabPage } from './TabPage';
import { TooltipLayer } from './TooltipLayer';
import { markerStyle } from './ui';

interface ConnectionWindowProps {
  connectionId: string;
  /** The page the window was asked to open on. */
  view: TabView;
}

/**
 * One connection in a window of its own. It carries no tab strip, no sidebar
 * and no session persistence of its own: the connection, and the page to open,
 * arrive in the window's URL, everything else is read back from the backend
 * registry the tabbed window shares.
 *
 * The window hands the connection back either on request or by being closed,
 * and it never keeps a session alive on its own — a closed window is a tab
 * again, not a connection nobody can reach.
 */
export function ConnectionWindow({ connectionId, view }: ConnectionWindowProps) {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const locale = useUiStore((state) => state.locale);
  const load = useConnectionStore((state) => state.load);
  const restoreSessions = useConnectionStore((state) => state.restoreSessions);
  const profiles = useConnectionStore((state) => state.profiles);
  const runtimes = useConnectionStore((state) => state.runtimes);
  const remove = useConnectionStore((state) => state.remove);
  const disconnect = useConnectionStore((state) => state.disconnect);
  const setView = useWorkspaceStore((state) => state.setView);
  const openView = useWorkspaceStore((state) => state.openView);
  const requestRefresh = useWorkspaceStore((state) => state.requestRefresh);
  const visitedOf = useWorkspaceStore((state) => state.visited[connectionId]);
  const viewOf = useWorkspaceStore((state) => state.views[connectionId]);
  const pushToast = useToastStore((state) => state.push);

  const profile = profiles.find((entry) => entry.id === connectionId) ?? null;
  const runtime = runtimes[connectionId] ?? null;
  const live = runtime?.status === 'connected';
  const currentView = viewOf ?? view;
  const visited = visitedOf && visitedOf.includes(currentView) ? visitedOf : [currentView];

  const [ready, setReady] = useState(false);
  const [editing, setEditing] = useState(false);
  const [focusReadOnly, setFocusReadOnly] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ConnectionProfile | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [disconnectTarget, setDisconnectTarget] = useState<ConnectionProfile | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const returning = useRef(false);

  /** Closes this window without handing anything back. */
  const closeWindow = useCallback(() => {
    void getCurrentWindow()
      .destroy()
      .catch(() => window.close());
  }, []);

  /** Hands the connection back to the tab strip, then closes this window. */
  const returnToTabs = useCallback(() => {
    if (returning.current) {
      return;
    }
    returning.current = true;
    const page = useWorkspaceStore.getState().views[connectionId] ?? view;
    void emit(RETURN_EVENT, { id: connectionId, view: page })
      .catch(() => {
        // No event bus (a browser preview): closing still leaves the tab open.
      })
      .then(closeWindow);
  }, [closeWindow, connectionId, view]);

  // The connection and its live session both live in the backend registry, so
  // the window reads them back before it paints anything: a window whose
  // session is gone has nothing to show and hands itself back.
  useEffect(() => {
    let disposed = false;
    // The strip and page preferences are read from here, never written: the
    // tabbed window owns that file, and this window would only overwrite it.
    setPreferencesWritable(false);
    void (async () => {
      await load();
      await restoreSessions();
      if (disposed) {
        return;
      }
      const state = useConnectionStore.getState();
      const found = state.profiles.find((entry) => entry.id === connectionId);
      const session = state.runtimes[connectionId];
      if (!found || session?.status !== 'connected') {
        returnToTabs();
        return;
      }
      const keyspace = useKeyspaceStore.getState();
      keyspace.ensureConn(connectionId, defaultDb(session.mode, found.db));
      // A window exists to show something: the database this connection opens
      // on is expanded here, where nobody had to click it.
      keyspace.setActiveDb(connectionId, defaultDb(session.mode, found.db));
      // A page the strip already holds is only brought to the front; one it has
      // never carried is put on it, which is what opening it means.
      const strip = useWorkspaceStore.getState().strips[connectionId] ?? DEFAULT_STRIP;
      if (strip.includes(view)) {
        setView(connectionId, view);
      } else {
        openView(connectionId, view);
      }
      document.title = found.name;
      setReady(true);
    })();
    return () => {
      disposed = true;
    };
  }, [connectionId, load, openView, restoreSessions, returnToTabs, setView, view]);

  // Closing the window is the second way back: the reader gets the tab instead
  // of a session with no window to show it.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
    void getCurrentWindow()
      .onCloseRequested((event) => {
        event.preventDefault();
        returnToTabs();
      })
      .then((off) => {
        if (disposed) {
          off();
        } else {
          unlisten = off;
        }
      })
      .catch(() => {
        // No window API behind this web view; the browser closes as usual.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [returnToTabs]);

  // A key, a row or a page moved out of this window comes back to it: the tabbed
  // window has no strip for a connection that lives in a window of its own.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
    void listen<ReturnRequest>(RETURN_EVENT, (event) => {
      const { id, key, row, alone } = event.payload;
      if (id !== connectionId) {
        return;
      }
      if (alone) {
        // The page is put back on this connection's strip and brought to the
        // front; the rest of the shell stays exactly as it was.
        openView(connectionId, alone);
        const current = getCurrentWindow();
        void current
          .show()
          .then(() => current.setFocus())
          .catch(() => {});
        return;
      }
      if (!key) {
        return;
      }
      const keyspace = useKeyspaceStore.getState();
      keyspace.ensureConn(connectionId, key.db);
      keyspace.setActiveDb(connectionId, key.db);
      keyspace.selectKey(connectionId, key.db, key.key);
      if (row) {
        // The row's window hands back the pane it was opened from; the grid
        // opens the row once its page is on screen.
        useRowPaneStore.getState().request({ connectionId, ...row });
      }
      setView(connectionId, 'keys');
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
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [connectionId, openView, setView]);

  // A key window opened from here writes to the index this window's list is
  // built from; its pages are a copy, so the database it touched is re-read.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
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
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // A session ended elsewhere — this window asked for it, or the tabbed window
  // did — leaves nothing to read, so the window goes with it.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
    void listen<string>('session://closed', (event) => {
      if (event.payload === connectionId) {
        closeWindow();
      }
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
  }, [closeWindow, connectionId]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  /**
   * Move one of this connection's pages out of the strip and into a window of
   * its own. The page leaves the strip only once its window exists.
   */
  function detachView(next: TabView) {
    if (!profile) {
      return;
    }
    const db =
      useKeyspaceStore.getState().conns[connectionId]?.activeDb ??
      defaultDb(runtime?.mode ?? profile.mode, profile.db);
    void api
      .openViewWindow(connectionId, next, db)
      .then(() => releaseView(connectionId, next))
      .catch((cause) => pushToast('error', errorText(t, cause)));
  }

  async function handleDelete() {
    if (!deleteTarget) {
      return;
    }
    setDeleting(true);
    try {
      const removed = await remove(deleteTarget.id);
      if (removed) {
        // The profile is gone, so there is nothing left to hand back.
        closeWindow();
        return;
      }
      pushToast('error', t('errors.notFound'));
      setDeleteTarget(null);
    } catch (cause) {
      pushToast('error', errorText(t, cause));
    } finally {
      setDeleting(false);
    }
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
      setDisconnectError(errorText(t, cause));
    } finally {
      setDisconnecting(false);
    }
  }

  return (
    <div className="app app--window">
      <header className="window-bar" data-tauri-drag-region="deep">
        <span
          className={`window-bar__name${profile?.color ? ' window-bar__name--marked' : ''}`}
          style={markerStyle(profile?.color ?? null)}
        >
          <span
            className={`status-dot${live ? ' status-dot--live' : ''}`}
            aria-hidden="true"
          />
          {profile?.readOnly ? (
            <button
              type="button"
              className="window-bar__readonly"
              aria-label={t('tabs.readOnlySettings')}
              title={t('tabs.readOnlySettings')}
              onClick={() => {
                setFocusReadOnly(true);
                setEditing(true);
              }}
            >
              <Lock size={13} aria-hidden="true" />
            </button>
          ) : null}
          <span className="window-bar__title">{profile?.name ?? t('app.name')}</span>
        </span>
        <button
          type="button"
          className="window-bar__back"
          aria-label={t('window.returnToTabs')}
          data-tooltip={t('window.returnToTabs')}
          onClick={returnToTabs}
        >
          <SquareArrowOutDownLeft size={13} aria-hidden="true" />
        </button>
      </header>

      {!profile || !ready ? (
        <div className="workspace__state">
          <Loader2 size={16} className="spin" aria-hidden="true" />
          <span>{t('window.opening')}</span>
        </div>
      ) : (
        <main className="workspace workspace--single">
          <ConnectionWorkspace
            profile={profile}
            view={currentView}
            live={live}
            mode={runtime?.mode ?? profile.mode}
            active
            // The bar above already names the connection the way the session
            // strip would; the sub-page bar keeps its own menu without it.
            connectionName={null}
            visited={visited}
            onSelectView={(next) => setView(connectionId, next)}
            onDetachView={detachView}
            onRefresh={() => requestRefresh(connectionId, currentView)}
            onEdit={() => {
              setFocusReadOnly(false);
              setEditing(true);
            }}
            onCloseConnection={() => {
              setDisconnectError(null);
              setDisconnectTarget(profile);
            }}
            renderPage={(page, onFront) => (
              <TabPage
                profile={profile}
                runtime={runtime}
                page={page}
                onFront={onFront}
                onEdit={() => {
                  setFocusReadOnly(false);
                  setEditing(true);
                }}
                onDelete={() => setDeleteTarget(profile)}
                onDisconnect={() => {
                  setDisconnectError(null);
                  setDisconnectTarget(profile);
                }}
              />
            )}
          />
        </main>
      )}

      {editing && profile ? (
        <ConnectionDialog
          key={profile.id}
          profile={profile}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            void load();
          }}
          initialTab={focusReadOnly ? 'advanced' : undefined}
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

      <ToastViewport />
      <TooltipLayer />
    </div>
  );
}
