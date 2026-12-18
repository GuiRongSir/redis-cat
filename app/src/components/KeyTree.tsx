import { Ellipsis, Loader2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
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
  Plus,
  RotateCw,
  Trash2,
  X,
} from 'lucide-react';

import { copyToClipboard } from '../lib/clipboard';
import { useVirtualRows } from '../lib/useVirtualRows';
import type { KeyType, TreeNodeView } from '../lib/types';
import { useBatchStore, EMPTY_KEYS, type BatchSection } from '../store/batch';
import { useKeyspaceStore } from '../store/keyspace';
import { useValueStore } from '../store/value';
import { DeleteRowsDialog } from './DeleteRowsDialog';
import type { DeleteRequest } from './DeleteRowsDialog';
import { FolderMark } from './FolderMark';
import type { KeyOp } from './KeyOpsDialogs';
import { KeyMark } from './KeyMark';
import { RowTools } from './RowTools';
import { Caret, CursorMenu, type CursorMenuItem } from './ui';

interface KeyTreeProps {
  connectionId: string;
  db: number;
  delimiter: string;
  readOnly?: boolean;
  /** Only the active database exposes batch checkboxes on its tree rows. */
  batchEnabled?: boolean;
  /** Opens the create form with a node's own prefix, `api_cache:function:`. */
  onCreateKey?: (prefix: string) => void;
  /** Turns bulk mode on; the row menu's batch items are idle without it. */
  onEnterBatch?: () => void;
  /** Leaves bulk mode and drops the selection, like the database's own menu. */
  onExitBatch?: () => void;
  /** Selects the whole current view, the way the database's own menu does. */
  onSelectAll?: () => void;
  onClearSelection?: () => void;
  /**
   * Opens the batch panel on one action with this row already selected — the
   * row's own key, or every key below the folder. Saves the three steps the
   * panel otherwise takes: turn the boxes on, tick the row, pick the group.
   */
  onActOn?: (node: TreeNodeView, section: BatchSection) => void;
  /**
   * Opens the dialog that acts on this one key. A folder keeps going through
   * {@link onActOn}: only the batch panel can address every key below it.
   */
  onKeyOp?: (op: KeyOp, key: string, keyType?: KeyType | null) => void;
  /** Ticks this row — a folder's whole subtree — without opening a group. */
  onSelectRow?: (node: TreeNodeView) => void;
}

/** Fixed row height in px — must match the `.tree-scroll` row CSS so window math stays exact. */
const ROW_HEIGHT = 28;
/** Extra rows rendered beyond the viewport edges. */
const OVERSCAN = 8;
/** Horizontal indent per tree depth. */
const INDENT = 15;

/**
 * A row in the flattened view of the tree at its current expansion. The
 * recursive `<ul>` model is collapsed into a single fixed-height list so it can
 * be virtualized: only the visible window of these rows ever reaches the DOM.
 */
type FlatRow =
  | { kind: 'node'; depth: number; node: TreeNodeView }
  | { kind: 'loadmore'; depth: number; prefix: string; held: boolean }
  | { kind: 'loading'; depth: number; owner: string };

/**
 * Depth-first walk over the loaded + expanded levels, emitting rows in visual
 * order. An expanded folder whose level hasn't loaded yet contributes a transient
 * loading row; a level reporting `hasMore` contributes a trailing load-more row.
 */
function buildRows(
  treeByPrefix: Record<string, { nodes: TreeNodeView[]; hasMore: boolean; held?: boolean }>,
  expandedSet: Set<string>,
  delimiter: string,
  treeLoading: boolean,
): FlatRow[] {
  const out: FlatRow[] = [];
  const walk = (prefix: string, depth: number) => {
    const level = treeByPrefix[prefix];
    if (!level) {
      return;
    }
    for (const node of level.nodes) {
      out.push({ kind: 'node', depth, node });
      const pureKey = node.isKey && node.keyCount === 1;
      if (!pureKey && expandedSet.has(node.prefix)) {
        const childPrefix = `${node.prefix}${delimiter}`;
        if (treeByPrefix[childPrefix]) {
          walk(childPrefix, depth + 1);
        } else if (treeLoading) {
          out.push({ kind: 'loading', depth: depth + 1, owner: childPrefix });
        }
      }
    }
    if (level.hasMore) {
      out.push({ kind: 'loadmore', depth, prefix, held: level.held === true });
    }
  };
  walk('', 0);
  return out;
}

