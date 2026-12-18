import { Loader2, Lock, SquareArrowOutDownLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';

import { RETURN_EVENT } from '../lib/windowTarget';
import { useConnectionStore } from '../store/connections';
import { useKeyspaceStore } from '../store/keyspace';
import { useUiStore } from '../store/ui';
import { setPreferencesWritable } from '../store/workspace';
import { ConnectionDialog } from './ConnectionDialog';
import { ToastViewport } from './Feedback';
import { TooltipLayer } from './TooltipLayer';
import { markerStyle } from './ui';
import { ValuePanel } from './ValuePanel';

interface KeyWindowProps {
  connectionId: string;
  /** The database the key lives in; the name alone would not say it. */
  db: number;
  keyName: string;
}

/**
 * One key in a window of its own. It carries no strip and no tree: the
 * connection, the database and the key all arrive in the window's URL, while
 * the session itself is read back from the backend registry the tabbed window
 * shares.
 *
 * Closing the window is the way back — the key returns to the inspector strip
 * on the database it was opened from. Closing the key inside the window (its ✕,
 * or deleting the key) leaves nothing to hand back, so the window simply goes.
 */
export function KeyWindow({ connectionId, db, keyName }: KeyWindowProps) {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const locale = useUiStore((state) => state.locale);
  const load = useConnectionStore((state) => state.load);
  const restoreSessions = useConnectionStore((state) => state.restoreSessions);
  const profile = useConnectionStore(
    (state) => state.profiles.find((entry) => entry.id === connectionId) ?? null,
  );
  const selected = useKeyspaceStore(
    (state) => state.conns[connectionId]?.selectedKey ?? null,
  );

  const [ready, setReady] = useState(false);
  const [editing, setEditing] = useState(false);
  const [focusReadOnly, setFocusReadOnly] = useState(false);
  const returning = useRef(false);
  const shownKey = selected?.key ?? keyName;

  /** Closes this window without handing anything back. */
  const closeWindow = useCallback(() => {
    void getCurrentWindow()
      .destroy()
      .catch(() => window.close());
  }, []);

  /** Hands the key back to the inspector strip, then closes this window. */
  const returnToTabs = useCallback(() => {
    if (returning.current) {
      return;
    }
    returning.current = true;
    const current = useKeyspaceStore.getState().conns[connectionId]?.selectedKey;
    void emit(RETURN_EVENT, {
      id: connectionId,
      view: 'keys',
      key: { db: current?.db ?? db, key: current?.key ?? keyName },
    })
      .catch(() => {
        // No event bus (a browser preview): closing still leaves the tab open.
      })
      .then(closeWindow);
  }, [closeWindow, connectionId, db, keyName]);

  // The session lives in the backend registry, so the window reads it back
  // before it paints: a window whose connection is gone has nothing to show and
  // hands itself back.
  useEffect(() => {
    let disposed = false;
    // The strip and page preferences are read from here, never written: the
    // tabbed window owns that file.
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
      keyspace.ensureConn(connectionId, db);
      // The database is expanded and focused here, where nobody had to click
      // it: the window exists to show this one key.
      keyspace.setActiveDb(connectionId, db);
      keyspace.selectKey(connectionId, db, keyName);
      setReady(true);
    })();
    return () => {
      disposed = true;
    };
  }, [connectionId, db, keyName, load, restoreSessions, returnToTabs]);

  // Closing the window is the second way back: the reader gets the key's tab
  // instead of a window they have to keep.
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
  // it — there is no tab of this connection left to return to.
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

  // A key closed inside the window — its ✕, or a delete that took it away — is
  // not a key to hand back: the window has shown all it can.
  useEffect(() => {
    if (ready && selected === null) {
      closeWindow();
    }
  }, [closeWindow, ready, selected]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  useEffect(() => {
    document.title = profile ? `${shownKey} · ${profile.name}` : shownKey;
  }, [profile, shownKey]);

  return (
    <div className="app app--window">
      <header className="window-bar" data-tauri-drag-region="deep">
        <span
          className={`window-bar__name${profile?.color ? ' window-bar__name--marked' : ''}`}
          style={markerStyle(profile?.color ?? null)}
        >
          <span className="status-dot status-dot--live" aria-hidden="true" />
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
          <span className="window-bar__crumbs">
            <span className="window-bar__crumb">{profile?.name ?? t('app.name')}</span>
            <span className="window-bar__crumb-sep" aria-hidden="true">
              ›
            </span>
            <span className="window-bar__crumb">{t('subTabs.keys')}</span>
            <span className="window-bar__crumb-sep" aria-hidden="true">
              ›
            </span>
            <span className="window-bar__crumb mono">db{db}</span>
            <span className="window-bar__crumb-sep" aria-hidden="true">
              ›
            </span>
            <span className="window-bar__crumb window-bar__crumb--last mono">{shownKey}</span>
          </span>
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
        <main className="key-window">
          <ValuePanel profile={profile} />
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