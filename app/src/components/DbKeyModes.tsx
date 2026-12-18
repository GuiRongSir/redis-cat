import { Clock3, Copy, ExternalLink, List, LogOut, Search, Star } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Input } from 'antd';

import { copyToClipboard } from '../lib/clipboard';
import type { SavedKey } from '../lib/types';
import { useEditionStore } from '../store/edition';
import { useLicenseNoticeStore } from '../store/licenseNotice';
import { useSavedKeysStore } from '../store/savedKeys';
import { KeyMark } from './KeyMark';
import { LicenseLimitNotice } from './LicenseLimitNotice';

export type DbKeyMode = 'keys' | 'favorites' | 'history';

interface DbKeyModesProps {
  connectionId: string;
  db: number;
  mode: DbKeyMode;
  onModeChange: (mode: DbKeyMode) => void;
  onOpenKey: (db: number, key: string) => void;
  onOpenKeyWindow?: (db: number, key: string) => void;
}

interface RowMenu {
  row: SavedKey;
  x: number;
  y: number;
}

const MODES: DbKeyMode[] = ['keys', 'favorites', 'history'];
/** Stable empty shelf: a fresh `[]` in a selector would retrigger useSyncExternalStore. */
const NO_ROWS: SavedKey[] = [];
const MODE_ICON = {
  keys: List,
  favorites: Star,
  history: Clock3,
};

/** The three equal-width shelves beneath a database: the live keyspace, the
 *  pinned shelf, or the visit history. The two saved shelves mirror the key
 *  rows 1:1, including the per-row overflow menu. */
