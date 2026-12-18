import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CodeXml, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Input } from 'antd';

import { typeGlyph } from '../lib/keyType';
import type { KeyType } from '../lib/types';
import { useKeyspaceStore } from '../store/keyspace';
import { useToastStore } from '../store/toast';

/** Choices offered by the type dropdown ("all" stays implicit). */
const FILTER_TYPES: KeyType[] = ['string', 'hash', 'list', 'set', 'zset', 'stream', 'json'];

interface DbFilterRowProps {
  connectionId: string;
  /**
   * The database this row filters. Every expanded database owns a row, so its
   * terms are read and written against its own entry — a background database
   * keeps the filter you left on it and stays editable.
   */
  db: number;
  /** That database's committed terms, straight from its `DbEntry`. */
  search: string;
  filterType: KeyType | null;
  exact: boolean;
  /**
   * Whether this database reads `search` as a complete Redis glob instead of a
   * substring term — the mode the code mark in the suffix turns on. Pattern
   * mode keeps neither the type pill nor `exact`.
   */
  glob: boolean;
  /**
   * The profile's default `SCAN MATCH` pattern. Clearing this database's field
   * falls back to it instead of dropping to the unfiltered tree, and `*` (the
   * default) means there is nothing to fall back to.
   */
  defaultPattern: string;
  /**
   * Whether this is the database the panel acts on. Every open database keeps its
   * row, but only the current one carries the accent treatment, so several open
   * databases never stack into competing highlights.
   */
  current?: boolean;
  /**
   * Lets the panel forget this database's cached page-one fetch before the row
   * refetches, so its background re-seeding cannot skip the new view.
   */
  onFilterCommit: (db: number) => void;
}

/**
 * One database's filter row: the type pill, the committed search and whole-name
 * matching, with the pattern latch beside it. Filtering is explicit — typing
 * alone never filters; the 🔍 button or Enter commits.
 *
 * The code mark beside `Aa` picks how the field is read, in the place it always
 * holds. Search mode matches a term inside the index and keeps the type pill and
 * the `Aa` chip; pattern mode hands the text to `SCAN MATCH` exactly as typed,
 * so the field keeps the mark — lit — and 🔍, and nothing else. Switching drops
 * the committed terms, since a substring and a complete pattern never mean the
 * same text; the keys stand as they are until the next commit, because a mode
 * names nothing on its own.
 */
