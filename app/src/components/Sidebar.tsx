import {
  AlertTriangle,
  Check,
  FileInput,
  FileOutput,
  FolderPlus,
  Loader2,
  Lock,
  Pencil,
  Plug,
  Plus,
  PowerOff,
  RotateCw,
  Search,
  SquareArrowOutUpRight,
  Trash2,
  X,
} from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Dropdown, Input, type InputRef } from 'antd';

import { baseName, exportFileName } from '../lib/export';
import { api, toIpcError } from '../lib/ipc';
import {
  connectionBundle,
  readConnectionBundle,
  type BundleConnection,
  type BundleGroup,
  type BundleRead,
} from '../lib/transfer';
import type { ConnectionProfile, SecretBundle, UnsealedSecretBundle } from '../lib/types';
import { NIL_UUID, emptyProfile } from '../lib/types';
import { useConnectionStore } from '../store/connections';
import { useEditionStore } from '../store/edition';
import {
  buildGroupTree,
  isDescendant,
  pruneGroupTree,
  useGroupStore,
  type GroupNode,
} from '../store/groups';
import { useToastStore } from '../store/toast';
import { clampSidebarWidth, useUiStore } from '../store/ui';
import { ConnectionMenu } from './ConnectionMenu';
import { FolderMark } from './FolderMark';
import { Button, Caret, IconButton, markerStyle, TransferGlyph } from './ui';

interface SidebarProps {
  profiles: ConnectionProfile[];
  loading: boolean;
  failed: boolean;
  query: string;
  selectedId: string | null;
  /** Which connections hold a workspace tab right now (idle or live). */
  tabIds: string[];
  onQueryChange: (value: string) => void;
  /** Focus the connection in its tab, landing on the sub-page for its state. */
  onSelect: (profile: ConnectionProfile) => void;
  /** Double-click: open (connect to) the connection in its own tab. */
  onOpen: (profile: ConnectionProfile) => void;
  /** Reveal this connection's tab on the info sub-page (no longer a dialog). */
  onInfo: (profile: ConnectionProfile) => void;
  /** Context / hover menu actions for a single connection. */
  onEdit: (profile: ConnectionProfile) => void;
  onRefresh: (profile: ConnectionProfile) => void;
  onOpenConsole: (profile: ConnectionProfile) => void;
  onDisconnect: (profile: ConnectionProfile) => void;
  /** Give this connection a window of its own, away from the strip. */
  onDetach: (profile: ConnectionProfile) => void;
  /** Drop an idle connection's tab. A live session is disconnected instead. */
  onCloseTab: (profile: ConnectionProfile) => void;
  onDelete: (profile: ConnectionProfile) => void;
  onCreate: () => void;
  onRetry: () => void;
  /** Re-pull the connection list and group tree from the backend. */
  onReload: () => void;
}

type Drag = { kind: 'connection' | 'group'; id: string };
type Draft = { id: string | null; parentId: string | null; name: string };

/**
 * Connections rail backed by a first-class, infinitely nestable group tree.
 * Groups and connections are both draggable: drop a connection on a group to
 * file it, or a group on another group to re-nest it (cycles are refused).
 * Groups are created/renamed inline and deleted without ever dropping their
 * connections (children are promoted, connections become ungrouped). A single
 * click focuses a connection's tab; a double click opens (connects to) it.
 */
