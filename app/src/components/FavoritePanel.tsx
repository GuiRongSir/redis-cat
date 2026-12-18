import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bookmark, Clock, Copy, Inbox, Pencil, Plus, RotateCcw, Search, Trash2, X } from 'lucide-react';

import { api, toIpcError } from '../lib/ipc';
import type { FavoriteCommand } from '../lib/types';
import { useFavoriteStore } from '../store/favorites';
import { useToastStore } from '../store/toast';
import { FavoriteEditorDialog } from './FavoriteEditorDialog';
import { RowConfirm, SUBJECT_SLOT } from './RowDeleteConfirm';
import { IconButton } from './ui';

/** A fixed, locale-independent stamp: 2026/11/23 20:17:12. */
function formatSaved(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** An open-lid bin: lucide's trash glyphs keep the lid shut. */
function TrashOpenIcon() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 6.6 17 3.2" />
      <path d="M9.2 2.4 12.7 1.5" />
      <path d="M5.5 7.5V19a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V7.5" />
      <path d="M10 11.5V17" />
      <path d="M14 11.5V17" />
    </svg>
  );
}

type BookmarkTab = 'connection' | 'shared';

interface BookmarkRef {
  item: FavoriteCommand;
  shared: boolean;
}

interface AnchoredBookmark extends BookmarkRef {
  anchor: DOMRect;
}

interface FavoritePanelProps {
  connectionId: string;
  onClose: () => void;
  /** Put a saved command on the active terminal's input line. */
  onInsert: (command: string) => void;
}

/**
 * The bookmark shelf docked to the right of the terminals. Its two tabs hold
 * connection bookmarks and independent shared copies; each has its own trash.
 * Everything is local app data — neither shelf talks to Redis.
 */
