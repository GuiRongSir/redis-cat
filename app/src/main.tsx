import type { UnlistenFn } from '@tauri-apps/api/event';
import React, { useEffect } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';
import { ConnectionWindow } from './components/ConnectionWindow';
import { KeyWindow } from './components/KeyWindow';
import { RowWindow } from './components/RowWindow';
import { ViewWindow } from './components/ViewWindow';
import { detachedKey, detachedRow, detachedTarget, detachedView } from './lib/windowTarget';
import { listenSavedKeysChanges } from './store/savedKeys';
import './i18n';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import { ThemeProvider } from './theme/ThemeProvider';

const container = document.getElementById('root');
if (!container) {
  throw new Error('Root container is missing');
}

/** Keeps every window's saved shelves in step with the shared app database. */
function SavedKeysSync() {
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void listenSavedKeysChanges()
      .then((off) => {
        if (disposed) {
          off();
        } else {
          unlisten = off;
        }
      })
      .catch(() => {
        // A browser preview has no event bus and no second window either.
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  return null;
}

// A key's window is built with the key in its URL, a connection's window with
// the connection, a page's window with the connection and the page, and a
// row's window with all three plus the row's address; every other window is the
// tabbed workspace. The narrower queries are read first: each carries the ones
// below it.
const rowWindow = detachedRow();
const keyWindow = rowWindow ? null : detachedKey();
const viewWindow = rowWindow || keyWindow ? null : detachedView();
const detached = rowWindow || keyWindow || viewWindow ? null : detachedTarget();

createRoot(container).render(
  <React.StrictMode>
    <SavedKeysSync />
    <ThemeProvider>
      {rowWindow ? (
        <RowWindow
          connectionId={rowWindow.connectionId}
          db={rowWindow.db}
          keyName={rowWindow.key}
          kind={rowWindow.kind}
          address={rowWindow.address}
          offset={rowWindow.offset}
        />
      ) : keyWindow ? (
        <KeyWindow
          connectionId={keyWindow.connectionId}
          db={keyWindow.db}
          keyName={keyWindow.key}
        />
      ) : viewWindow ? (
        <ViewWindow
          connectionId={viewWindow.connectionId}
          view={viewWindow.view}
          db={viewWindow.db}
        />
      ) : detached ? (
        <ConnectionWindow connectionId={detached.connectionId} view={detached.view} />
      ) : (
        <App />
      )}
    </ThemeProvider>
  </React.StrictMode>,
);