export function DbFilterRow({
  connectionId,
  db,
  search,
  filterType,
  exact,
  glob,
  defaultPattern,
  current = false,
  onFilterCommit,
}: DbFilterRowProps) {
  const { t } = useTranslation();
  const setActiveDb = useKeyspaceStore((state) => state.setActiveDb);
  const setSearch = useKeyspaceStore((state) => state.setSearch);
  const setFilters = useKeyspaceStore((state) => state.setFilters);
  const applyView = useKeyspaceStore((state) => state.applyView);
  const pushToast = useToastStore((state) => state.push);
  // Half-typed text lives in the row itself: each open database keeps its own
  // draft, and typing here never touches another database's committed term.
  const [draft, setDraft] = useState(search);
  // Committed text can change from outside (a key delete, a cleared filter), so
  // the draft follows it back.
  useEffect(() => {
    setDraft(search);
  }, [db, search]);
  // The type list is a drawer on the page layer, fixed to the pill's own edges.
  // The keys column scrolls its list of databases, and a drawer hung inside a
  // row adds its own height to that scroller: the column grows a scrollbar and
  // every row shrinks by its width. Portalled, the drawer measures nothing.
  const [typeMenu, setTypeMenu] = useState<{
    left: number;
    top: number;
  } | null>(null);
  const typeMenuOpen = typeMenu !== null;
  const typeZoneRef = useRef<HTMLDivElement>(null);
  const typeListRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  /** A close held back, so the pointer can cross the gap into the list. */
  const closeTimer = useRef<number | null>(null);

  function holdTypeMenu() {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }

  function openTypeMenu() {
    holdTypeMenu();
    const rect = pillRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    setTypeMenu({ left: rect.left, top: rect.bottom + 4 });
  }

  function closeTypeMenu() {
    holdTypeMenu();
    setTypeMenu(null);
  }

  function releaseTypeMenu() {
    holdTypeMenu();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setTypeMenu(null);
    }, 140);
  }

  useEffect(
    () => () => {
      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current);
      }
    },
    [],
  );

  // Any press outside the drawer dismisses it, as do Escape and a page that
  // moves out from under its anchor.
  useEffect(() => {
    if (!typeMenuOpen) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (typeZoneRef.current?.contains(target) || typeListRef.current?.contains(target)) {
        return;
      }
      setTypeMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setTypeMenu(null);
      }
    };
    const dismiss = () => setTypeMenu(null);
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [typeMenuOpen]);

  // Working on a database you had not opened makes it the current one, so the
  // row tools and the batch bar follow the row you are actually editing.
  function runSearch() {
    setActiveDb(connectionId, db);
    onFilterCommit(db);
    const text = draft.trim();
    const pattern = defaultPattern.trim();
    // An emptied field says "nothing of my own", which this profile answers with
    // its default pattern rather than with the whole keyspace. A committed type
    // is a narrowing of its own and is left standing.
    if (!text && pattern && pattern !== '*' && filterType === null) {
      setFilters(connectionId, db, null, false, true);
      setSearch(connectionId, db, pattern);
      setDraft(pattern);
    } else {
      setSearch(connectionId, db, draft);
    }
    void applyView(connectionId, db);
  }

  function chooseType(type: KeyType | null) {
    setActiveDb(connectionId, db);
    onFilterCommit(db);
    setFilters(connectionId, db, type, exact, glob);
    closeTypeMenu();
    void applyView(connectionId, db);
  }

  function toggleExact() {
    setActiveDb(connectionId, db);
    onFilterCommit(db);
    // Whole-name matching and a pattern answer the same question, so switching
    // one on releases the other.
    setFilters(connectionId, db, filterType, !exact, false);
    void applyView(connectionId, db);
  }

  // Either mode authors the whole field, so a switch starts from a clean slate:
  // committed terms are dropped rather than reinterpreted under the new syntax,
  // and the toast names the mode now in force. The code mark is both the way in
  // and — lit, inside the field — the way back.
  function switchMode() {
    const next = !glob;
    // Only a narrowing that is actually in force changes what is listed when the
    // terms are dropped; a bare field names nothing yet, so the keys stay as
    // they are and the new mode is read at the next commit.
    const narrowing = search.trim().length > 0 || filterType !== null;
    setActiveDb(connectionId, db);
    onFilterCommit(db);
    setFilters(connectionId, db, null, false, next);
    setSearch(connectionId, db, '');
    setDraft('');
    closeTypeMenu();
    if (narrowing) {
      void applyView(connectionId, db);
    }
    // The mode is a state change, not a warning: the notice carries a check
    // mark rather than the alert glyph antd gives an `info` line.
    pushToast(
      'success',
      t('keyspace.switchedToMode', {
        mode: t(next ? 'keyspace.modeMatch' : 'keyspace.modeSearch'),
      }),
    );
  }

  return (
    <div
      className={`db-row__filter${current ? '' : ' db-row__filter--idle'}${
        glob ? ' db-row__filter--pattern' : ''
      }`}
    >
      {/* Search mode keeps the type pill and the term it filters; pattern mode
          keeps the field alone, because a pattern states its own extent. */}
      {glob ? null : (
        <div
          className="key-filter__type"
          ref={typeZoneRef}
          role="group"
          aria-label={t('keyspace.filterType')}
          /* Hover reveals the type list (leaving the pill and its drawer
             dismisses it); click still toggles. */
          onMouseEnter={openTypeMenu}
          onMouseLeave={releaseTypeMenu}
        >
          <button
            type="button"
            className={`value-type key-filter__pill value-type--${filterType ?? 'none'}`}
            ref={pillRef}
            aria-haspopup="listbox"
            aria-expanded={typeMenuOpen}
            aria-label={t('keyspace.filterType')}
            data-tooltip={t('keyspace.filterType')}
            onClick={() => (typeMenuOpen ? closeTypeMenu() : openTypeMenu())}
          >
            {/* One fixed-width glyph keeps the joined control the same size for
                every type (A = all types). */}
            {filterType ? typeGlyph(filterType) : 'A'}
          </button>
        </div>
      )}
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
                runSearch();
              }
            }}
            placeholder={t(glob ? 'keyspace.matchPlaceholder' : 'keyspace.searchPlaceholder')}
            spellCheck={false}
            autoComplete="off"
          />
          {glob ? null : (
            <button
              type="button"
              className={`key-filter__affix key-filter__affix--inside${
                exact ? ' key-filter__affix--on' : ''
              }`}
              aria-pressed={exact}
              aria-label={t(exact ? 'keyspace.exactOn' : 'keyspace.exactOff')}
              data-tooltip={t(exact ? 'keyspace.exactOn' : 'keyspace.exactOff')}
              onClick={toggleExact}
            >
              Aa
            </button>
          )}
        </div>
        {/* The pattern latch keeps this very place in either mode; lit, it says
            the term is read as a complete glob — and pressed again, it is the
            way back. */}
        <button
          type="button"
          className={`key-filter__affix key-filter__affix--code${
            glob ? ' key-filter__affix--on' : ''
          }`}
          aria-pressed={glob}
          aria-label={t('keyspace.modeMatch')}
          data-tooltip={t('keyspace.switchMode', {
            mode: t(glob ? 'keyspace.modeSearch' : 'keyspace.modeMatch'),
          })}
          onClick={switchMode}
        >
          <CodeXml size={12} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="key-filter__go"
          aria-label={t('keyspace.search')}
          data-tooltip={t('keyspace.search')}
          onClick={runSearch}
        >
          <Search size={13} aria-hidden="true" />
        </button>
      </div>
      {/* The type list, on the page layer: it rides the pill's own corner, so the
          keys column's scroller never has to make room for it. */}
      {!glob && typeMenu
        ? createPortal(
            <div
              className="key-filter__menu key-filter__type-menu"
              role="listbox"
              ref={typeListRef}
              style={{ left: typeMenu.left, top: typeMenu.top }}
              onMouseEnter={holdTypeMenu}
              onMouseLeave={releaseTypeMenu}
            >
              <button
                type="button"
                className={`key-filter__option${!filterType ? ' key-filter__option--on' : ''}`}
                role="option"
                aria-selected={!filterType}
                onClick={() => chooseType(null)}
              >
                <span className="value-type value-type--none key-filter__badge">A</span>
                <span className="key-filter__option-label">{t('keyspace.filterTypeAll')}</span>
              </button>
              {FILTER_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  className={`key-filter__option${
                    filterType === type ? ' key-filter__option--on' : ''
                  }`}
                  role="option"
                  aria-selected={filterType === type}
                  onClick={() => chooseType(type)}
                >
                  <span className={`value-type value-type--${type} key-filter__badge`}>
                    {typeGlyph(type)}
                  </span>
                  <span className="key-filter__option-label">{type.toUpperCase()}</span>
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