export function FavoritePanel({ connectionId, onClose, onInsert }: FavoritePanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const revision = useFavoriteStore((state) => state.revision);
  const bumpFavorites = useFavoriteStore((state) => state.bump);
  const [tab, setTab] = useState<BookmarkTab>('connection');
  const [trashOpen, setTrashOpen] = useState(false);
  const [items, setItems] = useState<FavoriteCommand[]>([]);
  const [sharedItems, setSharedItems] = useState<FavoriteCommand[]>([]);
  const [connTrash, setConnTrash] = useState<FavoriteCommand[]>([]);
  const [sharedTrash, setSharedTrash] = useState<FavoriteCommand[]>([]);
  const [query, setQuery] = useState('');
  const [editorOpen, setEditorOpen] = useState(false);
  /** Null while adding; the selected row and its shelf while editing. */
  const [editing, setEditing] = useState<BookmarkRef | null>(null);
  const [removing, setRemoving] = useState<AnchoredBookmark | null>(null);
  const [purging, setPurging] = useState<AnchoredBookmark | null>(null);
  /** The empty-trash question, anchored to the button that asked it. */
  const [clearing, setClearing] = useState<DOMRect | null>(null);

  const reload = useCallback(() => {
    Promise.all([
      api.favoriteList(connectionId),
      api.sharedFavoriteList(),
      api.favoriteTrashList(connectionId),
      api.sharedFavoriteTrashList(),
    ])
      .then(([active, shared, deleted, sharedDeleted]) => {
        setItems(active);
        setSharedItems(shared);
        setConnTrash(deleted);
        setSharedTrash(sharedDeleted);
      })
      .catch((error) => pushToast('error', toIpcError(error).message));
  }, [connectionId, pushToast, revision]);

  useEffect(() => {
    reload();
  }, [reload]);

  const rows = trashOpen
    ? tab === 'shared'
      ? sharedTrash
      : connTrash
    : tab === 'shared'
      ? sharedItems
      : items;
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) {
      return rows;
    }
    return rows.filter(
      (item) =>
        item.title.toLowerCase().includes(term) || item.command.toLowerCase().includes(term),
    );
  }, [rows, query]);

  function switchTab(next: BookmarkTab) {
    setTab(next);
    setTrashOpen(false);
    setQuery('');
  }

  function toggleTrash() {
    setTrashOpen((open) => !open);
    setQuery('');
  }

  function openEditor(ref: BookmarkRef | null) {
    setEditing(ref);
    setEditorOpen(true);
  }

  function save(title: string, command: string) {
    const label = title.trim();
    const text = command.trim();
    if (!label || !text) {
      return;
    }
    const shared = editing ? editing.shared : tab === 'shared';
    const task = editing
      ? shared
        ? api.sharedFavoriteUpdate(editing.item.id, label, text)
        : api.favoriteUpdate(connectionId, editing.item.id, label, text)
      : shared
        ? api.sharedFavoriteAdd(label, text)
        : api.favoriteAdd(connectionId, label, text);
    task
      .then(() => {
        setEditorOpen(false);
        setEditing(null);
        bumpFavorites();
      })
      .catch((error) => pushToast('error', toIpcError(error).message));
  }

  function run(task: Promise<unknown>, message: string) {
    task
      .then(() => {
        bumpFavorites();
        pushToast('success', message);
      })
      .catch((error) => pushToast('error', toIpcError(error).message));
  }

  function copyToShared(item: FavoriteCommand) {
    run(api.sharedFavoriteAdd(item.title, item.command), t('console.favoriteCopiedToShared'));
  }

  function moveToTrash(ref: BookmarkRef) {
    run(
      ref.shared
        ? api.sharedFavoriteTrash(ref.item.id)
        : api.favoriteTrash(connectionId, ref.item.id),
      t('console.favoriteTrashed'),
    );
  }

  function restore(ref: BookmarkRef) {
    run(
      ref.shared
        ? api.sharedFavoriteRestore(ref.item.id)
        : api.favoriteRestore(connectionId, ref.item.id),
      t('console.favoriteRestored'),
    );
  }

  function purge(ref: BookmarkRef) {
    run(
      ref.shared
        ? api.sharedFavoritePurge(ref.item.id)
        : api.favoritePurge(connectionId, ref.item.id),
      t('console.favoritePurged'),
    );
  }

  function clearTrash() {
    run(
      tab === 'shared'
        ? api.sharedFavoriteTrashClear()
        : api.favoriteTrashClear(connectionId),
      t('console.favoriteTrashCleared'),
    );
  }

  return (
    <>
      <aside className="favorite-panel" aria-label={t('console.favoriteTitle')}>
        <div className="favorite-panel__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'connection'}
            className={`favorite-panel__tab${tab === 'connection' ? ' is-on' : ''}`}
            onClick={() => switchTab('connection')}
          >
            {t('console.favoriteTabConnection')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'shared'}
            className={`favorite-panel__tab${tab === 'shared' ? ' is-on is-on--left' : ''}`}
            data-tooltip={t('console.favoriteSharedTip')}
            data-tooltip-title={t('console.favoriteShared')}
            data-tooltip-arrow=""
            onClick={() => switchTab('shared')}
          >
            {t('console.favoriteShared')}
          </button>
        </div>

        <div className="favorite-panel__top">
          <div className="favorite-panel__search">
            <Search size={13} aria-hidden="true" />
            <input
              value={query}
              placeholder={t('console.favoriteSearch')}
              aria-label={t('console.favoriteSearch')}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          {trashOpen ? null : (
            <button
              type="button"
              className="favorite-panel__add"
              aria-label={t('console.favoriteAddTitle')}
              data-tooltip={t('console.favoriteAddTitle')}
              onClick={() => openEditor(null)}
            >
              <Plus size={15} />
            </button>
          )}
        </div>

        <div className="favorite-panel__subhead">
          <span>
            {trashOpen
              ? t('console.favoriteTrashCount', {
                  count: tab === 'shared' ? sharedTrash.length : connTrash.length,
                })
              : tab === 'shared'
                ? t('console.favoriteSharedCount', { count: sharedItems.length })
                : t('console.favoriteCount', { count: items.length })}
          </span>
          <span className="favorite-panel__subhead-actions">
            {trashOpen ? (
              <button
                type="button"
                className="favorite-panel__clear"
                data-tooltip={t('console.favoriteClearTrash')}
                disabled={(tab === 'shared' ? sharedTrash : connTrash).length === 0}
                onClick={(event) => setClearing(event.currentTarget.getBoundingClientRect())}
              >
                {t('console.favoriteClearTrash')}
              </button>
            ) : null}
            <IconButton
              label={trashOpen ? t('console.favoriteBack') : t('console.favoriteTrash')}
              onClick={toggleTrash}
            >
              {trashOpen ? <Bookmark size={13} /> : <TrashOpenIcon />}
            </IconButton>
            <IconButton label={t('common.close')} onClick={onClose}>
              <X size={13} />
            </IconButton>
          </span>
        </div>

        {visible.length === 0 ? (
          <div className="favorite-panel__empty">
            <Inbox size={40} strokeWidth={1.2} aria-hidden="true" />
            <span>
              {query.trim()
                ? t('console.favoriteNoMatch')
                : trashOpen
                  ? t('console.favoriteTrashEmpty')
                  : tab === 'shared'
                    ? t('console.favoriteSharedEmpty')
                    : t('console.favoriteEmpty')}
            </span>
          </div>
        ) : (
          <ul className="favorite-panel__list">
            {visible.map((item) => {
              const ref: BookmarkRef = { item, shared: tab === 'shared' };
              return (
                <li
                  key={item.id}
                  className={`favorite-panel__item${trashOpen ? ' favorite-panel__item--trashed' : ''}`}
                >
                  <div className="favorite-panel__item-head">
                    <button
                      type="button"
                      className="favorite-panel__title"
                      data-tooltip={t('console.favoriteInsert')}
                      onClick={() => onInsert(item.command)}
                    >
                      {item.title}
                    </button>
                    <span className="favorite-panel__hover-actions">
                      {trashOpen ? (
                        <>
                          <IconButton
                            label={t('console.favoriteRestore')}
                            onClick={() => restore(ref)}
                          >
                            <RotateCcw size={12} />
                          </IconButton>
                          <IconButton
                            label={t('console.favoritePurge')}
                            onClick={(event) =>
                              setPurging({ ...ref, anchor: event.currentTarget.getBoundingClientRect() })
                            }
                          >
                            <Trash2 size={12} />
                          </IconButton>
                        </>
                      ) : (
                        <>
                          {tab === 'connection' ? (
                            <IconButton
                              label={t('console.favoriteCopyToShared')}
                              onClick={() => copyToShared(item)}
                            >
                              <Copy size={12} />
                            </IconButton>
                          ) : null}
                          <IconButton label={t('console.favoriteEditTitle')} onClick={() => openEditor(ref)}>
                            <Pencil size={12} />
                          </IconButton>
                          <IconButton
                            label={t('console.favoriteTrashAction')}
                            onClick={(event) =>
                              setRemoving({ ...ref, anchor: event.currentTarget.getBoundingClientRect() })
                            }
                          >
                            <Trash2 size={12} />
                          </IconButton>
                        </>
                      )}
                    </span>
                  </div>
                  <div className="favorite-panel__meta">
                    <Clock size={11} aria-hidden="true" />
                    <span className="mono">
                      {formatSaved(
                        trashOpen ? item.deletedAt ?? item.createdAt : item.createdAt,
                      )}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </aside>
      <FavoriteEditorDialog
        open={editorOpen}
        initial={editing?.item ?? null}
        onCancel={() => setEditorOpen(false)}
        onSave={save}
      />
      {removing ? (
        <RowConfirm
          anchor={removing.anchor}
          label={t('console.favoriteTrashAction')}
          subject={removing.item.title}
          question={t('console.favoriteTrashConfirm', { subject: SUBJECT_SLOT })}
          confirmLabel={t('console.favoriteTrashAction')}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            const ref = { item: removing.item, shared: removing.shared };
            setRemoving(null);
            moveToTrash(ref);
          }}
        />
      ) : null}
      {purging ? (
        <RowConfirm
          anchor={purging.anchor}
          label={t('console.favoritePurge')}
          subject={purging.item.title}
          question={t('console.favoritePurgeConfirm', { subject: SUBJECT_SLOT })}
          confirmLabel={t('console.favoritePurge')}
          onCancel={() => setPurging(null)}
          onConfirm={() => {
            const ref = { item: purging.item, shared: purging.shared };
            setPurging(null);
            purge(ref);
          }}
        />
      ) : null}
      {clearing ? (
        <RowConfirm
          anchor={clearing}
          label={t('console.favoriteClearTrash')}
          subject=""
          question={t('console.favoriteClearTrashConfirm')}
          confirmLabel={t('console.favoriteClearTrash')}
          onCancel={() => setClearing(null)}
          onConfirm={() => {
            setClearing(null);
            clearTrash();
          }}
        />
      ) : null}
    </>
  );
}
