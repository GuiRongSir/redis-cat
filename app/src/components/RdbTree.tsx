import { Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatBytes } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import { RDB_DELIMITER, rdbKeyId, treeQuery } from '../lib/rdb';
import {
  buildTreeRows,
  dbRowKey,
  isKeyLeaf,
  levelKey,
  type RdbLevel,
  type RdbLevels,
} from '../lib/rdbTree';
import type { IpcError, KeyType, RdbKey, RdbReport, RdbTreeNode } from '../lib/types';
import { useVirtualRows } from '../lib/useVirtualRows';
import { FolderMark } from './FolderMark';
import { KeyMark } from './KeyMark';
import { Caret } from './ui';

/** Fixed row height in px — must match the `.tree-scroll` row CSS. */
const ROW_HEIGHT = 28;
/** Extra rows rendered beyond the viewport edges. */
const OVERSCAN = 8;
/** Horizontal indent per tree depth. */
const INDENT = 15;

interface RdbTreeProps {
  /** The dump being browsed; a new one replaces every level read so far. */
  report: RdbReport;
  /** The pinned database, or null to start the tree at the databases. */
  db: number | null;
  search: string;
  keyType: KeyType | null;
  selectedId: string | null;
  onSelect: (key: RdbKey) => void;
}

/**
 * The dump's keys folded into prefixes, one level at a time.
 *
 * A level is read on demand and never whole: the first window arrives when the
 * folder opens, and a level that reports more keeps a load-more row at its end.
 * Only the visible slice of the flattened tree is ever in the DOM, so a folder
 * holding a hundred thousand keys costs one window and one screen of rows.
 */
