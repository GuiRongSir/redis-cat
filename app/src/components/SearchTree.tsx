import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox } from 'antd';
import {
  ArrowRightLeft,
  CheckSquare,
  ChevronRight,
  Clock,
  Copy,
  Download,
  Eye,
  ListChecks,
  Pencil,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';

import { copyToClipboard } from '../lib/clipboard';
import { humanizeTtl } from '../lib/format';
import { useVirtualRows } from '../lib/useVirtualRows';
import type { KeySummary, KeyType } from '../lib/types';
import { useBatchStore, EMPTY_KEYS, type BatchSection } from '../store/batch';
import { useKeyspaceStore } from '../store/keyspace';
import { useInspectorStore } from '../store/inspector';
import { DeleteRowsDialog } from './DeleteRowsDialog';
import type { DeleteRequest } from './DeleteRowsDialog';
import { FolderMark } from './FolderMark';
import type { KeyOp } from './KeyOpsDialogs';
import { KeyMark } from './KeyMark';
import { RowTools } from './RowTools';
import { Caret, CursorMenu, type CursorMenuItem } from './ui';

interface SearchTreeProps {
  connectionId: string;
  db: number;
  /** Loaded search hits, already filtered and paged by the backend. */
  rows: KeySummary[];
  delimiter: string;
  readOnly?: boolean;
  /** Only the active database exposes batch checkboxes. */
  batchEnabled?: boolean;
  /** Current query; a change unfolds every folder again. */
  query: string;
  /**
   * Flat browse mode (the connection's `defaultKeyView: "flat"`): one row per
   * key with its full name and no folder levels — for search hits exactly as for
   * an unfiltered page. A tree-view connection folds both by the delimiter.
   */
  flat?: boolean;
  /** More hits exist behind `rows`, so reaching the end asks for the next page. */
  hasMore?: boolean;
  /** A page is already on its way; the end signal waits for it. */
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /** Turns bulk mode on; the row menu's batch items are idle without it. */
  onEnterBatch?: () => void;
  /** Leaves bulk mode and drops the selection, like the database's own menu. */
  onExitBatch?: () => void;
  /** Selects the whole current view, the way the database's own menu does. */
  onSelectAll?: () => void;
  onClearSelection?: () => void;
  /**
   * Opens the batch panel on one action over these hits: the whole subtree a
   * folder stands for, or the single key a leaf names. This view only ever
   * acts on the hits it shows, never on keys the query filtered out.
   */
  onActOn?: (keys: string[], section: BatchSection, seed?: string) => void;
  /**
   * Opens the dialog that acts on the single key this leaf names; a folder
   * keeps going through {@link onActOn}, whose group covers its whole subtree.
   */
  onKeyOp?: (op: KeyOp, key: string, keyType?: KeyType | null) => void;
  /** Ticks these hits without opening a group: the row's own shortcut. */
  onSelectRow?: (keys: string[]) => void;
}

interface SearchNode {
  segment: string;
  prefix: string;
  children: SearchNode[];
  /** The hit whose key ends exactly here, when a folder doubles as a key. */
  key: KeySummary | null;
  /** Hits in this subtree, including `key`. */
  count: number;
}

/** Fixed row height in px — must match the `.tree-scroll` row CSS so window math stays exact. */
const ROW_HEIGHT = 28;
const OVERSCAN = 8;
const INDENT = 15;

/**
 * Folders before plain keys, at every level: the same order the keyspace tree
 * serves, so a page of hits reads as a tree — everything that can be opened
 * first — instead of interleaving folders with the bare keys beside them. The
 * sort is stable, so each run keeps the order the hits arrived in.
 */
function foldersFirst(nodes: SearchNode[]): void {
  nodes.sort((a, b) => Number(a.children.length === 0) - Number(b.children.length === 0));
  for (const node of nodes) {
    foldersFirst(node.children);
  }
}

/** Folds the flat hit list into the same delimiter hierarchy the browser uses. */
function buildSearchTree(rows: KeySummary[], delimiter: string): SearchNode[] {
  const roots: SearchNode[] = [];
  const byPrefix = new Map<string, SearchNode>();
  for (const row of rows) {
    const segments = row.key.split(delimiter);
    let prefix = '';
    let siblings = roots;
    segments.forEach((segment, index) => {
      prefix = index === 0 ? segment : `${prefix}${delimiter}${segment}`;
      let node = byPrefix.get(prefix);
      if (!node) {
        node = { segment, prefix, children: [], key: null, count: 0 };
        byPrefix.set(prefix, node);
        siblings.push(node);
      }
      node.count += 1;
      siblings = node.children;
      if (index === segments.length - 1) {
        node.key = row;
      }
    });
  }
  foldersFirst(roots);
  return roots;
}

/** Every hit key below a node, the node's own key included. */
function subtreeKeys(node: SearchNode): string[] {
  const keys = node.key ? [node.key.key] : [];
  for (const child of node.children) {
    keys.push(...subtreeKeys(child));
  }
  return keys;
}

interface FlatSearchRow {
  depth: number;
  node: SearchNode;
}

/**
 * Depth-first flatten honoring the `expanded` set, so the tree becomes one
 * fixed-height list. Nothing starts open: a hit list is read as its top level
 * first, and each folder is opened down on demand.
 */
function flattenSearch(nodes: SearchNode[], expanded: Set<string>): FlatSearchRow[] {
  const out: FlatSearchRow[] = [];
  const walk = (list: SearchNode[], depth: number) => {
    for (const node of list) {
      out.push({ depth, node });
      if (node.children.length > 0 && expanded.has(node.prefix)) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return out;
}

/**
 * Search hits folded into the browser's prefix hierarchy. Folders are derived
 * client-side from the loaded hits and start folded — the matches read as a top
 * level the reader opens down into, not a whole hierarchy spilled out at once;
 * their checkboxes act only on the hits beneath them, never on keys the query
 * filtered out. The flattened, windowed model keeps the rendered DOM bounded no
 * matter how many hits page in.
 */
export function SearchTree({
  connectionId,
  db,
  rows,
  delimiter,
  readOnly,
  batchEnabled,
  query,
  flat = false,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onEnterBatch,
  onExitBatch,
  onSelectAll,
  onClearSelection,
  onActOn,
  onKeyOp,
  onSelectRow,
}: SearchTreeProps) {
  const { t } = useTranslation();
  const nodes = useMemo<SearchNode[]>(
    () =>
      flat
        ? rows.map((row) => ({
            segment: row.key,
            prefix: row.key,
            children: [],
            key: row,
            count: 1,
          }))
        : buildSearchTree(rows, delimiter),
    [rows, delimiter, flat],
  );
  // Folders the reader has opened. A new query starts from none of them, so a
  // filtered tree never arrives fully unfolded.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [pending, setPending] = useState<DeleteRequest | null>(null);

  useEffect(() => {
    setExpanded(new Set());
  }, [query, connectionId, db]);

  const byPrefix = useMemo(() => {
    const map = new Map<string, SearchNode>();
    const walk = (list: SearchNode[]) => {
      for (const node of list) {
        map.set(node.prefix, node);
        walk(node.children);
      }
    };
    walk(nodes);
    return map;
  }, [nodes]);

  const toggle = (prefix: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      // The set holds the folders that are open. Closing one leaves the levels
      // beneath it as they were, so reopening shows what was open before.
      if (next.has(prefix)) {
        next.delete(prefix);
        return next;
      }
      next.add(prefix);
      // A folder whose only child is another folder opens that too, down to the
      // first level that forks, ends in a key, or is itself a key — the chain a
      // reader would otherwise click through one row at a time.
      let cursor = byPrefix.get(prefix) ?? null;
      while (cursor && cursor.key === null && cursor.children.length === 1) {
        const child = cursor.children[0]!;
        if (child.children.length === 0) {
          return next;
        }
        next.add(child.prefix);
        cursor = child;
      }
      return next;
    });

  const flatRows = useMemo(() => flattenSearch(nodes, expanded), [nodes, expanded]);
  const { scrollRef, window, recheckEnd } = useVirtualRows({
    count: flatRows.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
    // The list pages itself in: arriving at the last row pulls the next window,
    // so a hit list or a flat browse never ends at a control to press.
    onReachEnd: hasMore && !loadingMore ? onLoadMore : undefined,
  });
  const entryKey = `${connectionId}:${db}`;
  const scanned = useKeyspaceStore((state) => state.dbs[entryKey]?.progress.scanned ?? 0);
  const paused = useKeyspaceStore(
    (state) => state.dbs[entryKey]?.progress.status === 'paused',
  );
  useEffect(() => {
    // The index behind the list keeps growing while the scan runs: a full
    // window gains more keys to page through without a single row changing, so
    // the end signal has to be armed again for each batch that lands.
    if (paused) {
      recheckEnd();
    }
  }, [scanned, paused, loadingMore, recheckEnd]);

  const focusedRow = useKeyspaceStore((state) => {
    const focus = state.conns[connectionId]?.focusedRow;
    return focus && focus.db === db ? focus.id : null;
  });
  const focusRow = useKeyspaceStore((state) => state.focusRow);
  const selectKey = useKeyspaceStore((state) => state.selectKey);
  const applyView = useKeyspaceStore((state) => state.applyView);
  const deleteRows = useKeyspaceStore((state) => state.deleteRows);
  const selectedKeys = useBatchStore((state) => state.selected[`${connectionId}:${db}`] ?? EMPTY_KEYS);
  const toggleSelect = useBatchStore((state) => state.toggle);
  const selectKeys = useBatchStore((state) => state.selectKeys);

  // In this view a folder only stands for the loaded hits, so its tools never
  // reach keys the query filtered out; refresh re-runs the current search.
  function requestFolderDelete(node: SearchNode, hits: string[]) {
    requestPending({
      title: t('keyspace.deleteNodeTitle', { name: node.prefix }),
      description: t('keyspace.deleteNodeBody', { keys: node.count.toLocaleString() }),
      connectionId,
      db,
      total: hits.length,
      note: {
        title: t('task.deleteNodeLabel', { name: node.prefix }),
        detail: `${node.prefix}*`,
      },
      run: async (task, quiet) => {
        const removed = await deleteRows(connectionId, db, hits, task, quiet);
        if (removed === null) {
          throw new Error(
            useKeyspaceStore.getState().conns[connectionId]?.error ?? t('errors.serverError'),
          );
        }
        return removed;
      },
    });
  }

  function requestKeyDelete(key: string, keyType?: KeyType | null) {
    requestPending({
      title: t('keyspace.deleteKeyTitle'),
      description: t('keyspace.deleteKeyBody'),
      // The dialog names the key on its own line above this line, type and all.
      keyName: key,
      keyType: keyType ?? null,
      connectionId,
      db,
      total: 1,
      run: async () => {
        const removed = await deleteRows(connectionId, db, [key]);
        if (removed === null) {
          throw new Error(
            useKeyspaceStore.getState().conns[connectionId]?.error ?? t('errors.serverError'),
          );
        }
        const selected = useKeyspaceStore.getState().conns[connectionId]?.selectedKey;
        if (selected?.db === db && selected.key === key) {
          useInspectorStore.getState().closeKey(connectionId, db, key);
        }
        return removed;
      },
    });
  }

  function requestPending(request: DeleteRequest) {
    setPending(request);
  }

  // Built when the selection changes rather than on every repaint: each key row
  // asks the set once, and a folder-wide pick can hold a million names.
  const checked = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const canSelect = !readOnly && batchEnabled;
  const slice = flatRows.slice(window.startIndex, window.endIndex);
  // The row a right-click opened on, parked where the cursor was.
  const [menu, setMenu] = useState<{
    node: SearchNode | null;
    hits: string[];
    x: number;
    y: number;
  } | null>(null);

  // The row menu: the hover tools plus the batch actions, which a row this
  // narrow would otherwise only offer one checkbox at a time.
  function rowMenuItems(node: SearchNode, hits: string[]): CursorMenuItem[] {
    const folder = node.children.length > 0;
    const isOpen = expanded.has(node.prefix);
    const pattern = `${node.prefix}${delimiter}*`;
    const items: CursorMenuItem[] = [];
    if (folder) {
      items.push({
        key: 'refresh',
        label: t('keyspace.refreshNode'),
        icon: <RotateCw size={13} aria-hidden="true" />,
        run: () => void applyView(connectionId, db),
      });
    }
    items.push(
      folder
        ? {
            key: 'fold',
            label: t(isOpen ? 'keyspace.collapseNode' : 'keyspace.expandNode'),
            icon: <ChevronRight size={13} aria-hidden="true" />,
            run: () => toggle(node.prefix),
          }
        : {
            key: 'open',
            label: t('keyspace.openKey'),
            icon: <Eye size={13} aria-hidden="true" />,
            run: () => selectKey(connectionId, db, node.prefix),
          },
    );
    items.push({
      key: 'copy',
      label: folder ? t('keyspace.copyPattern', { pattern }) : t('keyspace.copyKey'),
      icon: <Copy size={13} aria-hidden="true" />,
      run: () => void copyToClipboard(folder ? pattern : node.prefix),
    });
    // The rest reads in three groups: what the row looks like, what is done to
    // it, and the selection it feeds. An empty group takes its rule with it.
    // A leaf opens the dialog written for its key — nothing is ticked, and no
    // other hit is touched; a folder keeps handing its hits to the batch panel.
    const act = (section: BatchSection, op: KeyOp, seed?: string) => {
      if (!folder && onKeyOp) {
        onKeyOp(op, node.prefix, node.key?.keyType ?? null);
        return;
      }
      onActOn?.(hits, section, seed);
    };
    const actions: CursorMenuItem[] = [];
    if (onActOn || onKeyOp) {
      actions.push({
        key: 'export',
        label: t('keyspace.exportKeys'),
        icon: <Download size={13} aria-hidden="true" />,
        run: () => act('export', 'export'),
      });
      if (!readOnly) {
        actions.push(
          {
            key: 'expiry',
            label: t('keyspace.setExpiry'),
            icon: <Clock size={13} aria-hidden="true" />,
            run: () => act('expiry', 'expiry'),
          },
          {
            key: 'transfer',
            label: t('keyspace.migrateKeys'),
            icon: <ArrowRightLeft size={13} aria-hidden="true" />,
            run: () => act('transfer', 'migrate'),
          },
          {
            key: 'rename',
            label: t('keyspace.renameKeys'),
            icon: <Pencil size={13} aria-hidden="true" />,
            // The row's own name seeds the rename fields: the key itself, or
            // the folder path its hits share.
            run: () => act('rename', 'rename', node.prefix),
          },
        );
      }
    }
    if (!readOnly) {
      actions.push({
        key: 'delete',
        label: folder ? t('keyspace.deleteNode') : t('keyspace.deleteKey'),
        icon: <Trash2 size={13} aria-hidden="true" />,
        danger: true,
        run: () => {
          if (folder) {
            requestFolderDelete(node, hits);
          } else {
            requestKeyDelete(node.prefix, node.key?.keyType ?? null);
          }
        },
      });
    }
    if (actions.length > 0) {
      items.push({ key: 'actions-divider', divider: true }, ...actions);
    }

    const selection: CursorMenuItem[] = [];
    if (!readOnly && onSelectAll) {
      selection.push({
        key: 'selectAll',
        label: t('keyspace.selectAllData'),
        icon: <CheckSquare size={13} aria-hidden="true" />,
        run: () => {
          onEnterBatch?.();
          onSelectAll();
        },
      });
    }
    if (!readOnly && onSelectRow) {
      selection.push({
        key: 'selectRow',
        label: t('keyspace.selectAllNode'),
        icon: <CheckSquare size={13} aria-hidden="true" />,
        run: () => onSelectRow(hits),
      });
    }
    if (!readOnly && batchEnabled && onClearSelection) {
      selection.push({
        key: 'clearSelection',
        label: t('batch.clear'),
        icon: <X size={13} aria-hidden="true" />,
        run: onClearSelection,
      });
    }
    if (!readOnly && batchEnabled && onExitBatch) {
      selection.push({
        key: 'exitBatch',
        label: t('keyspace.bulkSelectExit'),
        icon: <ListChecks size={13} aria-hidden="true" />,
        run: onExitBatch,
      });
    }
    // The batch flow sits last: the row's own pick and the view-wide select
    // come first, and with the boxes already on this entry steps aside.
    if (!readOnly && !batchEnabled) {
      selection.push({
        key: 'bulk',
        label: t('batch.title'),
        icon: <ListChecks size={13} aria-hidden="true" />,
        run: () => onEnterBatch?.(),
      });
    }
    if (selection.length > 0) {
      items.push({ key: 'selection-divider', divider: true }, ...selection);
    }
    return items;
  }

  // Without a row under the cursor only the view actions are available.
  function blankMenuItems(): CursorMenuItem[] {
    const items: CursorMenuItem[] = [];
    if (!readOnly && !batchEnabled) {
      items.push({
        key: 'bulk',
        label: t('batch.title'),
        icon: <ListChecks size={13} aria-hidden="true" />,
        run: () => onEnterBatch?.(),
      });
    }
    if (!readOnly && onSelectAll) {
      items.push({
        key: 'selectAll',
        label: t('keyspace.selectAllData'),
        icon: <CheckSquare size={13} aria-hidden="true" />,
        run: () => {
          onEnterBatch?.();
          onSelectAll();
        },
      });
    }
    if (!readOnly && batchEnabled && onClearSelection) {
      items.push({
        key: 'clearSelection',
        label: t('batch.clear'),
        icon: <X size={13} aria-hidden="true" />,
        run: onClearSelection,
      });
    }
    if (!readOnly && batchEnabled && onExitBatch) {
      items.push({
        key: 'exitBatch',
        label: t('keyspace.bulkSelectExit'),
        icon: <ListChecks size={13} aria-hidden="true" />,
        run: onExitBatch,
      });
    }
    return items;
  }

  function renderRow({ depth, node }: FlatSearchRow) {
    // Same lead-in as the tree, so a searched list and a browsed one start on
    // one line under the head's field.
    const indent = { paddingLeft: 8 + depth * INDENT };
    if (node.children.length > 0) {
      const isOpen = expanded.has(node.prefix);
      const hits = subtreeKeys(node);
      const pattern = `${node.prefix}${delimiter}*`;
      const picked = hits.reduce((total, key) => total + (checked.has(key) ? 1 : 0), 0);
      const folderAll = hits.length > 0 && picked >= hits.length;
      const folderSome = picked > 0 && !folderAll;
      return (
        <div
          key={`node:${node.prefix}`}
          className={`tree-row${focusedRow === `node:${node.prefix}` ? ' tree-row--active' : ''}`}
          style={indent}
          onClick={() => void focusRow(connectionId, db, `node:${node.prefix}`)}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenu({ node, hits, x: event.clientX, y: event.clientY });
          }}
        >
          {canSelect ? (
            <Checkbox
              className="tree-row__check"
              checked={folderAll}
              indeterminate={folderSome}
              aria-label={node.prefix}
              data-tooltip={t('keyspace.selectSubtree')}
              onClick={(event) => event.stopPropagation()}
              onChange={() => selectKeys(connectionId, db, hits, !folderAll)}
            />
          ) : (
            <span className="tree-row__check-spacer" aria-hidden="true" />
          )}
          <button
            type="button"
            className="tree-row__chevron"
            aria-label={t('keyspace.expandCollapse')}
            aria-expanded={isOpen}
            onClick={(event) => {
              event.stopPropagation();
              toggle(node.prefix);
            }}
          >
            <Caret open={isOpen} size={7} />
          </button>
          <span className="tree-row__icon" aria-hidden="true">
            <FolderMark />
          </span>
          <span className="tree-row__segment mono" title={node.prefix}>
            {node.segment}
          </span>
          {node.key ? <span className="tree-row__flag">{t('keyspace.alsoKey')}</span> : null}
          <span className="tree-row__count mono">{node.count}</span>
          <RowTools
            value={pattern}
            copyLabel={t('keyspace.copyPattern', { pattern })}
            onRefresh={() => void applyView(connectionId, db)}
            refreshLabel={t('keyspace.refreshNode')}
            onRemove={readOnly ? undefined : () => requestFolderDelete(node, hits)}
            removeLabel={t('keyspace.deleteNode')}
          />
        </div>
      );
    }

    const row = node.key;
    if (!row) {
      return null;
    }
    const active = focusedRow === `key:${row.key}`;
    const ttl = humanizeTtl(row.ttlMs);
    return (
      <div
        key={`key:${node.prefix}`}
        className={`tree-row${active ? ' tree-row--active' : ''}`}
        style={indent}
        role="button"
        tabIndex={0}
        onClick={() => selectKey(connectionId, db, active ? null : row.key)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            selectKey(connectionId, db, active ? null : row.key);
          }
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({
            node,
            hits: [row.key],
            x: event.clientX,
            y: event.clientY,
          });
        }}
      >
        {canSelect ? (
          <Checkbox
            className="tree-row__check"
            checked={checked.has(row.key)}
            aria-label={row.key}
            onClick={(event) => event.stopPropagation()}
            onChange={() => toggleSelect(connectionId, db, row.key)}
          />
        ) : (
          <span className="tree-row__check-spacer" aria-hidden="true" />
        )}
        <span className="tree-row__chevron" aria-hidden="true" />
        {/* A key row leads with its type in whichever form the settings ask
            for: one glyph column for both browse modes, and the type no longer
            needs a trailing text badge. */}
        <KeyMark type={row.keyType ?? 'none'} />
        <span className="tree-row__segment mono" title={row.key}>
          {node.segment}
        </span>
        {ttl ? <span className="search-tree__ttl">{ttl}</span> : null}
        <RowTools
          value={row.key}
          copyLabel={t('keyspace.copyKey')}
          onRemove={readOnly ? undefined : () => requestKeyDelete(row.key, row.keyType)}
          removeLabel={t('keyspace.deleteKey')}
        />
      </div>
    );
  }

  return (
    <div className="search-tree">
      <div
        className="tree-scroll"
        ref={scrollRef}
        role="group"
        onContextMenu={(event) => {
          if ((event.target as HTMLElement).closest('.tree-row')) {
            return;
          }
          event.preventDefault();
          setMenu({ node: null, hits: [], x: event.clientX, y: event.clientY });
        }}
      >
        <div className="tree-spacer" style={{ height: window.padTop }} aria-hidden="true" />
        {slice.map(renderRow)}
        <div className="tree-spacer" style={{ height: window.padBottom }} aria-hidden="true" />
      </div>
      <DeleteRowsDialog
        request={pending}
        onClose={() => setPending(null)}
        onDeleted={(keys) => useBatchStore.getState().selectKeys(connectionId, db, keys, false)}
      />
      {menu ? (
        <CursorMenu
          x={menu.x}
          y={menu.y}
          items={menu.node ? rowMenuItems(menu.node, menu.hits) : blankMenuItems()}
          onClose={() => setMenu(null)}
          ariaLabel={menu.node?.segment ?? t('keyspace.title')}
        />
      ) : null}
    </div>
  );
}
