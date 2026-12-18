import { Loader2, Lock, SquareArrowOutDownLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';

import { RETURN_EVENT } from '../lib/windowTarget';
import { useConnectionStore } from '../store/connections';
import { useKeyspaceStore } from '../store/keyspace';
import { useUiStore } from '../store/ui';
import { setPreferencesWritable, type TabView } from '../store/workspace';
import { ConnectionDialog } from './ConnectionDialog';
import { ToastViewport } from './Feedback';
import { TabPage } from './TabPage';
import { TooltipLayer } from './TooltipLayer';
import { markerStyle } from './ui';

interface ViewWindowProps {
  connectionId: string;
  /** The sub-page this window stands for. */
  view: TabView;
  /** The database the page was showing; the keys page opens on it. */
  db: number;
}

/** The page's own actions belong to the shells that carry the strip. */
function ignore() {}

/**
 * One sub-page of one connection in a window of its own. The page is not a
 * different page here: the same `TabPage` the strip paints is shown alone,
 * under a name bar instead of a strip, so it reads exactly as it did there.
 *
 * Closing the window is the way back — the page returns to the strip of the
 * connection it was taken from, in whichever window that connection lives.
 */
export function ViewWindow({ connectionId, view, db }: ViewWindowProps) {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const locale = useUiStore((state) => state.locale);
  const load = useConnectionStore((state) => state.load);
  const restoreSessions = useConnectionStore((state) => state.restoreSessions);
  const profile = useConnectionStore(
    (state) => state.profiles.find((entry) => entry.id === connectionId) ?? null,
  );
  const runtime = useConnectionStore((state) => state.runtimes[connectionId] ?? null);
  const live = runtime?.status === 'connected';

  const [ready, setReady] = useState(false);
  const [editing, setEditing] = useState(false);
  const [focusReadOnly, setFocusReadOnly] = useState(false);
  const returning = useRef(false);

  /** Closes this window without handing anything back. */
  const closeWindow = useCallback(() => {
    void getCurrentWindow()
      .destroy()
      .catch(() => window.close());
  }, []);

  /** Hands the page back to its connection's strip, then closes this window. */
  const returnToTabs = useCallback(() => {
    if (returning.current) {
      return;
    }
    returning.current = true;
    void emit(RETURN_EVENT, { id: connectionId, view, alone: view })
      .catch(() => {
        // No event bus (a browser preview): closing still leaves the tab open.
      })
      .then(closeWindow);
  }, [closeWindow, connectionId, view]);

  // The session lives in the backend registry, so the window reads it back
  // before it paints: a page whose connection is gone has nothing to show and
  // hands itself back.
  useEffect(() => {
    let disposed = false;
    // The strip and page preferences are read from here, never written: the
    // window that owns this connection writes them.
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
      // The keys page reads one database, and this window has no tree to pick
      // one in: the database the page was showing came with it in the URL.
      if (view === 'keys') {
        const keyspace = useKeyspaceStore.getState();
        keyspace.ensureConn(connectionId, db);
        keyspace.setActiveDb(connectionId, db);
      }
      setReady(true);
    })();
    return () => {
      disposed = true;
    };
  }, [connectionId, db, load, restoreSessions, returnToTabs, view]);

  // Closing the window is the second way back: the reader gets the page on its
  // strip instead of a window they have to keep.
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

  // A session ended elsewhere leaves nothing to read, so the window goes with
  // it — the page it was showing has no connection left to sit on.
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

  useEffect(() => {
    const page = t(`subTabs.${view}`);
    document.title = profile ? `${page} · ${profile.name}` : page;
  }, [profile, t, view]);

  return (
    <div className="app app--window">
      <header className="window-bar" data-tauri-drag-region="deep">
        <span
          className={`window-bar__name${profile?.color ? ' window-bar__name--marked' : ''}`}
          style={markerStyle(profile?.color ?? null)}
        >
          <span className={`status-dot${live ? ' status-dot--live' : ''}`} aria-hidden="true" />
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
          <span className="window-bar__db">{t(`subTabs.${view}`)}</span>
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
          <div className="workspace__page">
            <TabPage
              profile={profile}
              runtime={runtime}
              page={view}
              onFront
              onEdit={ignore}
              onDelete={ignore}
              onDisconnect={ignore}
            />
          </div>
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

      <ToastViewport />
      <TooltipLayer />
    </div>
  );
}