export function RdbTree({ report, db, search, keyType, selectedId, onSelect }: RdbTreeProps) {
  const { t } = useTranslation();
  const [levels, setLevels] = useState<RdbLevels>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState<IpcError | null>(null);
  // Bumped whenever the filters change, so an answer describing a level that
  // no longer exists is dropped instead of landing in a level that does.
  const generation = useRef(0);
  const inFlight = useRef(new Set<string>());
  // The levels as last written. State alone cannot answer "is this level
  // already in hand?" inside the walk below, which runs between renders.
  const levelsRef = useRef<RdbLevels>({});

  const load = useCallback(
    async (target: number, prefix: string, offset: number): Promise<RdbLevel | null> => {
      const key = levelKey(target, prefix);
      const fresh = offset === 0 ? levelsRef.current[key] : undefined;
      if (fresh) {
        return fresh;
      }
      if (inFlight.current.has(key)) {
        return null;
      }
      inFlight.current.add(key);
      const ticket = generation.current;
      setBusy((prev) => new Set(prev).add(key));
      try {
        const page = await api.rdbTree(treeQuery({ db: target, prefix, search, keyType, offset }));
        if (ticket !== generation.current) {
          return null;
        }
        const held = offset === 0 ? null : levelsRef.current[key];
        const nodes = held ? [...held.nodes, ...page.nodes] : page.nodes;
        const level: RdbLevel = { nodes, hasMore: page.hasMore };
        levelsRef.current = { ...levelsRef.current, [key]: level };
        setLevels(levelsRef.current);
        setError(null);
        return level;
      } catch (cause) {
        if (ticket === generation.current) {
          setError(toIpcError(cause));
        }
        return null;
      } finally {
        inFlight.current.delete(key);
        if (ticket === generation.current) {
          setBusy((prev) => {
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }
      }
    },
    [search, keyType],
  );

  /**
   * Open a folder, and keep opening while each level it uncovers holds nothing
   * but one folder. A dump often spends a delimiter on every part of a name —
   * `api_cache:` then `function:` then the key — and asking the reader to click
   * each of those segments says nothing the full name has not already said.
   * The walk stops at the first level that branches, that has more behind it,
   * or that ends in a key.
   */
  const expandChain = useCallback(
    async (target: number, prefix: string) => {
      let level = await load(target, prefix, 0);
      while (level) {
        if (level.hasMore || level.nodes.length !== 1) {
          return;
        }
        const only = level.nodes[0];
        if (isKeyLeaf(only)) {
          return;
        }
        setExpanded((prev) => new Set(prev).add(levelKey(target, only.prefix)));
        level = await load(target, `${only.prefix}${RDB_DELIMITER}`, 0);
      }
    },
    [load],
  );

  // New filters make every level read again: the rows they described are gone.
  // A different dump invalidates them for the same reason, and its offsets name
  // values in a file that is no longer open.
  useEffect(() => {
    generation.current += 1;
    inFlight.current.clear();
    levelsRef.current = {};
    setLevels({});
    setExpanded(new Set());
    setBusy(new Set());
    setError(null);

    if (db !== null) {
      void expandChain(db, '');
      return;
    }
    // A search or a type filter keeps only what it matches, so a column of
    // closed databases would show none of it. Every database that still holds
    // keys opens onto its first level — and on down while that level is a
    // single folder — so the matches are what the tree opens on.
    if (!report || (search.trim() === '' && keyType === null)) {
      return;
    }
    for (const entry of report.databases) {
      if (entry.keys === 0) {
        continue;
      }
      setExpanded((prev) => new Set(prev).add(dbRowKey(entry.db)));
      void expandChain(entry.db, '');
    }
  }, [report, db, search, keyType, expandChain]);

  function toggle(key: string) {
    if (expanded.has(key)) {
      setExpanded((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      return false;
    }
    setExpanded((prev) => new Set(prev).add(key));
    return true;
  }

  function toggleDatabase(target: number) {
    if (toggle(dbRowKey(target))) {
      void expandChain(target, '');
    }
  }

  function toggleNode(target: number, node: RdbTreeNode) {
    if (toggle(levelKey(target, node.prefix))) {
      void expandChain(target, `${node.prefix}${RDB_DELIMITER}`);
    }
  }

  const rows = useMemo(
    () =>
      buildTreeRows({
        databases: report.databases,
        db,
        levels,
        expanded,
        delimiter: RDB_DELIMITER,
      }),
    [report, db, levels, expanded],
  );
  const { scrollRef, window } = useVirtualRows({
    count: rows.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
  });

  const root = db === null ? null : levels[levelKey(db, '')];
  if (rows.length === 0 || (root && root.nodes.length === 0 && !root.hasMore)) {
    return <p className="rdb-tree__empty">{t('rdb.emptyKeys')}</p>;
  }

  const slice = rows.slice(window.startIndex, window.endIndex);

  return (
    <>
      {error ? <p className="rdb-error">{error.message}</p> : null}
      <div className="tree-scroll rdb-tree" ref={scrollRef} role="group">
        <div className="tree-spacer" style={{ height: window.padTop }} aria-hidden="true" />
        {slice.map((row) => {
          if (row.kind === 'db') {
            return (
              <div
                key={row.id}
                className="tree-row"
                style={{ paddingLeft: 8 }}
                role="treeitem"
                aria-expanded={row.open}
                onClick={() => toggleDatabase(row.db)}
              >
                <span className="tree-row__check-spacer" aria-hidden="true" />
                <button
                  type="button"
                  className="tree-row__chevron"
                  aria-label={t('rdb.expandCollapse')}
                  aria-expanded={row.open}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleDatabase(row.db);
                  }}
                >
                  <Caret open={row.open} size={7} />
                </button>
                <span className="tree-row__icon" aria-hidden="true">
                  <FolderMark />
                </span>
                <span className="tree-row__segment mono">{`db${row.db}`}</span>
                <span className="tree-row__count mono">{row.keys.toLocaleString()}</span>
              </div>
            );
          }
          if (row.kind === 'loadmore') {
            const key = levelKey(row.db, row.prefix);
            const paging = busy.has(key);
            const ready = levels[key];
            return (
              <div
                key={row.id}
                className="tree-loadmore"
                style={{ paddingLeft: 8 + row.depth * INDENT }}
              >
                <button
                  type="button"
                  className="keyspace__loadmore"
                  disabled={paging}
                  onClick={() => void load(row.db, row.prefix, ready?.nodes.length ?? 0)}
                >
                  <Loader2 size={13} className={paging ? 'spin' : undefined} aria-hidden="true" />
                  {t('rdb.loadMore')}
                </button>
              </div>
            );
          }
          if (row.kind === 'loading') {
            return (
              <div
                key={row.id}
                className="tree-loading-row"
                style={{ paddingLeft: 8 + row.depth * INDENT }}
              >
                <Loader2 size={13} className="spin" aria-hidden="true" />
              </div>
            );
          }

          const node = row.node;
          const leaf = isKeyLeaf(node);
          const selected = node.key !== null && rdbKeyId(node.key) === selectedId;
          const hint = node.isKey && node.keyCount > 1 ? t('rdb.alsoKey') : undefined;
          return (
            <div
              key={row.id}
              className={`tree-row${selected ? ' tree-row--active' : ''}`}
              style={{ paddingLeft: 8 + row.depth * INDENT }}
              role="treeitem"
              aria-expanded={leaf ? undefined : row.open}
              tabIndex={leaf ? 0 : -1}
              onClick={() => {
                if (leaf && node.key) {
                  onSelect(node.key);
                } else {
                  toggleNode(row.db, node);
                }
              }}
              onKeyDown={
                leaf
                  ? (event) => {
                      if ((event.key === 'Enter' || event.key === ' ') && node.key) {
                        event.preventDefault();
                        onSelect(node.key);
                      }
                    }
                  : undefined
              }
            >
              <span className="tree-row__check-spacer" aria-hidden="true" />
              {leaf ? (
                <span className="tree-row__chevron" aria-hidden="true" />
              ) : (
                <button
                  type="button"
                  className="tree-row__chevron"
                  aria-label={t('rdb.expandCollapse')}
                  aria-expanded={row.open}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleNode(row.db, node);
                  }}
                >
                  <Caret open={row.open} size={7} />
                </button>
              )}
              {leaf ? (
                <KeyMark type={node.keyType} />
              ) : (
                <span className="tree-row__icon" aria-hidden="true">
                  <FolderMark />
                </span>
              )}
              <span className="tree-row__segment mono" title={node.prefix}>
                {node.segment}
              </span>
              {hint ? <span className="tree-row__flag">{hint}</span> : null}
              <span className="tree-row__count mono">
                {leaf ? formatBytes(node.bytes) : node.keyCount.toLocaleString()}
              </span>
            </div>
          );
        })}
        <div className="tree-spacer" style={{ height: window.padBottom }} aria-hidden="true" />
      </div>
    </>
  );
}