export function Sidebar({
  profiles,
  loading,
  failed,
  query,
  selectedId,
  tabIds,
  onQueryChange,
  onSelect,
  onOpen,
  onInfo,
  onEdit,
  onRefresh,
  onOpenConsole,
  onDisconnect,
  onDetach,
  onCloseTab,
  onDelete,
  onCreate,
  onRetry,
  onReload,
}: SidebarProps) {
  const { t } = useTranslation();
  const groups = useGroupStore((state) => state.groups);
  const createGroup = useGroupStore((state) => state.create);
  const renameGroup = useGroupStore((state) => state.rename);
  const moveGroup = useGroupStore((state) => state.move);
  const removeGroup = useGroupStore((state) => state.remove);
  const assignGroup = useGroupStore((state) => state.assign);
  const pushToast = useToastStore((state) => state.push);
  const runtimes = useConnectionStore((state) => state.runtimes);
  const sidebarWidth = useUiStore((state) => state.sidebarWidth);
  const setSidebarWidth = useUiStore((state) => state.setSidebarWidth);

  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  // A search opens every branch on a match's path, and keeps its own folded set
  // so the reader can close one again without that choice outliving the search.
  const [searchCollapsed, setSearchCollapsed] = useState<Set<string>>(() => new Set());
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [dragging, setDragging] = useState<Drag | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  // Right-click / hover action menu for a connection, anchored in viewport space.
  const [menu, setMenu] = useState<{ profile: ConnectionProfile; x: number; y: number } | null>(
    null,
  );
  // Pointer-drag bookkeeping (HTML5 DnD is unreliable in Tauri's WKWebView).
  const dragStart = useRef<{
    drag: Drag;
    x: number;
    y: number;
    pointerId: number;
    dx: number;
    dy: number;
  } | null>(null);
  const movedRef = useRef(false);
  const dropTargetRef = useRef<string | null>(null);
  // A floating ghost that tracks the cursor while dragging.
  const previewRef = useRef<HTMLDivElement>(null);
  const previewPos = useRef({ x: 0, y: 0 });

  // The column's right edge: where the drag started, and whether one is live.
  const asideRef = useRef<HTMLElement>(null);
  const widthFrom = useRef<{ x: number; width: number } | null>(null);
  const [resizing, setResizing] = useState(false);
  // True while a file is being written or read, so the file menu cannot be
  // opened twice over.
  const [busyFiles, setBusyFiles] = useState(false);

  function beginWidthDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const aside = asideRef.current;
    if (event.button !== 0 || !aside) {
      return;
    }
    event.preventDefault();
    widthFrom.current = { x: event.clientX, width: aside.getBoundingClientRect().width };
    setResizing(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onWidthDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const from = widthFrom.current;
    const aside = asideRef.current;
    if (!from || !aside) {
      return;
    }
    const width = clampSidebarWidth(from.width + event.clientX - from.x);
    // Written straight to the DOM: a pointer move per frame must not re-render
    // the shell, but everything laid out from the column's width should follow
    // it, so the shell's own variable takes the same value.
    aside.style.width = `${width}px`;
    (aside.closest('.app') as HTMLElement | null)?.style.setProperty(
      '--sidebar-w',
      `${width}px`,
    );
  }

  function endWidthDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const live = widthFrom.current !== null;
    widthFrom.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!live) {
      return;
    }
    setResizing(false);
    // The drag already left the column at its final width; this only remembers
    // it, so the next launch opens the same measure.
    const width = asideRef.current?.getBoundingClientRect().width;
    if (width) {
      setSidebarWidth(width);
    }
  }

  const tree = useMemo(() => buildGroupTree(groups, profiles), [groups, profiles]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) {
      return profiles;
    }
    return profiles.filter((profile) =>
      [
        profile.name,
        profile.host,
        profile.socketPath ?? '',
        groups.find((g) => g.id === profile.group)?.name ?? '',
      ]
        .join(' ')
        .toLocaleLowerCase()
        .includes(needle),
    );
  }, [profiles, query, groups]);

  const searching = query.trim() !== '';
  // Entering or leaving a search starts its branches unfolded, so a group the
  // reader had closed in the full tree never hides what was found.
  useEffect(() => {
    setSearchCollapsed(new Set());
  }, [searching]);
  // A search keeps the rail's shape rather than flattening what it found: the
  // matches stay under the groups they were filed in, and a group with no
  // match anywhere below it is not shown at all.
  const found = useMemo(
    () => (searching ? pruneGroupTree(buildGroupTree(groups, filtered)) : null),
    [searching, groups, filtered],
  );
  // What the list draws: the whole tree, or only the branches that answer the
  // search.
  const shown = found ?? tree;

  function reportError(cause: unknown) {
    pushToast('error', toIpcError(cause).message);
  }

  function toggleGroup(id: string) {
    const update = searching ? setSearchCollapsed : setCollapsedGroups;
    update((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function expandGroup(id: string) {
    setCollapsedGroups((current) => {
      if (!current.has(id)) {
        return current;
      }
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }

  function startCreate(parentId: string | null) {
    setDraft({ id: null, parentId, name: '' });
    if (parentId) {
      expandGroup(parentId);
    }
  }

  function startRename(group: GroupNode['group']) {
    setDraft({ id: group.id, parentId: group.parentId, name: group.name });
  }

  function commitDraft(name: string) {
    if (!draft) {
      return;
    }
    const target = { ...draft, name };
    setDraft(null);
    if (target.id) {
      void renameGroup(target.id, name).catch(reportError);
    } else {
      void createGroup(name, target.parentId).catch(reportError);
    }
  }

  function confirmGroupDelete(id: string) {
    setConfirmDelete(null);
    void removeGroup(id).catch(reportError);
  }

  /** Write the whole rail where the save panel points. */
  async function exportConnections() {
    if (busyFiles) {
      return;
    }
    setBusyFiles(true);
    try {
      // Only what a connection agreed to remember has a secret to carry, and
      // each one leaves the database already sealed for the file.
      const holders = profiles.filter(
        (profile) => profile.hasPassword || profile.ssh.hasPassword,
      );
      const sealed = new Map<string, SecretBundle>();
      if (holders.length > 0) {
        const bundles = await api.exportSecrets(holders.map((profile) => profile.id));
        holders.forEach((profile, index) => {
          const bundle = bundles[index];
          if (bundle) {
            sealed.set(profile.id, bundle);
          }
        });
      }
      const saved = await api.exportJson({
        defaultName: exportFileName(Date.now(), 'json', 'connections'),
        filterLabel: t('connections.fileFilter'),
        text: connectionBundle(profiles, groups, Date.now(), sealed),
      });
      // A dismissed panel is not a failure: nothing was asked to be written.
      if (!saved) {
        return;
      }
      pushToast(
        'success',
        t('connections.exported', { total: profiles.length, name: baseName(saved) }),
      );
    } catch (error) {
      reportError(error);
    } finally {
      setBusyFiles(false);
    }
  }

  /**
   * Read the document the open panel points at and file everything it holds.
   * The tree is walked top-down so a group exists before the connections that
   * name it, and an existing group of the same name under the same parent is
   * reused rather than duplicated.
   */
  async function importConnections() {
    if (busyFiles) {
      return;
    }
    const info = useEditionStore.getState().info;
    if (info !== null && !info.capabilities.connectionImport) {
      pushToast('info', t('settings.licenseLimitConnectionImport'));
    }
    setBusyFiles(true);
    try {
      const picked = await api.filePickText(t('connections.fileFilter'), ['json']);
      if (!picked) {
        return;
      }
      const read = readConnectionBundle(picked.text);
      if (!read.ok) {
        pushToast('error', t(`connections.importProblem.${read.reason}`));
        return;
      }
      const outcome = await fileBundle(read);
      let message = t('connections.imported', { total: outcome.filed });
      if (outcome.unreadable > 0) {
        message = t('connections.importedLocked', {
          total: outcome.filed,
          locked: outcome.unreadable,
        });
      } else if (read.skipped > 0) {
        message = t('connections.importedSkipped', {
          total: outcome.filed,
          skipped: read.skipped,
        });
      }
      pushToast('success', message);
    } catch (error) {
      reportError(error);
    } finally {
      setBusyFiles(false);
    }
  }

  async function fileBundle(
    read: Extract<BundleRead, { ok: true }>,
  ): Promise<{ filed: number; unreadable: number }> {
    // The file's secrets were sealed for this app, not for the machine that
    // wrote them: one call opens every one of them before anything is written.
    const carriers = sealedSecretsIn(read);
    const opened = new Map<BundleConnection, UnsealedSecretBundle>();
    let unreadable = 0;
    if (carriers.length > 0) {
      const answers = await api.unsealSecrets(carriers.map(sealedSecretsOf));
      carriers.forEach((entry, index) => {
        const answer = answers[index];
        if (answer) {
          opened.set(entry, answer);
          unreadable += answer.unreadable;
        }
      });
    }
    let filed = 0;
    const keep = async (entry: BundleConnection, groupId: string | null) => {
      const secret = opened.get(entry);
      await api.saveConnection({
        profile: asProfile(entry, groupId, secret),
        // A file with nothing to open leaves the connection without a secret,
        // and `rememberPassword` is already false for it.
        password: secret?.password,
        sshSecret: secret?.sshSecret,
      });
      filed += 1;
    };
    const walk = async (nodes: BundleGroup[], parentId: string | null) => {
      for (const node of nodes) {
        const groupId = await ensureGroup(node.name, parentId);
        for (const entry of node.connections) {
          await keep(entry, groupId);
        }
        await walk(node.groups, groupId);
      }
    };
    for (const entry of read.connections) {
      await keep(entry, null);
    }
    await walk(read.groups, null);
    await Promise.all([useConnectionStore.getState().load(), useGroupStore.getState().load()]);
    return { filed, unreadable };
  }

  async function ensureGroup(name: string, parentId: string | null): Promise<string> {
    const existing = useGroupStore
      .getState()
      .groups.find((group) => group.parentId === parentId && group.name === name);
    if (existing) {
      return existing.id;
    }
    const created = await createGroup(name, parentId);
    return created.id;
  }

  function canDropOnTarget(drag: Drag, targetId: string | null): boolean {
    if (drag.kind === 'connection' || targetId === null) {
      return true;
    }
    return drag.id !== targetId && !isDescendant(groups, drag.id, targetId);
  }

  /** Nearest drop zone under the pointer, via the same hit-test the tabs use. */
  function resolveTarget(clientX: number, clientY: number): string | null {
    const under = document.elementFromPoint(clientX, clientY);
    return under?.closest('[data-drop-target]')?.getAttribute('data-drop-target') ?? null;
  }

  function commitDrop(drag: Drag, rawTarget: string) {
    const targetId = rawTarget === '__ungrouped' ? null : rawTarget;
    if (drag.kind === 'connection') {
      void assignGroup(drag.id, targetId).catch(reportError);
      return;
    }
    if (canDropOnTarget(drag, targetId)) {
      void moveGroup(drag.id, targetId).catch(reportError);
    }
  }

  /** True once right after a drag, so the trailing click is swallowed. */
  function consumeDragClick(): boolean {
    if (movedRef.current) {
      movedRef.current = false;
      return true;
    }
    return false;
  }

  function beginDrag(event: ReactPointerEvent<HTMLElement>, drag: Drag) {
    if (event.button !== 0) {
      return;
    }
    movedRef.current = false;
    if ((event.target as HTMLElement).closest('[data-no-drag], input')) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    previewPos.current = { x: rect.left, y: rect.top };
    dragStart.current = {
      drag,
      x,
      y,
      pointerId: event.pointerId,
      dx: x - rect.left,
      dy: y - rect.top,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLElement>) {
    const start = dragStart.current;
    if (!start || start.pointerId !== event.pointerId) {
      return;
    }
    if (!movedRef.current) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) {
        return;
      }
      movedRef.current = true;
      setDragging(start.drag);
    }
    const left = event.clientX - start.dx;
    const top = event.clientY - start.dy;
    previewPos.current = { x: left, y: top };
    if (previewRef.current) {
      previewRef.current.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    }
    const raw = resolveTarget(event.clientX, event.clientY);
    const targetId = raw === '__ungrouped' ? null : raw;
    if (raw && canDropOnTarget(start.drag, targetId)) {
      dropTargetRef.current = raw;
      setDropTarget(raw);
      if (raw !== '__ungrouped') {
        expandGroup(raw);
      }
    } else {
      dropTargetRef.current = null;
      setDropTarget(null);
    }
  }

  function endDrag(event: ReactPointerEvent<HTMLElement>) {
    const start = dragStart.current;
    dragStart.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const target = dropTargetRef.current;
    dropTargetRef.current = null;
    setDragging(null);
    setDropTarget(null);
    if (!start || !movedRef.current) {
      return;
    }
    if (target) {
      commitDrop(start.drag, target);
    }
  }

  function renderPreview(drag: Drag) {
    if (drag.kind === 'connection') {
      const profile = profiles.find((item) => item.id === drag.id);
      if (!profile) {
        return null;
      }
      return (
        <span className="conn__meta">
          <span className="conn__name">{profile.name}</span>
        </span>
      );
    }
    const group = groups.find((item) => item.id === drag.id);
    if (!group) {
      return null;
    }
    return (
      <>
        <span className="tree__folder" aria-hidden="true">
          <FolderMark scope="connections" />
        </span>
        <span className="tree__name">{group.name}</span>
      </>
    );
  }

  function renderConnection(profile: ConnectionProfile) {
    const selected = profile.id === selectedId;
    const isDragging = dragging?.kind === 'connection' && dragging.id === profile.id;
    const connected = runtimes[profile.id]?.status === 'connected';
    const hasTab = tabIds.includes(profile.id);
    // Three actions on the row: whichever way the session points, and the two
    // things that change the connection itself. A live session adds the window
    // it can move to. Refreshing it, reading its details and opening its console
    // stay in the right-click menu.
    const actions: {
      key: string;
      label: string;
      icon: ReactNode;
      run: () => void;
      danger?: boolean;
    }[] = [
      // One slot for the session, whichever way it points. The tab strip hides
      // itself while a single connection is open, so dropping that tab has to
      // be reachable from the connection itself.
      connected
        ? {
            key: 'disconnect',
            label: t('menu.disconnect'),
            icon: <PowerOff size={13} />,
            run: () => onDisconnect(profile),
          }
        : hasTab
          ? {
              key: 'closeTab',
              label: t('menu.closeTab'),
              icon: <X size={13} />,
              run: () => onCloseTab(profile),
            }
          : {
              key: 'connect',
              label: t('menu.connect'),
              icon: <Plug size={13} />,
              run: () => onOpen(profile),
            },
      // A live session has a page to show, so it has somewhere else to show it.
      ...(connected
        ? [
            {
              key: 'detach',
              label: t('menu.openInWindow'),
              icon: <SquareArrowOutUpRight size={13} />,
              run: () => onDetach(profile),
            },
          ]
        : []),
      { key: 'edit', label: t('menu.edit'), icon: <Pencil size={13} />, run: () => onEdit(profile) },
      {
        key: 'delete',
        label: t('menu.delete'),
        icon: <Trash2 size={13} />,
        run: () => onDelete(profile),
        danger: true,
      },
    ];
    return (
      <div
        key={profile.id}
        role="button"
        tabIndex={0}
        className={`conn conn--leaf${selected ? ' conn--selected' : ''}${
          profile.color ? ' conn--marked' : ''
        }${isDragging ? ' is-dragging' : ''}`}
        style={markerStyle(profile.color)}
        aria-label={profile.name}
        aria-current={selected ? 'true' : undefined}
        onPointerDown={(event) => beginDrag(event, { kind: 'connection', id: profile.id })}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={() => {
          if (consumeDragClick()) {
            return;
          }
          onSelect(profile);
        }}
        onDoubleClick={() => {
          movedRef.current = false;
          onOpen(profile);
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ profile, x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(profile);
          }
        }}
      >
        <span className="conn__meta">
          {/* The same dot the tab strip puts before a session's name, in the same
              green. A connection that is down keeps the slot but paints nothing,
              so every name starts on the one vertical line. */}
          <span
            className={`conn__dot${connected ? ' conn__dot--live' : ''}`}
            aria-hidden="true"
          />
          {/* The name is written out whole and the row gives it only what the
              three actions leave over, so a long one is cut where it has to be
              rather than at a fixed count. `data-tooltip-when-clipped` asks the
              tooltip layer to show the full name, and only when the ellipsis is
              actually on. */}
          <span className="conn__name" data-tooltip-when-clipped="">
            {profile.name}
          </span>
          {profile.readOnly ? (
            <Lock size={11} className="conn__badge" aria-label={t('detail.readOnly')} />
          ) : null}
        </span>
        <span className="conn__actions" data-no-drag>
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              className={`conn__action${action.danger ? ' conn__action--danger' : ''}`}
              aria-label={action.label}
              data-tooltip={action.label}
              onClick={(event) => {
                event.stopPropagation();
                action.run();
              }}
              onContextMenu={(event) => event.preventDefault()}
            >
              {action.icon}
            </button>
          ))}
        </span>
      </div>
    );
  }

  function renderGroupInput(key: string) {
    return (
      <div className="tree__row tree__row--editing" key={key}>
        <span className="tree__toggle" aria-hidden="true">
          <FolderMark scope="connections" />
        </span>
        <GroupInput
          initial=""
          placeholder={t('sidebar.groupName')}
          onCommit={commitDraft}
          onCancel={() => setDraft(null)}
        />
      </div>
    );
  }

  function renderNode(node: GroupNode): ReactElement {
    const { group } = node;
    const hasKids = node.children.length > 0 || node.connections.length > 0;
    // A search shows what it found, then answers its own folds: the fold set
    // it reads is the search's, not the full tree's.
    const folded = searching ? searchCollapsed : collapsedGroups;
    const open = !folded.has(group.id);
    const renaming = draft?.id === group.id;
    const isDrop =
      dropTarget === group.id && dragging != null && canDropOnTarget(dragging, group.id);
    const isDragging = dragging?.kind === 'group' && dragging.id === group.id;
    const confirming = confirmDelete === group.id;

    return (
      <div className="tree__branch" key={group.id}>
        <div
          className={`tree__row tree__row--group${isDrop ? ' is-drop' : ''}${
            isDragging ? ' is-dragging' : ''
          }`}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          data-drop-target={group.id}
          onPointerDown={(event) => beginDrag(event, { kind: 'group', id: group.id })}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onClick={() => {
            if (consumeDragClick()) {
              return;
            }
            toggleGroup(group.id);
          }}
          onDoubleClick={() => startRename(group)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              toggleGroup(group.id);
            }
          }}
        >
          <span className="tree__toggle" aria-hidden="true">
            {hasKids ? (
              <Caret open={open} />
            ) : (
              <span className="tree__toggle-spacer" />
            )}
          </span>
          <span className="tree__folder" aria-hidden="true">
            <FolderMark scope="connections" />
          </span>
          {renaming ? (
            <GroupInput
              initial={group.name}
              placeholder={t('sidebar.groupName')}
              onCommit={commitDraft}
              onCancel={() => setDraft(null)}
            />
          ) : (
            <span className="tree__name">{group.name}</span>
          )}
          {node.connections.length > 0 ? (
            <span className="tree__count">{node.connections.length}</span>
          ) : null}

          <span className="tree__actions" data-no-drag>
            {confirming ? (
              <>
                <button
                  type="button"
                  className="tree__action tree__action--confirm"
                  data-tooltip={t('sidebar.confirmDelete')}
                  aria-label={t('sidebar.confirmDelete')}
                  onClick={(event) => {
                    event.stopPropagation();
                    confirmGroupDelete(group.id);
                  }}
                >
                  <Check size={12} />
                </button>
                <button
                  type="button"
                  className="tree__action"
                  data-tooltip={t('sidebar.cancelDelete')}
                  aria-label={t('sidebar.cancelDelete')}
                  onClick={(event) => {
                    event.stopPropagation();
                    setConfirmDelete(null);
                  }}
                >
                  <X size={12} />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="tree__action"
                  data-tooltip={t('sidebar.newSubGroup')}
                  aria-label={t('sidebar.newSubGroup')}
                  onClick={(event) => {
                    event.stopPropagation();
                    startCreate(group.id);
                  }}
                >
                  <Plus size={12} />
                </button>
                <button
                  type="button"
                  className="tree__action"
                  data-tooltip={t('sidebar.renameGroup')}
                  aria-label={t('sidebar.renameGroup')}
                  onClick={(event) => {
                    event.stopPropagation();
                    startRename(group);
                  }}
                >
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  className="tree__action tree__action--danger"
                  data-tooltip={t('sidebar.deleteGroup')}
                  aria-label={t('sidebar.deleteGroup')}
                  onClick={(event) => {
                    event.stopPropagation();
                    setConfirmDelete(group.id);
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </>
            )}
          </span>
        </div>

        {open ? (
          <div className="tree__children" data-drop-target={group.id}>
            {node.connections.map((profile) => renderConnection(profile))}
            {node.children.map((child) => renderNode(child))}
            {draft && draft.id === null && draft.parentId === group.id
              ? renderGroupInput(`new-${group.id}`)
              : null}
          </div>
        ) : null}
      </div>
    );
  }

  // The loose bucket doubles as a drop target: it stays on screen while
  // something is dragged even when it holds nothing, so a connection can be
  // taken back out of a group and an empty bucket still has somewhere to aim
  // at. A search that found nothing loose leaves it out instead — there is
  // nothing to aim at, and an empty frame only adds a heading.
  const showUngrouped = !searching || shown.ungrouped.length > 0;
  const ungroupedClass = [
    'tree__ungrouped',
    shown.ungrouped.length === 0 ? 'tree__ungrouped--empty' : '',
    dropTarget === '__ungrouped' && dragging ? 'is-drop' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <aside
      className={`sidebar${resizing ? ' sidebar--resizing' : ''}`}
      ref={asideRef}
      style={sidebarWidth ? ({ width: sidebarWidth } as CSSProperties) : undefined}
      aria-label={t('connections.title')}
    >
      <div className="sidebar__head">
        <div className="sidebar__heading">
          <h2 className="sidebar__title">{t('connections.title')}</h2>
          <span className="sidebar__count">{t('connections.count', { count: profiles.length })}</span>
        </div>
        <div className="sidebar__head-actions">
          <IconButton label={t('sidebar.refreshList')} onClick={onReload}>
            <RotateCw size={16} />
          </IconButton>
          {/* The file actions share one quiet button: the rail is narrow, and
              importing or exporting is a once-in-a-while thing rather than a
              face of its own. */}
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            disabled={busyFiles}
            menu={{
              items: [
                {
                  key: 'import',
                  icon: <FileInput size={13} />,
                  label: t('connections.importAction'),
                },
                {
                  key: 'export',
                  icon: <FileOutput size={13} />,
                  label: t('connections.exportAction'),
                  disabled: profiles.length === 0,
                },
              ],
              onClick: ({ key }) => {
                if (key === 'import') {
                  void importConnections();
                } else {
                  void exportConnections();
                }
              },
            }}
          >
            <span className="sidebar__anchor">
              <IconButton label={t('connections.transfer')}>
                <TransferGlyph />
              </IconButton>
            </span>
          </Dropdown>
          {/* One add button whose menu offers both create actions, so the head
              stays quiet; the span is the ref host antd anchors the menu to.
              Click-triggered (not hover): a hover menu jitters as the pointer
              crosses between the button and the panel in WKWebView. */}
          <Dropdown
            trigger={['click']}
            placement="bottomRight"
            menu={{
              items: [
                { key: 'group', icon: <FolderPlus size={13} />, label: t('sidebar.newGroup') },
                { key: 'connection', icon: <Plug size={13} />, label: t('connections.new') },
              ],
              onClick: ({ key }) => {
                if (key === 'group') {
                  startCreate(null);
                } else {
                  onCreate();
                }
              },
            }}
          >
            <span className="sidebar__anchor">
              <IconButton label={t('sidebar.new')}>
                <Plus size={16} />
              </IconButton>
            </span>
          </Dropdown>
        </div>
      </div>

      <div className="search">
        <Search size={14} aria-hidden="true" />
        <Input
          id="connection-search"
          className="input"
          variant="borderless"
          value={query}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('connections.search')}
          aria-label={t('connections.search')}
          onChange={(event) => onQueryChange(event.target.value)}
        />
        {query ? (
          <IconButton
            label={t('connections.clearSearch')}
            className="search__clear"
            onClick={() => onQueryChange('')}
          >
            <X size={12} />
          </IconButton>
        ) : null}
      </div>

      <div className="sidebar__list">
        {loading ? (
          <div className="sidebar__state">
            <Loader2 size={14} className="spin" aria-hidden="true" />
            <span>{t('connections.loading')}</span>
          </div>
        ) : failed ? (
          <div className="sidebar__state sidebar__state--error" role="alert">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{t('connections.loadFailed')}</span>
            <button type="button" className="link-button" onClick={onRetry}>
              {t('common.retry')}
            </button>
          </div>
        ) : profiles.length === 0 && groups.length === 0 ? (
          <div className="sidebar__empty">
            <p className="sidebar__empty-title">{t('connections.empty.title')}</p>
            <p className="sidebar__empty-body">{t('connections.empty.body')}</p>
          </div>
        ) : searching && filtered.length === 0 ? (
          <div className="sidebar__empty">
            <p className="sidebar__empty-title">{t('connections.noMatches.title')}</p>
            <p className="sidebar__empty-body">{t('connections.noMatches.body')}</p>
          </div>
        ) : (
          <div className="tree">
            {shown.roots.map((node) => renderNode(node))}
            {draft && draft.id === null && draft.parentId === null
              ? renderGroupInput('new-root')
              : null}

            {showUngrouped ? (
              <div className={ungroupedClass} data-drop-target="__ungrouped">
                <div className="tree__ungrouped-label">
                  <span>{t('connections.ungrouped')}</span>
                  {shown.ungrouped.length > 0 ? (
                    <span className="tree__count">{shown.ungrouped.length}</span>
                  ) : null}
                </div>
                {shown.ungrouped.map((profile) => renderConnection(profile))}
              </div>
            ) : null}
          </div>
        )}
      </div>

      <div className="sidebar__footer">
        <Button
          variant="primary"
          className="sidebar__new"
          icon={<Plus size={14} />}
          onClick={onCreate}
        >
          {t('connections.new')}
        </Button>
      </div>

      {/* The column's right edge: drag it to widen or narrow the list. The
          handle straddles the rule so it can be grabbed from either side. */}
      <div
        className="sidebar__resizer"
        role="separator"
        aria-orientation="vertical"
        onPointerDown={beginWidthDrag}
        onPointerMove={onWidthDrag}
        onPointerUp={endWidthDrag}
        onPointerCancel={endWidthDrag}
      />

      {dragging
        ? createPortal(
            <div
              ref={previewRef}
              className={`drag-preview drag-preview--${dragging.kind}`}
              style={{
                transform: `translate3d(${previewPos.current.x}px, ${previewPos.current.y}px, 0)`,
              }}
            >
              {renderPreview(dragging)}
            </div>,
            document.body,
          )
        : null}

      {menu ? (
        <ConnectionMenu
          x={menu.x}
          y={menu.y}
          connected={runtimes[menu.profile.id]?.status === 'connected'}
          hasTab={tabIds.includes(menu.profile.id)}
          onClose={() => setMenu(null)}
          onInfo={() => onInfo(menu.profile)}
          onConnect={() => onOpen(menu.profile)}
          onDisconnect={() => onDisconnect(menu.profile)}
          onCloseTab={() => onCloseTab(menu.profile)}
          onConsole={() => onOpenConsole(menu.profile)}
          onRefresh={() => onRefresh(menu.profile)}
          onDetach={() => onDetach(menu.profile)}
          onEdit={() => onEdit(menu.profile)}
          onDelete={() => onDelete(menu.profile)}
        />
      ) : null}
    </aside>
  );
}