/**
 * Lazy prefix tree over one database's indexed keyspace. Expansion state drives a
 * flattened row model rendered through a virtual window, so DOM size stays bounded
 * even when a single level caches hundreds of nodes.
 */
export function KeyTree({
  connectionId,
  db,
  delimiter,
  readOnly,
  batchEnabled,
  onCreateKey,
  onEnterBatch,
  onExitBatch,
  onSelectAll,
  onClearSelection,
  onActOn,
  onKeyOp,
  onSelectRow,
}: KeyTreeProps) {
  // One dialog serves every row of the database: the tree hands it a prepared
  // delete request, the request runs when the user confirms.
  const [pending, setPending] = useState<DeleteRequest | null>(null);

  return (
    <>
      <KeyTreeView
        connectionId={connectionId}
        db={db}
        delimiter={delimiter}
        readOnly={readOnly}
        batchEnabled={batchEnabled}
        onCreateKey={onCreateKey}
        onEnterBatch={onEnterBatch}
        onExitBatch={onExitBatch}
        onSelectAll={onSelectAll}
        onClearSelection={onClearSelection}
        onActOn={onActOn}
        onKeyOp={onKeyOp}
        onSelectRow={onSelectRow}
        requestDelete={setPending}
      />
      <DeleteRowsDialog
        request={pending}
        onClose={() => setPending(null)}
        onDeleted={(keys) => useBatchStore.getState().selectKeys(connectionId, db, keys, false)}
      />
    </>
  );
}

interface KeyTreeViewProps extends KeyTreeProps {
  requestDelete: (request: DeleteRequest) => void;
}