export function DbKeyModes({
  connectionId,
  db,
  mode,
  onModeChange,
  onOpenKey,
  onOpenKeyWindow,
}: DbKeyModesProps) {
  const { t } = useTranslation();
  const favorites = useSavedKeysStore((state) => state.favorites[connectionId] ?? NO_ROWS);
  const history = useSavedKeysStore((state) => state.history[connectionId] ?? NO_ROWS);
  const limited = useEditionStore((state) => state.info?.edition !== 'pro');
  const register = useLicenseNoticeStore((state) => state.register);
  const [menu, setMenu] = useState<RowMenu | null>(null);
  // Each saved shelf owns its own draft and committed term: switching tabs
  // never carries either across, and a search only filters its own shelf.
  const [favoriteDraft, setFavoriteDraft] = useState('');
  const [favoriteQuery, setFavoriteQuery] = useState('');
  const [historyDraft, setHistoryDraft] = useState('');
  const [historyQuery, setHistoryQuery] = useState('');

  useEffect(() => {
    if (mode === 'keys') {
      return;
    }
    return register();
  }, [mode, register]);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('pointerdown', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
    };
  }, [menu]);

  const draft = mode === 'favorites' ? favoriteDraft : historyDraft;
  const setDraft = mode === 'favorites' ? setFavoriteDraft : setHistoryDraft;
  const query = mode === 'favorites' ? favoriteQuery : historyQuery;
  const setQuery = mode === 'favorites' ? setFavoriteQuery : setHistoryQuery;
  const term = query.trim().toLowerCase();
  const rows = (mode === 'favorites' ? favorites : history).filter(
    (row) => row.db === db && (term === '' || row.key.toLowerCase().includes(term)),
  );

  function commitQuery() {
    setQuery(draft);
  }

  async function removeRow(row: SavedKey) {
    if (mode === 'favorites') {
      await useSavedKeysStore
        .getState()
        .toggleFavorite(connectionId, row.db, row.key, row.keyType ?? 'none');
    } else {
      await useSavedKeysStore.getState().removeHistory(connectionId, row.db, row.key);
    }
  }

  return (
    <div className={`db-keymodes db-keymodes--${mode}`}>
      {mode !== 'keys' ? (
        <>
          <div className="db-keymodes__search">
            <div className="key-search">
              <div className="key-search__field">
                <Input
                  className="input"
                  variant="borderless"
                  value={draft}
                  aria-label={t('keyspace.search')}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      commitQuery();
                    }
                  }}
                  placeholder={t('keyspace.search')}
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>
              <button
                type="button"
                className="key-filter__go"
                aria-label={t('keyspace.search')}
                data-tooltip={t('keyspace.search')}
                onClick={commitQuery}
              >
                <Search size={13} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="db-keymodes__body" role="tabpanel">
            {rows.length > 0 ? (
              <div className="search-tree">
                {rows.map((row) => (
                  <div
                    key={row.id}
                    className="tree-row db-keymodes__row"
                    role="button"
                    tabIndex={0}
                    title={row.key}
                    onClick={() => onOpenKey(row.db, row.key)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onOpenKey(row.db, row.key);
                      }
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      setMenu({ row, x: event.clientX, y: event.clientY });
                    }}
                  >
                    <KeyMark type={row.keyType} />
                    <span className="tree-row__segment mono" title={row.key}>
                      {row.key}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="db-keymodes__empty">
                {t(
                  rows.length === 0 && term !== ''
                    ? 'keyspace.noMatch'
                    : mode === 'favorites'
                      ? 'keyspace.noFavorites'
                      : 'keyspace.noHistory',
                )}
              </p>
            )}
          </div>
          {limited ? (
            <LicenseLimitNotice
              text={t(
                mode === 'favorites'
                  ? 'settings.licenseLimitFavoriteKeys'
                  : 'settings.licenseLimitHistoryKeys',
              )}
            />
          ) : null}
        </>
      ) : null}
      <div className="db-keymodes__tabs" role="tablist" aria-label={t('keyspace.keyModes')}>
        {MODES.map((item) => {
          const Icon = MODE_ICON[item];
          return (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={mode === item}
              className={`db-keymodes__tab${mode === item ? ' db-keymodes__tab--on' : ''}`}
              title={t(`keyspace.keyMode.${item}`)}
              aria-label={t(`keyspace.keyMode.${item}`)}
              data-tooltip={t(`keyspace.keyMode.${item}`)}
              onClick={() => onModeChange(item)}
            >
              <Icon size={16} aria-hidden="true" />
            </button>
          );
        })}
      </div>
      {menu
        ? createPortal(
            <div
              className="key-filter__menu db-keymodes__menu"
              role="menu"
              style={{ left: Math.max(8, menu.x), top: menu.y }}
              onPointerDown={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="key-filter__option"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  onOpenKey(menu.row.db, menu.row.key);
                }}
              >
                {t('keyspace.open')}
              </button>
              {onOpenKeyWindow ? (
                <button
                  type="button"
                  className="key-filter__option"
                  role="menuitem"
                  onClick={() => {
                    setMenu(null);
                    onOpenKeyWindow(menu.row.db, menu.row.key);
                  }}
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  <span className="key-filter__option-label">{t('tabs.openInWindow')}</span>
                </button>
              ) : null}
              <span className="key-filter__more-sep" aria-hidden="true" />
              <button
                type="button"
                className="key-filter__option"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  void copyToClipboard(menu.row.key);
                }}
              >
                <Copy size={13} aria-hidden="true" />
                <span className="key-filter__option-label">{t('keyspace.copyKey')}</span>
              </button>
              <span className="key-filter__more-sep" aria-hidden="true" />
              <button
                type="button"
                className="key-filter__option"
                role="menuitem"
                onClick={() => {
                  setMenu(null);
                  void removeRow(menu.row);
                }}
              >
                {mode === 'favorites' ? (
                  <Star size={13} aria-hidden="true" />
                ) : (
                  <LogOut size={13} aria-hidden="true" />
                )}
                <span className="key-filter__option-label">
                  {t(mode === 'favorites' ? 'value.unfavorite' : 'keyspace.removeHistory')}
                </span>
              </button>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