/** Every entry in the file that carries a sealed secret, in file order. */
function sealedSecretsIn(read: Extract<BundleRead, { ok: true }>): BundleConnection[] {
  const out: BundleConnection[] = [];
  const visit = (entry: BundleConnection) => {
    if (entry.password !== null || entry.ssh.password !== null) {
      out.push(entry);
    }
  };
  const walk = (nodes: BundleGroup[]) => {
    for (const node of nodes) {
      node.connections.forEach(visit);
      walk(node.groups);
    }
  };
  read.connections.forEach(visit);
  walk(read.groups);
  return out;
}

/** The sealed halves of one entry, in the shape the command opens. */
function sealedSecretsOf(entry: BundleConnection): SecretBundle {
  return {
    password: entry.password ?? undefined,
    sshSecret: entry.ssh.password ?? undefined,
  };
}

/**
 * The profile an imported entry writes. Every one is new: ids belong to the
 * machine the file was written on. The file's carrier fields are not part of a
 * profile — the backend seals the plain secret it is handed — so they are
 * dropped here, and remembering only stands when a secret actually opened.
 */
function asProfile(
  entry: BundleConnection,
  groupId: string | null,
  secret: UnsealedSecretBundle | undefined,
): ConnectionProfile {
  const { password: _sealed, ssh, ...rest } = entry;
  const { password: _tunnel, ...tunnel } = ssh;
  return {
    ...emptyProfile(),
    ...rest,
    id: NIL_UUID,
    group: groupId,
    hasPassword: false,
    rememberPassword:
      entry.rememberPassword &&
      secret !== undefined &&
      (secret.password !== undefined || secret.sshSecret !== undefined),
    ssh: { ...tunnel, hasPassword: false },
  };
}

/** Focused, auto-selecting inline field for creating or renaming a group. */
function GroupInput({
  initial,
  placeholder,
  onCommit,
  onCancel,
}: {
  initial: string;
  placeholder: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<InputRef>(null);
  const done = useRef(false);

  useEffect(() => {
    // A rename opens with the current name picked, so typing replaces it whole.
    ref.current?.focus({ cursor: 'all' });
  }, []);

  function commit(raw: string) {
    if (done.current) {
      return;
    }
    done.current = true;
    const trimmed = raw.trim();
    if (trimmed) {
      onCommit(trimmed);
    } else {
      onCancel();
    }
  }

  return (
    <Input
      ref={ref}
      className="tree__input"
      size="small"
      value={value}
      placeholder={placeholder}
      spellCheck={false}
      autoComplete="off"
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => commit(value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          commit(value);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          done.current = true;
          onCancel();
        }
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    />
  );
}