function KeyTreeView({
  connectionId,
  db,
  delimiter,
  readOnly,
  batchEnabled,
  onCreateKey,
  onEnterBatch,
  onExitBatch,
  onSelectAll,
  onClearSelection,
  onActOn,
  onKeyOp,
  onSelectRow,
  requestDelete,
}: KeyTreeViewProps) {
  const { t } = useTranslation();
  const entryKey = `${connectionId}:${db}`;
  const treeByPrefix = useKeyspaceStore((state) => state.dbs[entryKey]?.treeByPrefix);
  const expanded = useKeyspaceStore((state) => state.dbs[entryKey]?.expanded);
  const treeLoading = useKeyspaceStore((state) => state.dbs[entryKey]?.treeLoading);
  const selectedKey = useKeyspaceStore(
    (state) => {
      const sel = state.conns[connectionId]?.selectedKey;
      return sel && sel.db === db ? sel.key : null;
    },
  );
  const focusedRow = useKeyspaceStore((state) => {
    const focus = state.conns[connectionId]?.focusedRow;
    return focus && focus.db === db ? focus.id : null;
  });
  const toggleNode = useKeyspaceStore((state) => state.toggleNode);
  const loadMoreNode = useKeyspaceStore((state) => state.loadMoreNode);
  const previewSubtree = useKeyspaceStore((state) => state.previewSubtree);
  const focusRow = useKeyspaceStore((state) => state.focusRow);
  const selectKey = useKeyspaceStore((state) => state.selectKey);
  const refreshNode = useKeyspaceStore((state) => state.refreshNode);
  const resumeNode = useKeyspaceStore((state) => state.resumeNode);
  const deleteRows = useKeyspaceStore((state) => state.deleteRows);
  const selectedKeys = useBatchStore((state) => state.selected[entryKey] ?? EMPTY_KEYS);
  const toggleSelect = useBatchStore((state) => state.toggle);
  const selectSubtree = useBatchStore((state) => state.selectSubtree);
  // A folder ticked whole stands as its own prefix: the selection holds no
  // names, so rows under it read as ticked from the prefix alone.
  const sweptPrefix = useBatchStore((state) => state.sweeps[entryKey]?.prefix ?? null);
  // The row a right-click opened on, parked where the cursor was.
  const [menu, setMenu] = useState<{
    node: TreeNodeView | null;
    pureKey: boolean;
    x: number;
    y: number;
  } | null>(null);

  const rows = useMemo(
    () =>
      buildRows(treeByPrefix ?? {}, new Set(expanded ?? []), delimiter, Boolean(treeLoading)),
    [treeByPrefix, expanded, delimiter, treeLoading],
  );
  // The level whose "more" row the window carries right now, if any.
  const { scrollRef, window } = useVirtualRows({
    count: rows.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
  });
  const moreRow = useMemo(() => {
    for (let index = window.endIndex - 1; index >= window.startIndex; index -= 1) {
      const row = rows[index];
      // A held level is waiting for the reader's answer, not for a page: the
      // line it stands on carries the question instead of fetching behind it.
      if (row?.kind === 'loadmore' && !row.held) {
        return row.prefix;
      }
    }
    return null;
  }, [rows, window.startIndex, window.endIndex]);

  // A level pages in as soon as its own "more" row comes into the window, so
  // the row only has to state that a page is coming. The token remembers which
  // list length already asked: a page that lands makes it longer and asks again,
  // a failed one leaves the row quiet instead of retrying on every repaint.
  const asked = useRef('');
  useEffect(() => {
    asked.current = '';
  }, [connectionId, db]);
  useEffect(() => {
    if (!moreRow || treeLoading) {
      return;
    }
    const token = `${moreRow}:${rows.length}`;
    if (asked.current === token) {
      return;
    }
    asked.current = token;
    void loadMoreNode(connectionId, db, moreRow, delimiter);
  }, [moreRow, rows.length, treeLoading, connectionId, db, delimiter, loadMoreNode]);

  const canSelect = !readOnly && batchEnabled;
  // The selection as a set, built when it changes rather than on every repaint:
  // each key row asks it once, and a folder-wide pick can hold a million names.
  const checked = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  // Ticked keys per folder, counted once per selection instead of once per row:
  // the window repaints on every scroll step, and walking the whole selection
  // for each folder on screen would read as a stutter.
  const folderCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!canSelect) {
      return counts;
    }
    const folders = new Set<string>();
    for (const row of rows) {
      if (row.kind !== 'node') {
        continue;
      }
      const { node } = row;
      if (node.isKey && node.keyCount === 1) {
        continue;
      }
      folders.add(`${node.prefix}${delimiter}`);
    }
    // Without a delimiter there are no folder levels to count, and the walk
    // below would look for an empty needle forever.
    if (folders.size === 0 || delimiter === '') {
      return counts;
    }
    for (const key of selectedKeys) {
      // A key counts toward every folder above it, so one walk up its own
      // delimiters reaches exactly the folders whose box asks for it.
      let at = key.indexOf(delimiter);
      while (at >= 0) {
        const prefix = key.slice(0, at + delimiter.length);
        if (folders.has(prefix)) {
          counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
        }
        at = key.indexOf(delimiter, at + delimiter.length);
      }
    }
    return counts;
  }, [rows, selectedKeys, delimiter, canSelect]);

  // Row tools ask for confirmation first; the run closure only fires once the
  // user accepts, and resolves with the keys that disappeared.
  async function requestFolderDelete(node: TreeNodeView) {
    // Preview the subtree first, so the confirmation counts what the folder
    // really holds instead of trusting a badge that may be stale.
    const preview = await previewSubtree(
      connectionId,
      db,
      node.prefix,
      delimiter,
      node.isKey ? node.prefix : null,
    );
    if (!preview) {
      return;
    }
    requestDelete({
      title: t('keyspace.deleteNodeTitle', { name: node.prefix }),
      description: preview.truncated
        ? t('keyspace.deleteNodeTruncated', { keys: preview.keys.length.toLocaleString() })
        : t('keyspace.deleteNodeBody', { keys: node.keyCount.toLocaleString() }),
      connectionId,
      db,
      total: preview.keys.length,
      note: {
        title: t('task.deleteNodeLabel', { name: node.prefix }),
        detail: `${node.prefix}*`,
      },
      run: async (task, quiet) => {
        // The subtree was previewed above, so the run is an explicit name list:
        // it re-reads the database once the last slice lands.
        const removed = await deleteRows(connectionId, db, preview.keys, task, quiet);
        if (removed === null) {
          throw new Error(
            useKeyspaceStore.getState().conns[connectionId]?.error ?? t('errors.serverError'),
          );
        }
        return removed;
      },
    });
  }

  function requestKeyDelete(node: TreeNodeView) {
    requestDelete({
      title: t('keyspace.deleteKeyTitle'),
      description: t('keyspace.deleteKeyBody'),
      // The dialog names the key on its own line above this line, type and all.
      keyName: node.prefix,
      keyType: node.keyType ?? null,
      connectionId,
      db,
      total: 1,
      run: async () => {
        const removed = await useValueStore.getState().removeKey(connectionId, db, node.prefix);
        if (!removed) {
          throw new Error(
            useValueStore.getState().entries[connectionId]?.error ?? t('errors.serverError'),
          );
        }
        // removeKey reloads the page window; the tree levels need re-reading too.
        await refreshNode(connectionId, db, node.prefix, delimiter);
        return [node.prefix];
      },
    });
  }

  // The row menu: what the hover tools offer, what the database's own menu
  // offers, and the batch actions — a whole screen of controls is otherwise
  // hidden behind a hover on a row this narrow.
  function rowMenuItems(
    node: TreeNodeView,
    pureKey: boolean,
  ): CursorMenuItem[] {
    const pattern = `${node.prefix}${delimiter}*`;
    const childPrefix = `${node.prefix}${delimiter}`;
    const isOpen = (expanded ?? []).includes(node.prefix);
    const items: CursorMenuItem[] = [];
    if (!pureKey) {
      items.push({
        key: 'refresh',
        label: t('keyspace.refreshNode'),
        icon: <RotateCw size={13} aria-hidden="true" />,
        run: () => void refreshNode(connectionId, db, node.prefix, delimiter),
      });
    }
    items.push(
      pureKey
        ? {
            key: 'open',
            label: t('keyspace.openKey'),
            icon: <Eye size={13} aria-hidden="true" />,
            run: () => selectKey(connectionId, db, node.prefix),
          }
        : {
            key: 'fold',
            label: t(isOpen ? 'keyspace.collapseNode' : 'keyspace.expandNode'),
            icon: <ChevronRight size={13} aria-hidden="true" />,
            run: () => void toggleNode(connectionId, db, node, delimiter),
          },
    );
    if (onCreateKey && !readOnly) {
      items.push({
        key: 'create',
        label: t('keyspace.newKey'),
        icon: <Plus size={13} aria-hidden="true" />,
        run: () => onCreateKey(pureKey ? node.prefix : childPrefix),
      });
    }
    items.push({
      key: 'copy',
      label: pureKey ? t('keyspace.copyKey') : t('keyspace.copyPattern', { pattern }),
      icon: <Copy size={13} aria-hidden="true" />,
      run: () => void copyToClipboard(pureKey ? node.prefix : pattern),
    });
    // The rest reads in three groups: what the row looks like, what is done to
    // it, and the selection it feeds. An empty group takes its rule with it.
    // A single key opens the dialog written for it — nothing has to be ticked,
    // and no other key is touched; a folder still hands its subtree to the
    // batch panel's group, the only surface that can address every key below.
    const act = (section: BatchSection, op: KeyOp) => {
      if (pureKey && onKeyOp) {
        onKeyOp(op, node.prefix, node.keyType ?? null);
        return;
      }
      onActOn?.(node, section);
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
            run: () => act('rename', 'rename'),
          },
        );
      }
    }
    if (!readOnly) {
      actions.push({
        key: 'delete',
        label: pureKey ? t('keyspace.deleteKey') : t('keyspace.deleteNode'),
        icon: <Trash2 size={13} aria-hidden="true" />,
        danger: true,
        run: () => {
          if (pureKey) {
            requestKeyDelete(node);
          } else {
            void requestFolderDelete(node);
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
        run: () => onSelectRow(node),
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
    // The batch flow starts here: this entry only turns the boxes on and leaves
    // the row alone — ticking is what the box beside the name is for. With the
    // boxes already on it would say nothing new, so it steps aside for them,
    // and it sits last: the row's own pick and the view-wide select come first.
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

  // The space below the rows has no node to act on, so it offers only the view
  // actions — the ones that do not need a key or a folder under the cursor.
  function blankMenuItems(): CursorMenuItem[] {
    const items: CursorMenuItem[] = [];
    if (onCreateKey && !readOnly) {
      items.push({
        key: 'create',
        label: t('keyspace.newKey'),
        icon: <Plus size={13} aria-hidden="true" />,
        run: () => onCreateKey(''),
      });
    }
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

  if (rows.length === 0) {
    // The root level is loaded but holds no nodes: the database has no keys.
    if (treeByPrefix && treeByPrefix['']) {
      return <p className="keyspace__empty">{t('keyspace.empty')}</p>;
    }
    return null;
  }

  const slice = rows.slice(window.startIndex, window.endIndex);

  function renderNode(node: TreeNodeView, depth: number) {
    const pureKey = node.isKey && node.keyCount === 1;
    const isOpen = (expanded ?? []).includes(node.prefix);
    // The clicked row owns the highlight: a key row mirrors the inspected
    // key, a folder row simply lights up without opening or closing.
    const focused = pureKey ? focusedRow === `key:${node.prefix}` : focusedRow === `node:${node.prefix}`;
    // The row's lead-in is the tree's own 8px inset — the same line the picker's
    // head sets its field on, so the keys read as one column with the controls.
    const indent = { paddingLeft: 8 + depth * INDENT };
    // Folder subtree selection state: how many of the keys under this node
    // are already ticked, versus the node's total. Drives checked/indeterminate.
    const childPrefix = `${node.prefix}${delimiter}`;
    let folderAll = false;
    let folderSome = false;
    if (canSelect && !pureKey) {
      const subtreeSelected =
        (folderCounts.get(childPrefix) ?? 0) +
        (node.isKey && checked.has(node.prefix) ? 1 : 0);
      folderAll = node.keyCount > 0 && subtreeSelected >= node.keyCount;
      folderSome = subtreeSelected > 0 && !folderAll;
    }
    // A folder ticked whole is held as its own prefix rather than as names, so
    // the rows it covers read as ticked without any of them being listed.
    const ticked = pureKey
      ? (sweptPrefix !== null && node.prefix.startsWith(sweptPrefix)) || checked.has(node.prefix)
      : folderAll;
    if (canSelect && !pureKey && sweptPrefix !== null && childPrefix.startsWith(sweptPrefix)) {
      folderAll = true;
      folderSome = false;
    }
    return (
      <div
        key={`node:${node.prefix}`}
        className={`tree-row${focused ? ' tree-row--active' : ''}`}
        style={indent}
        role={pureKey ? 'button' : undefined}
        tabIndex={pureKey ? 0 : -1}
        onClick={() =>
          pureKey
            ? selectKey(connectionId, db, selectedKey === node.prefix ? null : node.prefix)
            : void focusRow(connectionId, db, `node:${node.prefix}`)
        }
        onKeyDown={
          pureKey
            ? (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  selectKey(connectionId, db, selectedKey === node.prefix ? null : node.prefix);
                }
              }
            : undefined
        }
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ node, pureKey, x: event.clientX, y: event.clientY });
        }}
      >
        {canSelect && pureKey ? (
          <Checkbox
            className="tree-row__check"
            checked={ticked}
            aria-label={node.prefix}
            onClick={(event) => event.stopPropagation()}
            onChange={() => toggleSelect(connectionId, db, node.prefix)}
          />
        ) : canSelect ? (
          <Checkbox
            className="tree-row__check"
            checked={folderAll}
            indeterminate={folderSome}
            aria-label={node.prefix}
            data-tooltip={t('keyspace.selectSubtree')}
            onClick={(event) => event.stopPropagation()}
            onChange={() =>
              void selectSubtree(
                connectionId,
                db,
                childPrefix,
                node.isKey ? node.prefix : null,
                !folderAll,
                node.keyCount,
              )
            }
          />
        ) : (
          <span className="tree-row__check-spacer" aria-hidden="true" />
        )}
        {pureKey ? (
          <span className="tree-row__chevron" aria-hidden="true" />
        ) : (
          <button
            type="button"
            className="tree-row__chevron"
            aria-label={t('keyspace.expandCollapse')}
            aria-expanded={isOpen}
            onClick={(event) => {
              event.stopPropagation();
              void toggleNode(connectionId, db, node, delimiter);
            }}
          >
            <Caret open={isOpen} size={7} />
          </button>
        )}
        {pureKey ? (
          // A leaf leads with its type, drawn the way the settings ask for, so a
          // directory and the keys under it still start on one column.
          <KeyMark type={node.keyType ?? null} />
        ) : (
          <span className="tree-row__icon" aria-hidden="true">
            <FolderMark />
          </span>
        )}
        <span className="tree-row__segment mono" title={node.prefix}>
          {node.segment}
        </span>
        {node.isKey && node.keyCount > 1 ? (
          <span className="tree-row__flag">{t('keyspace.alsoKey')}</span>
        ) : null}
        {/* Every folder level reports how many keys live beneath it, on the same
            chip the database row above it carries. The figure is written plain:
            a count long enough to be grouped is long enough to crowd the name. */}
        {pureKey ? null : <span className="tree-row__count mono">{node.keyCount}</span>}
        {/* Hovering (or focusing) a row swaps its count for the row tools:
            refresh this node, copy the key or its subtree pattern, delete
            what it holds. */}
        <RowTools
          value={pureKey ? node.prefix : `${childPrefix}*`}
          onCreate={
            onCreateKey && !readOnly
              ? () => onCreateKey(pureKey ? node.prefix : childPrefix)
              : undefined
          }
          createLabel={t('keyspace.newKey')}
          copyLabel={
            pureKey
              ? t('keyspace.copyKey')
              : t('keyspace.copyPattern', { pattern: `${childPrefix}*` })
          }
          onRefresh={
            pureKey ? undefined : () => void refreshNode(connectionId, db, node.prefix, delimiter)
          }
          refreshLabel={t('keyspace.refreshNode')}
          onRemove={
            readOnly
              ? undefined
              : () => (pureKey ? requestKeyDelete(node) : void requestFolderDelete(node))
          }
          removeLabel={pureKey ? t('keyspace.deleteKey') : t('keyspace.deleteNode')}
        />
      </div>
    );
  }

  return (
    <div
      className="tree-scroll"
      ref={scrollRef}
      role="group"
      onContextMenu={(event) => {
        // A row opens its own menu. The empty space below the rows gets the
        // view-wide menu, which needs no particular key under the cursor.
        if ((event.target as HTMLElement).closest('.tree-row')) {
          return;
        }
        event.preventDefault();
        setMenu({ node: null, pureKey: false, x: event.clientX, y: event.clientY });
      }}
    >
      <div className="tree-spacer" style={{ height: window.padTop }} aria-hidden="true" />
      {slice.map((row) => {
        if (row.kind === 'node') {
          return renderNode(row.node, row.depth);
        }
        if (row.kind === 'loadmore') {
          const level = treeByPrefix?.[row.prefix];
          if (row.held) {
            return (
              <div
                key={`loadmore:${row.prefix}`}
                className="tree-loadmore tree-loadmore--held"
                style={{ paddingLeft: 8 + row.depth * INDENT }}
              >
                <span className="tree-loadmore__text">
                  {t('keyspace.guardLoaded', {
                    num: (level?.loaded ?? 0).toLocaleString(),
                  })}
                </span>
                <button
                  type="button"
                  className="tree-loadmore__action"
                  onClick={() => void resumeNode(connectionId, db, row.prefix, delimiter)}
                >
                  {t('keyspace.guardLoadMore')}
                </button>
              </div>
            );
          }
          return (
            <div
              key={`loadmore:${row.prefix}`}
              className="tree-loadmore"
              style={{ paddingLeft: 8 + row.depth * INDENT }}
            >
              {/* The page this line stands for is fetched the moment the row
                  comes into view; the line reports the wait, it does not offer
                  a control. */}
              {treeLoading ? (
                <Loader2 size={13} className="spin" aria-hidden="true" />
              ) : (
                <Ellipsis size={14} className="tree-loadmore__more" aria-hidden="true" />
              )}
            </div>
          );
        }
        return (
          <div
            key={`loading:${row.owner}`}
            className="tree-loading-row"
            style={{ paddingLeft: 8 + row.depth * INDENT }}
          >
            <Loader2 size={13} className="spin" aria-hidden="true" />
            <span className="mono">{t('keyspace.statusIdle')}</span>
          </div>
        );
      })}
      <div className="tree-spacer" style={{ height: window.padBottom }} aria-hidden="true" />
      {menu ? (
        <CursorMenu
          x={menu.x}
          y={menu.y}
          items={menu.node ? rowMenuItems(menu.node, menu.pureKey) : blankMenuItems()}
          onClose={() => setMenu(null)}
          ariaLabel={menu.node?.segment ?? t('keyspace.title')}
        />
      ) : null}
    </div>
  );
}
