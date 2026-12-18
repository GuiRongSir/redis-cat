import { Loader2, Lock, SquareArrowOutDownLeft } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { rawSamples } from '../lib/decode';
import {
  pageRowSubjects,
  rowWriteOps,
  type EditableRowKind,
  type RowEdit,
  type RowSubject,
} from '../lib/rowDraft';
import { autoPickDecoder, resolveDecoder, resolveViewer } from '../lib/formatChoices';
import { sniffDecoder } from '../lib/sniff';
import { readValueView } from '../lib/valueView';
import type { ViewerFormat } from '../lib/viewer';
import { RETURN_EVENT, type ReturnRequest } from '../lib/windowTarget';
import { useConnectionStore } from '../store/connections';
import { useFormatChoiceStore } from '../store/formatChoices';
import { useUiStore } from '../store/ui';
import { useValueStore, valueEntryId } from '../store/value';
import { setPreferencesWritable } from '../store/workspace';
import { ConnectionDialog } from './ConnectionDialog';
import { ToastViewport } from './Feedback';
import { TooltipLayer } from './TooltipLayer';
import { markerStyle } from './ui';
import { RowPane } from './ValuePanel';

interface RowWindowProps {
  connectionId: string;
  /** The database the key lives in; the name alone would not say it. */
  db: number;
  keyName: string;
  kind: EditableRowKind;
  /** The row, addressed the way the grid that opened it names it. */
  address: string;
  /** The page it sat on: a collection is read one window at a time. */
  offset: number;
}

/**
 * One row in a window of its own.
 *
 * A row is not a tab: it is the pane a grid opens over itself, named by a
 * position, a member or a field. So the window carries that address and the
 * page it sat on, reads the key back from the backend registry, fetches that
 * same window of the collection and hands the one row to the same pane the tab
 * would have shown. Nothing of the grid travels with it.
 *
 * Saving writes the row and lets the window go — a saved row is done with, the
 * way it is in a tab. Closing the window instead hands the row back to the
 * page it came from, which reopens the pane on it.
 */
export function RowWindow({ connectionId, db, keyName, kind, address, offset }: RowWindowProps) {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const locale = useUiStore((state) => state.locale);
  const load = useConnectionStore((state) => state.load);
  const restoreSessions = useConnectionStore((state) => state.restoreSessions);
  const profile = useConnectionStore(
    (state) => state.profiles.find((entry) => entry.id === connectionId) ?? null,
  );
  const entryId = valueEntryId(connectionId, db, keyName);

  const [row, setRow] = useState<RowSubject | null>(null);
  const [reading, setReading] = useState<{ decoderId: string; viewer: ViewerFormat } | null>(null);
  const [editing, setEditing] = useState(false);
  const [focusReadOnly, setFocusReadOnly] = useState(false);
  const returning = useRef(false);

  /** Closes this window without handing anything back. */
  const closeWindow = useCallback(() => {
    void getCurrentWindow()
      .destroy()
      .catch(() => window.close());
  }, []);

  /**
   * Hands the row back to the page it came from, then closes this window. A row
   * that was not found hands back only its key: there is no row left to open.
   */
  const returnToTabs = useCallback(
    (withRow = true) => {
      if (returning.current) {
        return;
      }
      returning.current = true;
      const payload: ReturnRequest = {
        id: connectionId,
        view: 'keys',
        key: { db, key: keyName },
        ...(withRow ? { row: { db, key: keyName, kind, address, offset } } : {}),
      };
      void emit(RETURN_EVENT, payload)
        .catch(() => {
          // No event bus (a browser preview): closing still leaves the tab open.
        })
        .then(closeWindow);
    },
    [address, closeWindow, connectionId, db, keyName, kind, offset],
  );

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
      if (!found || state.runtimes[connectionId]?.status !== 'connected') {
        returnToTabs(false);
        return;
      }
      // The row is read the way the grid reads it: the first window of the key,
      // then the one the row sat on. A row the key no longer holds hands back
      // the key alone.
      const store = useValueStore.getState();
      await store.load(connectionId, db, keyName);
      if (disposed) {
        return;
      }
      if (offset > 0) {
        await store.loadPage(entryId, offset);
        if (disposed) {
          return;
        }
      }
      const page = useValueStore.getState().entries[entryId]?.envelope?.page ?? null;
      if (page === null) {
        returnToTabs(false);
        return;
      }
      const at = pageRowSubjects(page).find((candidate) => candidate.address === address);
      if (at === undefined) {
        returnToTabs(false);
        return;
      }
      const view = readValueView(keyName);
      const choice = useFormatChoiceStore.getState();
      const remembered = view.decoder;
      setRow(at.subject);
      setReading({
        decoderId: remembered
          ? resolveDecoder(remembered, choice.decoders)
          : autoPickDecoder(
              sniffDecoder(rawSamples(page) ?? []),
              choice.decoders,
              choice.autoDecoders,
            ),
        viewer:
          at.subject.kind === 'stream'
            ? 'json'
            : view.viewer
              ? resolveViewer(view.viewer, choice.viewers)
              : 'raw',
      });
    })();
    return () => {
      disposed = true;
    };
  }, [address, connectionId, db, entryId, keyName, load, offset, restoreSessions, returnToTabs]);

  // Closing the window is the second way back: the reader gets the row's pane
  // in the tab instead of a window they have to keep.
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

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  useEffect(() => {
    document.title = profile ? `${keyName} · ${profile.name}` : keyName;
  }, [keyName, profile]);

  /**
   * Writes the row and lets the window go. A refusal leaves the window — and
   * the draft — where they are, so the edit can be fixed and written again.
   */
  async function save(next: RowEdit) {
    if (row === null) {
      return;
    }
    const ops = rowWriteOps(row, keyName, next);
    if (ops === null) {
      return;
    }
    const store = useValueStore.getState();
    const ok =
      ops.length === 1
        ? await store.write(entryId, ops[0])
        : await store.writeMany(entryId, ops);
    if (ok) {
      closeWindow();
    }
  }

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
          <span className="window-bar__title mono">{keyName}</span>
          <span className="window-bar__db mono">db{db}</span>
        </span>
        <button
          type="button"
          className="window-bar__back"
          aria-label={t('window.returnToTabs')}
          data-tooltip={t('window.returnToTabs')}
          onClick={() => returnToTabs()}
        >
          <SquareArrowOutDownLeft size={13} aria-hidden="true" />
        </button>
      </header>

      {!profile || row === null || reading === null ? (
        <div className="workspace__state">
          <Loader2 size={16} className="spin" aria-hidden="true" />
          <span>{t('window.opening')}</span>
        </div>
      ) : (
        <main className="row-window">
          <RowPane
            profile={row.kind === 'stream' ? { ...profile, readOnly: true } : profile}
            db={db}
            keyName={keyName}
            row={row}
            metaFields={
              row.kind === 'stream'
                ? [
                    {
                      label: t('stream.colId'),
                      mono: true,
                      value: (
                        <>
                          <button
                            type="button"
                            className="stream-id-pill"
                            title={t('stream.copyIdHint')}
                            data-tooltip={t('stream.copyIdHint')}
                            aria-label={t('stream.copyId')}
                            onClick={() => void copyToClipboard(row.streamId ?? '')}
                          >
                            {row.streamId}
                          </button>
                          <span className="stream-detail-time">{row.streamTime}</span>
                        </>
                      ),
                    },
                  ]
                : undefined
            }
            decoderId={reading.decoderId}
            viewer={reading.viewer}
            onClose={closeWindow}
            onSave={(next) => void save(next)}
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

      <ToastViewport />
      <TooltipLayer />
    </div>
  );
}
