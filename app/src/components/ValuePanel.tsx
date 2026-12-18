import { createContext, lazy, memo, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowDown, ArrowRight, ArrowUp, Check, Clock, Copy, Eye, EyeOff, GitCompare, Hash, Info, Loader2, List, Lock, Expand, Shrink, Pencil, Plus, RotateCcw, RotateCw, Save, SquareArrowOutUpRight, Star, Trash2, X } from 'lucide-react';
import { Checkbox, Input } from 'antd';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { redisRowCommand, redisStreamEntryCommand, redisWriteCommand } from '../lib/keyCommand';
import {
  STREAM_PAGE_SIZE,
  formatStreamTime,
  streamFieldsJson,
  streamFieldsPrettyJson,
  streamIdKey,
} from '../lib/stream';
import { formatScore } from '../lib/geo';
import { formatTtlCountdown } from '../lib/format';
import {
  draftFieldLabelKey,
  draftOps,
  draftShapeOf,
  draftValueLabelKey,
  emptyRow,
  usedRows,
  validateDraft,
  type DraftRow,
  type KeyDraft,
  type RowField,
} from '../lib/keyDraft';
import { clampTtlDraft, resolveTtl, TTL_PRESETS, TTL_UNITS } from '../lib/ttl';
import { matchingRule } from '../lib/redact';
import { useRedactStore } from '../store/redact';
import { useSavedKeysStore } from '../store/savedKeys';
import { isValueFilterActive } from '../lib/valueFilter';
import { readValueView, writeValueView } from '../lib/valueView';
import {
  cellDisplay,
  decodePage,
  decodeValue,
  encodeText,
  isBinaryPayload,
  isEncodableDecoder,
  rawSamples,
  type DecodedResult,
} from '../lib/decode';
import { api, toIpcError } from '../lib/ipc';
import { formatForViewer, type ViewerFormat } from '../lib/viewer';
import { pageTextSample, sniffDecoder, sniffViewer } from '../lib/sniff';
import {
  evaluateRowDraft,
  rowAddressOf,
  rowMetaKey,
  rowMetaOf,
  rowValueKey,
  rowWriteOps,
  type EditableRowKind,
  type RowEdit,
  type RowSubject,
} from '../lib/rowDraft';
import { autoPickDecoder, autoPickViewer, resolveDecoder, resolveViewer } from '../lib/formatChoices';
import type { ConnectionProfile, HashEntry, KeyMeta, StreamEntry, ValueEnvelope, ValuePage, ValueWriteOp } from '../lib/types';
import { useDecoderStore } from '../store/decoders';
import { useFormatChoiceStore } from '../store/formatChoices';
import { useInspectorStore, type InspectorTab } from '../store/inspector';
import { canLoadMore, useValueStore, valueEntryId } from '../store/value';
import { useKeyspaceStore } from '../store/keyspace';
import { useRowPaneStore } from '../store/rowPane';
import { useToastStore } from '../store/toast';
import { useInspectorSingle } from '../store/ui';
import { CollectionBar } from './CollectionBar';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { GeoEditor } from './GeoEditor';
import { KeyCopyDialog } from './KeyCopyDialog';
import { KeyExportDialog } from './KeyExportDialog';
import { KeyMigrateDialog } from './KeyMigrateDialog';
import { KeyVersionDialog } from './KeyVersionDialog';
import { ListDeleteRowsDialog } from './ListDeleteRowsDialog';
import { RowMoreMenu, rowMenuIcons, type RowMenuAction } from './RowMoreMenu';
import { ValueMoreMenu } from './ValueMoreMenu';
import { StreamAddDialog } from './StreamAddDialog';
import { StreamGroupsPanel } from './StreamGroupsPanel';
import {
  DiffHint,
  useDiffHint,
  useVersionHint,
  VersionHint,
  type DiffHintControl,
} from './TabHint';
import { UnsavedCloseDialog } from './UnsavedCloseDialog';
import { ValueTabs } from './ValueTabs';
import { ValueFilterBar } from './ValueFilterBar';
import { ValueFormatControls } from './ValueFormatControls';
import { Button, Field, IconButton, Modal, Select, Switch, VersionBranchIcon } from './ui';

// Monaco is heavy — the editor core, its language service and two workers —
// so it is fetched the first time a payload is opened rather than with the
// panel itself.
const ValueCodeEditor = lazy(() =>
  import('./ValueCodeEditor').then((module) => ({ default: module.ValueCodeEditor })),
);
// The comparison is a second Monaco surface, so it too arrives on demand — the
// first time an unsaved draft is read against the value it was typed over.
const TextDiffEditor = lazy(() =>
  import('./TextDiffEditor').then((module) => ({ default: module.TextDiffEditor })),
);

const noop = () => {};

/** What the payload area shows while the editor chunk is on its way. */
function EditorLoading() {
  return (
    <div className="value-panel__state">
      <Loader2 size={15} className="spin" aria-hidden="true" />
    </div>
  );
}

/** How long a draft exists before the compare card points at itself. */
const COMPARE_HINT_DELAY = 600;

/** How long after a save the version card points at the icon. */
const VERSION_HINT_DELAY = 600;

/**
 * The compare button of an editor that holds a draft, and the card that sits
 * beside it. The button is only there when there is something to compare, so
 * the card never teaches a gesture the panel lacks. The card speaks up by
 * itself the first time this editor holds a draft — a button that appears on
 * its own is easy to miss — and then stays quiet until it is asked for, so a
 * long edit is not interrupted once per keystroke.
 */
function CompareButton({
  control,
  label,
  pressed,
  disabled,
  size,
  onClick,
}: {
  control: DiffHintControl;
  label: string;
  pressed: boolean;
  disabled?: boolean;
  size: number;
  onClick: () => void;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  // The card outlives neither the button nor the draft: a save or a revert
  // takes the button away, and a card left pointing at nothing would be a
  // ghost of an edit that no longer exists.
  const hint = useRef(control);
  hint.current = control;
  const labelRef = useRef(label);
  labelRef.current = label;
  useEffect(() => () => hint.current.close(), []);

  // One unprompted appearance per editor, timed from the moment the draft
  // exists. It stays until it is answered or the draft it points at goes away.
  useEffect(() => {
    if (disabled) {
      return;
    }
    const speak = window.setTimeout(() => {
      const box = anchor.current?.getBoundingClientRect();
      // A pane the tab strip has hidden has no box to point at, and a window
      // behind another would lose the card before anyone saw it.
      if (!box || box.width === 0 || document.hidden) {
        return;
      }
      hint.current.once(box, labelRef.current);
    }, COMPARE_HINT_DELAY);
    return () => window.clearTimeout(speak);
  }, [disabled]);

  return (
    <span ref={anchor} className="value-tip-anchor">
      <IconButton
        label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onPointerEnter={(event) => {
          if (disabled) {
            return;
          }
          // Asking by hand settles it: no card has to appear on its own later.
          hint.current.consume();
          hint.current.enter(event.currentTarget.getBoundingClientRect(), labelRef.current);
        }}
        onPointerLeave={control.leave}
        onClick={() => {
          control.close();
          onClick();
        }}
      >
        <GitCompare size={size} />
      </IconButton>
    </span>
  );
}

/**
 * An unsaved draft read against the value it was typed over: the same two-pane
 * diff the configuration comparison draws, in the same cell as the editor, so
 * looking back at what changed does not cost the draft.
 */
function DraftDiff({ original, modified }: { original: string; modified: string }) {
  const { t } = useTranslation();
  return (
    <Suspense fallback={<DiffLoading />}>
      <TextDiffEditor
        original={original}
        modified={modified}
        ignoreTrimWhitespace={false}
        ariaLabel={t('value.diffTitle')}
      />
    </Suspense>
  );
}

/** The cell the comparison will fill, held while its chunk is on its way. */
function DiffLoading() {
  return (
    <div className="text-diff value-diff__loading">
      <Loader2 size={15} className="spin" aria-hidden="true" />
    </div>
  );
}

/**
 * The panel's save on the platform's own chord — ⌘S on a Mac, Ctrl+S
 * elsewhere. It is bound only while the draft is actually writable, so a clean
 * payload keeps the key for the window, and a draft the save button would
 * refuse (invalid JSON, a derived view, no encoder) is not written from the
 * keyboard either.
 */
function useSaveShortcut<T extends HTMLElement>(enabled: boolean, save: () => void) {
  // Where this editor sits, so the chord can be told to belong to the pane on
  // screen — every open tab keeps its editors mounted, hidden or not.
  const root = useRef<T>(null);
  // The listener is bound once per enabled draft, not once per keystroke of
  // one, so it reads the latest save through a ref rather than re-binding.
  const latest = useRef(save);
  useEffect(() => {
    latest.current = save;
  });
  useEffect(() => {
    if (!enabled) {
      return;
    }
    function onKeyDown(event: KeyboardEvent) {
      const chord = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
      if (!chord || event.isComposing || event.key.toLowerCase() !== 's') {
        return;
      }
      const pane = root.current?.closest('.value-panel-host__pane');
      if (pane?.hasAttribute('hidden')) {
        return;
      }
      // A dialog in front of the panel is the one writing at that moment: the
      // chord belongs to it, not to the payload underneath.
      const target = event.target instanceof Element ? event.target : null;
      if (document.querySelector('dialog[open]') || target?.closest('.ant-modal')) {
        return;
      }
      event.preventDefault();
      latest.current();
    }
    // Capture, so the editor inside the panel — a key handler of its own —
    // cannot swallow the chord before the panel decides what it means.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [enabled]);
  return root;
}

interface ValuePanelProps {
  profile: ConnectionProfile;
  /** Move one key out of the strip into a window of its own. Absent in that
   *  window itself, where there is nowhere further to move it. */
  onDetach?: (db: number, key: string) => void;
}

type ValueOp = 'ttl' | 'rename' | 'delete' | null;

/**
 * Live TTL readout for the inspector header. It counts the snapshot down once a
 * second from the moment the metadata arrived (or a new TTL was set / the tab
 * switched), so the badge ticks for real instead of freezing at load-time. The
 * 1s interval lives here — and only this small span re-renders each tick — so
 * the countdown never repaints the whole value panel. A null / non-positive
 * ttlMs means the key never expires, and no interval is started for it.
 */
function TtlCountdown({
  ttlMs,
  dayLabel,
  permanentLabel,
}: {
  ttlMs: number | null;
  dayLabel: string;
  permanentLabel: string;
}) {
  const [remaining, setRemaining] = useState(ttlMs);
  // Re-sync synchronously during render when the snapshot changes, so a stale
  // figure never flashes in the frame before the interval effect runs.
  const [source, setSource] = useState(ttlMs);
  if (source !== ttlMs) {
    setSource(ttlMs);
    setRemaining(ttlMs);
  }
  useEffect(() => {
    if (ttlMs === null || ttlMs <= 0) {
      return;
    }
    const deadline = Date.now() + ttlMs;
    const id = window.setInterval(() => {
      const left = deadline - Date.now();
      if (left <= 0) {
        setRemaining(0);
        window.clearInterval(id);
      } else {
        setRemaining(left);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [ttlMs]);
  return (
    <span className="value-ttl__text mono">
      {formatTtlCountdown(remaining, dayLabel) ?? permanentLabel}
    </span>
  );
}

/** Key types that accept a new element via the toolbar insert popover. */
type InsertKind = 'list' | 'set' | 'zset' | 'hash';

/**
 * Host for the key inspector. With tabs, the strip and every open panel stay
 * mounted (inactive ones are hidden), so drafts, scroll offsets and open
 * popovers survive a switch. The keyspace selection stays the single entry
 * point — trees, search results and tabs all funnel through `selectKey` — and
 * the effect below turns that selection into the focused tab. A cap of one
 * drops the strip and inspects just the selected key.
 */
export function ValuePanel({ profile, onDetach }: ValuePanelProps) {
  const { t } = useTranslation();
  const single = useInspectorSingle();
  const openTab = useInspectorStore((state) => state.open);
  const conn = useInspectorStore((state) => state.byConn[profile.id]);
  const selectedDb = useKeyspaceStore((state) => state.conns[profile.id]?.selectedKey?.db ?? null);
  const selectedKey = useKeyspaceStore((state) => state.conns[profile.id]?.selectedKey?.key ?? null);
  const selectKey = useKeyspaceStore((state) => state.selectKey);
  const pushToast = useToastStore((state) => state.push);
  const tabs = conn?.tabs ?? EMPTY_TABS;
  const activeId = conn?.activeId ?? null;

  // Selection drives tab creation; opening a key that is already open only
  // focuses it. At the cap the highlight is pulled back onto the tab that
  // stayed in front, so no row is marked as inspected when it is not.
  useEffect(() => {
    if (single || selectedDb === null || selectedKey === null) {
      return;
    }
    const result = openTab(profile.id, selectedDb, selectedKey);
    if (result.status === 'limit') {
      pushToast('error', t('value.tabLimit', { count: result.limit }));
      selectKey(profile.id, result.active?.db ?? selectedDb, result.active?.key ?? null);
    }
  }, [single, selectedDb, selectedKey, profile.id, openTab, pushToast, selectKey, t]);

  if (single) {
    return selectedDb !== null && selectedKey !== null ? (
      <ValuePanelBody
        profile={profile}
        db={selectedDb}
        keyName={selectedKey}
        showClose
        onDetach={onDetach}
      />
    ) : null;
  }

  return (
    <div className="value-panel-host">
      <ValueTabs
        connectionId={profile.id}
        tabs={tabs}
        activeId={activeId}
        onDetach={onDetach ? (tab) => onDetach(tab.db, tab.key) : undefined}
      />
      <div className="value-panel-host__panes">
        {/* Visibility sits on this wrapper rather than on the body itself.
            Switching tabs then only flips an attribute: the memoised body below
            compares equal on every prop and keeps its whole subtree — tables,
            editors, drafts, scroll offsets — untouched. Passing `hidden` into
            the body made each switch re-render every open tab, and a handful of
            open collection pages is enough of a cost for the click to lag. */}
        {/* With one tab the strip hides itself, so the corner close tab comes
            back on the body: the key can still be closed from either mode. */}
        {tabs.map((tab) => (
          <div key={tab.id} className="value-panel-host__pane" hidden={tab.id !== activeId}>
            <ValuePanelBody
              profile={profile}
              tabId={tab.id}
              db={tab.db}
              keyName={tab.key}
              showClose={tabs.length === 1}
              onDetach={onDetach}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

const EMPTY_TABS: InspectorTab[] = [];

interface ValueScopeValue {
  connectionId: string;
  db: number;
  key: string;
  entryId: string;
}

/**
 * The editors deep inside a panel write through this scope. Every tab renders
 * its own provider, so a hash edit in a background tab can never land in the
 * entry of the tab that happens to be in front.
 */
const ValueScope = createContext<ValueScopeValue | null>(null);

/** Opens this connection's read-only switch, when the shell offers a route to
 *  it. A window that has no settings of its own simply leaves it unset. */
export const ReadOnlySettingsContext = createContext<(() => void) | null>(null);

function useValueScope(): ValueScopeValue {
  const scope = useContext(ValueScope);
  if (!scope) {
    throw new Error('useValueScope must be used inside a value panel');
  }
  return scope;
}

/**
 * One key's inspector body. Its data comes from the (connection, db, key)
 * entry rather than the global selection, so a hidden tab keeps rendering the
 * key it was opened on.
 */
const ValuePanelBody = memo(function ValuePanelBody({
  profile,
  db,
  keyName,
  tabId,
  showClose = false,
  onDetach,
}: {
  profile: ConnectionProfile;
  db: number;
  keyName: string;
  tabId?: string;
  showClose?: boolean;
  onDetach?: (db: number, key: string) => void;
}) {
  const { t } = useTranslation();
  const openReadOnlySettings = useContext(ReadOnlySettingsContext);
  const connectionId = profile.id;
  const key = keyName;
  const entryId = valueEntryId(connectionId, db, key);
  const entry = useValueStore((state) => state.entries[entryId]);
  const load = useValueStore((state) => state.load);
  const selectKey = useKeyspaceStore((state) => state.selectKey);
  const closeTab = useInspectorStore((state) => state.close);
  const retargetTab = useInspectorStore((state) => state.retarget);
  const revealed = useRedactStore((state) => state.revealed[entryId] === true);
  const reveal = useRedactStore((state) => state.reveal);
  const conceal = useRedactStore((state) => state.conceal);
  const pinned = useSavedKeysStore((state) =>
    (state.favorites[connectionId] ?? []).some((row) => row.db === db && row.key === key),
  );

  const [ttlDraft, setTtlDraft] = useState('');
  const [ttlUnit, setTtlUnit] = useState(0);
  const [renameDraft, setRenameDraft] = useState('');
  const [copyOpen, setCopyOpen] = useState(false);
  const [deleteWithSaved, setDeleteWithSaved] = useState(true);
  const [activeOp, setActiveOp] = useState<ValueOp>(null);
  const [renaming, setRenaming] = useState(false);
  // A draft living in the editor below: the corner close asks before it goes,
  // and the strip is told so a tab's × can ask too.
  const [drafting, setDrafting] = useState(false);
  const [closeAsk, setCloseAsk] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [migrateOpen, setMigrateOpen] = useState(false);
  const versionHint = useVersionHint();
  const versionAnchor = useRef<HTMLSpanElement>(null);
  const versionHintRef = useRef(versionHint);
  versionHintRef.current = versionHint;
  const versionLabel = t('value.versionHistory');
  const versionLabelRef = useRef(versionLabel);
  versionLabelRef.current = versionLabel;
  const setUnsaved = useInspectorStore((state) => state.setUnsaved);
  // Auto-refresh: off by default. Hovering the reload button reveals a panel to
  // arm it and pick a cadence; while armed the button stays lit and keeps
  // spinning, so a live key can be watched for a task landing its result.
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [intervalText, setIntervalText] = useState('2');
  const [refreshPanelOpen, setRefreshPanelOpen] = useState(false);
  // Bumped on every manual click. The interval effect depends on it, so a
  // click refreshes now and restarts the cadence from that moment, instead of
  // landing a second read a fraction of a second later.
  const [reloadPulse, setReloadPulse] = useState(0);
  const intervalSec = Math.min(600, Math.max(1, Number(intervalText) || 2));

  // Mounting a tab loads its key. A rename retargets the tab onto the new key,
  // which arrives here as a key change and refetches in place.
  useEffect(() => {
    // Record the visit after the value arrives, so the shelf remembers the
    // real type instead of the index's often-unknown `none`.
    void load(connectionId, db, key).then(() => {
      const loaded = useValueStore.getState().entries[entryId]?.envelope;
      void useSavedKeysStore
        .getState()
        .recordVisit(connectionId, db, key, loaded?.keyType ?? 'none');
    });
    setTtlDraft('');
    setTtlUnit(0);
    setRenameDraft('');
    setCopyOpen(false);
    setDeleteWithSaved(true);
    setActiveOp(null);
    setRenaming(false);
    setVersionsOpen(false);
    setExportOpen(false);
    setMigrateOpen(false);
    // A retargeted or remounted tab never carries a previous key's live watch.
    setAutoRefresh(false);
    setRefreshPanelOpen(false);
  }, [connectionId, db, key, load]);

  // The strip reads this mark to know which tab a close would cost; a tab
  // hidden behind another keeps its draft and is listed all the same.
  useEffect(() => {
    if (tabId) {
      setUnsaved(tabId, drafting);
    }
  }, [tabId, drafting, setUnsaved]);

  // The version card speaks after a save, not while a draft is open: a draft is
  // not a version yet. The store bumps the sequence only on a successful write,
  // so a revert or a failed save never brings the card up.
  const savedSeq = entry?.savedSeq ?? 0;
  const seenSave = useRef<{ id: string; seq: number } | null>(null);
  useEffect(() => () => versionHintRef.current.close(), []);
  useEffect(() => {
    // A tab opened on an already-saved key starts from that key's sequence;
    // only a save made while it is open counts as a new event.
    const seen = seenSave.current;
    if (!seen || seen.id !== entryId) {
      seenSave.current = { id: entryId, seq: savedSeq };
      return;
    }
    if (savedSeq === seen.seq) {
      return;
    }
    seenSave.current = { id: entryId, seq: savedSeq };
    const speak = window.setTimeout(() => {
      const box = versionAnchor.current?.getBoundingClientRect();
      if (!box || box.width === 0 || document.hidden) {
        return;
      }
      versionHintRef.current.once(box, versionLabelRef.current);
    }, VERSION_HINT_DELAY);
    return () => window.clearTimeout(speak);
  }, [entryId, savedSeq]);

  // The editor is a multi-megabyte lazy chunk and the row inspector can ask for
  // it on the very first click. Warming it once the pane has settled keeps that
  // click from paying the module load.
  useEffect(() => {
    const timer = window.setTimeout(() => void import('./ValueCodeEditor'), 1500);
    return () => window.clearTimeout(timer);
  }, []);

  // While armed, re-read the value on the chosen cadence. `load` keeps the
  // envelope when the key is already open, so the body refreshes in place.
  useEffect(() => {
    if (!autoRefresh) {
      return;
    }
    const timer = window.setInterval(() => {
      void useValueStore.getState().refresh(entryId);
    }, intervalSec * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, intervalSec, entryId, reloadPulse]);

  const readOnly = profile.readOnly;
  const envelope = entry?.envelope ?? null;
  const scope = useMemo<ValueScopeValue>(
    () => ({ connectionId, db, key, entryId }),
    [connectionId, db, key, entryId],
  );
  const ttl = useMemo(() => resolveTtl(ttlDraft, TTL_UNITS[ttlUnit].ms), [ttlDraft, ttlUnit]);
  const redaction = matchingRule(key, profile.redactRules ?? []);
  const hidden = redaction !== null && !revealed;
  const redactionPattern = redaction?.pattern ?? null;

  // The rule that hides this key belongs to the connection and can be edited
  // while the tab stays open. A change means the earlier glance no longer
  // stands: the value is checked against the rules again and the gate returns.
  //
  // Mounting the panel is the other re-check: a tab that is opened — a fresh
  // one, or the same key opened again after its tab was closed — starts at the
  // gate, while switching between tabs that are already open keeps whatever
  // each of them was last left at (see ValuePanel: hidden panes stay mounted).
  useEffect(() => {
    conceal(entryId);
  }, [conceal, entryId, redactionPattern]);
  const renameTarget = renameDraft.trim();
  const canRename = renameTarget !== '' && renameTarget !== key;

  // Each action button reveals its own follow-up step; clicking the same
  // button again collapses it.
  function openOp(op: Exclude<ValueOp, null>) {
    setActiveOp((current) => (current === op ? null : op));
    if (op === 'rename') {
      setRenameDraft(key);
    }
    if (op === 'ttl') {
      setTtlDraft('');
      setTtlUnit(0);
    }
    if (op === 'delete') {
      setDeleteWithSaved(true);
    }
  }

  async function applyTtl() {
    if (!ttl.valid) {
      return;
    }
    // ttl.ms is null for a count at or below -1/0, which the store turns into a
    // PERSIST — the key stops expiring. A positive count becomes PEXPIRE.
    const ok = await useValueStore.getState().setTtl(connectionId, db, key, ttl.ms);
    if (ok) {
      setTtlDraft('');
      setTtlUnit(0);
      setActiveOp(null);
    }
  }

  async function applyRename() {
    if (!canRename) {
      return;
    }
    const ok = await useValueStore.getState().renameKey(connectionId, db, key, renameTarget);
    if (!ok) {
      return;
    }
    // Keep the tab in place (same id, same drafts) but pointing at the new name.
    if (tabId) {
      retargetTab(connectionId, tabId, db, renameTarget);
    }
    selectKey(connectionId, db, renameTarget);
    setRenameDraft('');
    setRenaming(false);
    setActiveOp(null);
  }

  function startRename() {
    setActiveOp(null);
    setRenameDraft(key);
    setRenaming(true);
  }

  function cancelRename() {
    setRenaming(false);
    setRenameDraft('');
  }

  function startCopy() {
    setCopyOpen(true);
  }

  async function applyCopy(target: string) {
    const to = target.trim();
    if (!to || to === key) {
      return;
    }
    const ok = await useValueStore.getState().copyKey(connectionId, db, key, to);
    if (ok) {
      setCopyOpen(false);
    }
  }

  function copyWriteCommand() {
    if (!envelope) {
      return;
    }
    const command = redisWriteCommand(envelope);
    if (!command) {
      useToastStore.getState().push('error', t('value.copyCommandUnsupported'));
      return;
    }
    void copyToClipboard(command);
  }

  async function applyDelete() {
    const ok = await useValueStore.getState().removeKey(connectionId, db, key);
    if (!ok) {
      return;
    }
    if (deleteWithSaved) {
      // The key is gone from Redis, so its pins and visit record would only
      // lead to dead links. Drop both shelves' copies for this exact key.
      const saved = useSavedKeysStore.getState();
      if (
        saved.favorites[connectionId]?.some((row) => row.db === db && row.key === key)
      ) {
        await saved.toggleFavorite(connectionId, db, key, envelope?.keyType ?? 'none');
      }
      if (saved.history[connectionId]?.some((row) => row.db === db && row.key === key)) {
        await saved.removeHistory(connectionId, db, key);
      }
    }
    setActiveOp(null);
    // Deleting a key is closing its tab: the neighbour takes over, exactly as
    // it does for the tab's own ×.
    closeKey();
  }

  function reloadValue() {
    void useValueStore.getState().refresh(entryId);
    setReloadPulse((current) => current + 1);
  }

  async function toggleFavorite() {
    try {
      await useSavedKeysStore
        .getState()
        .toggleFavorite(connectionId, db, key, envelope?.keyType ?? 'none');
    } catch (error) {
      const message = toIpcError(error).message;
      useToastStore.getState().push('error', message);
    }
  }

  /** The corner tab's close: ask while a draft is still in the editor. */
  function closePanel() {
    if (drafting) {
      setCloseAsk(true);
      return;
    }
    closeKey();
  }

  /** With a tab, focus hands to the neighbour the way the strip's × does;
      without one there is only a selection to clear. */
  function closeKey() {
    if (tabId) {
      closeTab(connectionId, tabId);
    } else {
      selectKey(connectionId, db, null);
    }
  }

  return (
    <ValueScope.Provider value={scope}>
      <section className="value-panel" aria-label={t('value.title')}>
        <header className="value-panel__head">
          <div className="value-panel__identity">
            <div className="value-panel__titlerow">
              <div className="value-keyline">
                {envelope ? (
                  <span className={`value-type value-type--${envelope.keyType}`}>
                    {envelope.keyType}
                  </span>
                ) : null}
                <div className="value-keyfield">
                  <Input
                    className="input value-panel__key mono"
                    variant="borderless"
                    value={renaming ? renameDraft : key}
                    readOnly={!renaming}
                    spellCheck={false}
                    autoComplete="off"
                    autoFocus={renaming}
                    title={key}
                    aria-label={t('value.keyName')}
                    onFocus={(event) => event.currentTarget.select()}
                    onChange={(event) => {
                      if (renaming) {
                        setRenameDraft(event.target.value);
                      }
                    }}
                    onKeyDown={(event) => {
                      if (!renaming) {
                        return;
                      }
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void applyRename();
                      } else if (event.key === 'Escape') {
                        event.preventDefault();
                        cancelRename();
                      }
                    }}
                  />
                  {renaming ? (
                    <>
                      <IconButton
                        label={t('common.ok')}
                        disabled={!canRename}
                        onClick={() => void applyRename()}
                      >
                        <Check size={15} />
                      </IconButton>
                      <IconButton label={t('common.cancel')} onClick={cancelRename}>
                        <X size={15} />
                      </IconButton>
                    </>
                  ) : (
                    <>
                      <div
                        className="value-refresh"
                        onMouseEnter={() => setRefreshPanelOpen(true)}
                        onMouseLeave={() => setRefreshPanelOpen(false)}
                      >
                        <button
                          type="button"
                          className={`icon-button value-refresh__btn${
                            autoRefresh ? ' value-refresh__btn--on' : ''
                          }`}
                          aria-label={t('value.reload')}
                          aria-pressed={autoRefresh}
                          onClick={reloadValue}
                        >
                          <RotateCw
                            size={14}
                            className={autoRefresh || entry?.loading ? 'spin' : undefined}
                          />
                        </button>
                        {refreshPanelOpen ? (
                          <div
                            className="value-refresh__panel"
                            role="group"
                            aria-label={t('value.autoRefresh')}
                          >
                            <div className="value-refresh__row">
                              <span className="value-refresh__label">{t('value.autoRefresh')}</span>
                              <Switch
                                checked={autoRefresh}
                                label={t('value.autoRefresh')}
                                onChange={setAutoRefresh}
                              />
                            </div>
                            <div className="value-refresh__row">
                              <span className="value-refresh__label">
                                {t('value.refreshInterval')}
                              </span>
                              <span className="value-refresh__interval">
                                <Input
                                  className="input mono"
                                  type="text"
                                  inputMode="numeric"
                                  value={intervalText}
                                  aria-label={t('value.refreshInterval')}
                                  onChange={(event) =>
                                    setIntervalText(
                                      event.target.value.replace(/\D/g, '').slice(0, 3),
                                    )
                                  }
                                />
                                <span className="value-refresh__unit">
                                  {t('value.intervalSeconds')}
                                </span>
                              </span>
                            </div>
                          </div>
                        ) : null}
                      </div>
                      <IconButton label={t('value.copyKey')} onClick={() => void copyToClipboard(key)}>
                        <Copy size={14} />
                      </IconButton>
                      <span ref={versionAnchor} className="value-tip-anchor">
                        <IconButton
                          label={t('value.versionHistory')}
                          onPointerEnter={(event) => {
                            versionHint.consume();
                            versionHint.enter(
                              event.currentTarget.getBoundingClientRect(),
                              versionLabel,
                            );
                          }}
                          onClick={() => {
                            versionHint.close();
                            setVersionsOpen(true);
                          }}
                        >
                          <VersionBranchIcon size={14} />
                        </IconButton>
                      </span>
                      {!readOnly && envelope ? (
                        <IconButton label={t('value.rename')} onClick={startRename}>
                          <Pencil size={14} />
                        </IconButton>
                      ) : null}
                      {onDetach ? (
                        <IconButton label={t('value.openInWindow')} onClick={() => onDetach(db, key)}>
                          <SquareArrowOutUpRight size={14} />
                        </IconButton>
                      ) : null}
                    </>
                  )}
                  {readOnly && envelope ? (
                    <button
                      type="button"
                      className="value-panel__readonly"
                      data-tooltip={t('value.readOnlyHint')}
                      aria-label={t('value.readOnlyHint')}
                      onClick={openReadOnlySettings ?? undefined}
                    >
                      <Lock size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </div>
              {envelope ? (
                <div className="value-op-anchor value-op-anchor--ttl">
                  {readOnly ? (
                    <span className="value-ttl">
                      <Clock size={13} />
                      <TtlCountdown
                        ttlMs={envelope.meta.ttlMs}
                        dayLabel={t('value.ttlDayUnit')}
                        permanentLabel={t('value.permanent')}
                      />
                    </span>
                  ) : (
                    <button
                      type="button"
                      className={`value-ttl${activeOp === 'ttl' ? ' value-ttl--on' : ''}`}
                      aria-label={t('value.applyTtl')}
                      data-tooltip={t('value.applyTtl')}
                      onClick={() => openOp('ttl')}
                    >
                      <Clock size={13} />
                      <TtlCountdown
                        ttlMs={envelope.meta.ttlMs}
                        dayLabel={t('value.ttlDayUnit')}
                        permanentLabel={t('value.permanent')}
                      />
                    </button>
                  )}
                  {activeOp === 'ttl' ? (
                    <div className="value-op-popover value-op-popover--left value-op-popover--ttl">
                      <div className="value-ttl__row">
                        <Input
                          className="input value-ttl__input mono"
                          type="number"
                          min={-1}
                          step={1}
                          autoFocus
                          value={ttlDraft}
                          placeholder="-1"
                          onChange={(event) => setTtlDraft(clampTtlDraft(event.target.value))}
                        />
                        <Select
                          className="value-ttl__unit"
                          ariaLabel={t('value.ttlUnitLabel')}
                          value={ttlUnit}
                          options={TTL_UNITS.map((unit, index) => ({
                            value: index,
                            label: t(`value.ttlUnit.${unit.key}`),
                          }))}
                          onChange={(next) => setTtlUnit(Number(next))}
                        />
                      </div>
                      <div className="value-ttl__presets">
                        {TTL_PRESETS.map((preset) => (
                          <button
                            key={preset.key}
                            type="button"
                            className="value-ttl__preset"
                            onClick={() => {
                              setTtlDraft(preset.draft);
                              setTtlUnit(preset.unit);
                            }}
                          >
                            {t(`value.ttlPreset.${preset.key}`)}
                          </button>
                        ))}
                      </div>
                      <div className="value-ttl__actions">
                        <Button variant="ghost" onClick={() => setActiveOp(null)}>
                          {t('common.cancel')}
                        </Button>
                        <Button
                          variant="primary"
                          disabled={!ttl.valid}
                          onClick={() => void applyTtl()}
                        >
                          {t('value.save')}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {envelope ? (
                <div className="value-favorite-anchor">
                  <IconButton
                    className={`value-op-icon${pinned ? ' value-op-icon--pinned' : ''}`}
                    label={pinned ? t('value.unfavorite') : t('value.favorite')}
                    onClick={() => void toggleFavorite()}
                  >
                    <Star size={14} fill={pinned ? 'currentColor' : 'none'} />
                  </IconButton>
                </div>
              ) : null}
              {!readOnly && envelope ? (
                <div className="value-op-anchor">
                  <IconButton
                    className={`value-op-icon value-op-icon--danger${
                      activeOp === 'delete' ? ' value-op-icon--on' : ''
                    }`}
                    label={t('value.deleteKey')}
                    onClick={() => openOp('delete')}
                  >
                    <Trash2 size={14} />
                  </IconButton>
                  {activeOp === 'delete' ? (
                    <div className="value-op-popover value-op-popover--left value-op-popover--danger">
                      <span className="value-ops__confirm">{t('value.deleteConfirm')}</span>
                      <Checkbox
                        className="value-ops__cleanup"
                        checked={deleteWithSaved}
                        onChange={(event) => setDeleteWithSaved(event.target.checked)}
                      >
                        {t('value.deleteAlsoSaved')}
                      </Checkbox>
                      <div className="value-ops__actions">
                        <Button variant="ghost" onClick={() => setActiveOp(null)}>
                          {t('common.cancel')}
                        </Button>
                        <Button variant="danger" onClick={() => void applyDelete()}>
                          {t('common.delete')}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {envelope ? (
                <ValueMoreMenu
                  readOnly={readOnly}
                  onCopyKey={() => void copyToClipboard(key)}
                  onCopyCommand={copyWriteCommand}
                  onDuplicate={readOnly ? undefined : startCopy}
                  onExport={() => setExportOpen(true)}
                  onMigrate={readOnly ? undefined : () => setMigrateOpen(true)}
                  onRename={startRename}
                  onDetach={onDetach ? () => onDetach(db, key) : undefined}
                  onDelete={() => openOp('delete')}
                  onClose={showClose ? closePanel : undefined}
                />
              ) : null}
            </div>
          </div>
        </header>

        {entry?.error ? <p className="value-panel__error">{entry.error}</p> : null}

        <div
          className={`value-panel__body${
            envelope == null || FLUSH_KINDS.has(envelope.page.kind)
              ? ' value-panel__body--flush'
              : ''
          }`}
        >
          {entry?.loading && !envelope ? (
            <div className="value-panel__state">
              <Loader2 size={15} className="spin" aria-hidden="true" />
            </div>
          ) : envelope ? (
            hidden ? (
              <ValueRedactionGate pattern={redaction!.pattern} onReveal={() => reveal(entryId)} />
            ) : (
              <ValueBody
                profile={profile}
                envelope={envelope}
                onEditingChange={setDrafting}
              />
            )
          ) : null}
        </div>
        <KeyVersionDialog
          open={versionsOpen}
          onClose={() => setVersionsOpen(false)}
          connectionId={connectionId}
          db={db}
          keyName={key}
          readOnly={readOnly}
          onRestored={() => void load(connectionId, db, key)}
          current={envelope}
        />
        <KeyCopyDialog
          open={copyOpen}
          source={key}
          busy={entry?.saving ?? false}
          onCancel={() => setCopyOpen(false)}
          onConfirm={(target) => void applyCopy(target)}
        />
        <KeyExportDialog
          open={exportOpen}
          connectionId={connectionId}
          db={db}
          keyName={key}
          keyType={envelope?.keyType ?? null}
          connectionName={profile.name}
          onClose={() => setExportOpen(false)}
        />
        <KeyMigrateDialog
          open={migrateOpen}
          profile={profile}
          db={db}
          keyName={key}
          keyType={envelope?.keyType ?? null}
          onClose={() => setMigrateOpen(false)}
        />
        <VersionHint control={versionHint} />
        <UnsavedCloseDialog
          open={closeAsk}
          message={t('value.unsavedBody', { name: key })}
          onCancel={() => setCloseAsk(false)}
          onConfirm={() => {
            setCloseAsk(false);
            closeKey();
          }}
        />
      </section>
    </ValueScope.Provider>
  );
});

function ValueBody({
  profile,
  envelope,
  onEditingChange,
}: {
  profile: ConnectionProfile;
  envelope: ValueEnvelope;
  /** Report a draft living in one of the editors below, for the panel head. */
  onEditingChange: (editing: boolean) => void;
}) {
  const { t } = useTranslation();
  const { entryId, key } = useValueScope();
  const loadMore = useValueStore((state) => state.loadMore);
  // Collections page with a dedicated pager instead of the append "load more".
  const more =
    canLoadMore(envelope) &&
    envelope.page.kind !== 'list' &&
    envelope.page.kind !== 'set' &&
    envelope.page.kind !== 'zset' &&
    envelope.page.kind !== 'hash';

  // The two selections persist per key (localStorage). A key nobody has chosen
  // for opens on what its payload announces: first the decoder the raw bytes
  // point at, then the viewer the resulting text suits — as long as that entry
  // is still switched on and left to guess. A remembered choice is only held to
  // the offering switch; a guess is held to both.
  const [decoderId, setDecoderId] = useState<string>(() => {
    const remembered = readValueView(key).decoder;
    const choice = useFormatChoiceStore.getState();
    return remembered
      ? resolveDecoder(remembered, choice.decoders)
      : autoPickDecoder(
          sniffDecoder(rawSamples(envelope.page) ?? []),
          choice.decoders,
          choice.autoDecoders,
        );
  });
  const [viewer, setViewer] = useState<ViewerFormat>(() =>
    resolveViewer(readValueView(key).viewer ?? 'raw', useFormatChoiceStore.getState().viewers),
  );
  // What the settings page leaves switched on, and what it leaves to guess. The
  // selections are held to it here, so a switch turned off while this key is
  // open stops applying at once.
  const enabledDecoders = useFormatChoiceStore((state) => state.decoders);
  const enabledViewers = useFormatChoiceStore((state) => state.viewers);
  const autoDecoders = useFormatChoiceStore((state) => state.autoDecoders);
  const autoViewers = useFormatChoiceStore((state) => state.autoViewers);
  const activeDecoder = resolveDecoder(decoderId, enabledDecoders);
  const activeViewer = resolveViewer(viewer, enabledViewers);
  const [decoded, setDecoded] = useState<DecodedResult | null>(null);
  const [decoding, setDecoding] = useState(false);
  // Set while an editor below holds text nobody has saved. Switching either
  // selector would re-render the payload out from under that draft, so both
  // freeze until the draft is saved or reverted.
  const [editing, setEditing] = useState(false);
  // The head owns the close button and the strip sits above it, so a draft has
  // to be announced upward: closing must never take one silently.
  useEffect(() => {
    onEditingChange(editing);
  }, [editing, onEditingChange]);
  useEffect(() => () => onEditingChange(false), [onEditingChange]);
  // An explicit pick outranks the guess, and keeps outranking it on refresh.
  const pickedDecoder = useRef(Boolean(readValueView(key).decoder));
  const pickedViewer = useRef(Boolean(readValueView(key).viewer));

  // The single-pane inspector swaps keys without unmounting this body, so the
  // remembered selection has to be re-read when the key changes.
  const [decoderKey, setDecoderKey] = useState(key);
  if (decoderKey !== key) {
    setDecoderKey(key);
    const stored = readValueView(key);
    pickedDecoder.current = Boolean(stored.decoder);
    pickedViewer.current = Boolean(stored.viewer);
    setDecoderId(
      stored.decoder
        ? resolveDecoder(stored.decoder, enabledDecoders)
        : autoPickDecoder(
            sniffDecoder(rawSamples(envelope.page) ?? []),
            enabledDecoders,
            autoDecoders,
          ),
    );
    setViewer(stored.viewer ? resolveViewer(stored.viewer, enabledViewers) : 'raw');
  }

  // Auto-refresh and paging replace the payload under an untouched key; the
  // guess follows the new bytes until the user makes a choice of their own.
  useEffect(() => {
    if (pickedDecoder.current) return;
    setDecoderId(
      autoPickDecoder(
        sniffDecoder(rawSamples(envelope.page) ?? []),
        enabledDecoders,
        autoDecoders,
      ),
    );
  }, [envelope.page, enabledDecoders, autoDecoders]);

  // Before a decode runs the page's own text is the sample; afterwards the
  // decoded text is the better one.
  useEffect(() => {
    if (pickedViewer.current) return;
    setViewer(
      autoPickViewer(sniffViewer(pageTextSample(envelope.page)), enabledViewers, autoViewers),
    );
  }, [envelope.page, enabledViewers, autoViewers]);

  useEffect(() => {
    if (pickedViewer.current || !decoded) return;
    const sample = decoded.texts.find((text) => text.length > 0);
    if (sample !== undefined) {
      setViewer(autoPickViewer(sniffViewer(sample), enabledViewers, autoViewers));
    }
  }, [decoded, enabledViewers, autoViewers]);

  useEffect(() => {
    let cancelled = false;
    if (activeDecoder === 'none') {
      setDecoded(null);
      setDecoding(false);
      return () => {
        cancelled = true;
      };
    }
    setDecoding(true);
    decodePage(envelope.page, activeDecoder)
      .then((result) => {
        if (!cancelled) {
          setDecoded(result);
          setDecoding(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setDecoded(null);
          setDecoding(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [envelope.page, activeDecoder]);

  function changeDecoder(id: string) {
    pickedDecoder.current = true;
    setDecoderId(id);
    writeValueView(key, { decoder: id });
  }

  function changeViewer(next: ViewerFormat) {
    pickedViewer.current = true;
    setViewer(next);
    writeValueView(key, { viewer: next });
  }

  if (envelope.keyType === 'none') {
    return <p className="value-panel__state">{t('value.gone')}</p>;
  }

  return (
    <>
      <DecodedScope.Provider
        value={{ decoderId: activeDecoder, viewer: activeViewer, result: decoded, decoding, locked: editing, setEditing }}
      >
        {renderPage(profile, envelope)}
      </DecodedScope.Provider>
      {envelope.truncated && envelope.page.kind === 'string' ? (
        <p className="value-panel__note">{t('value.stringTruncated')}</p>
      ) : null}
      {more ? (
        <div className="value-panel__more">
          <Button variant="ghost" onClick={() => void loadMore(entryId)}>
            {t('value.loadMore')}
          </Button>
        </div>
      ) : null}
      <footer className="value-panel__foot">
        <ValueFacts meta={envelope.meta} />
        {/* The pair names what is actually applied, not the stored choice: a
            decoder preferences switched off reads as `none` here too. */}
        <ValueFormatControls
          decoderId={activeDecoder}
          viewerFormat={activeViewer}
          locked={editing}
          onDecoderChange={changeDecoder}
          onViewerChange={changeViewer}
        />
      </footer>
    </>
  );
}

/** The decoder/viewer selection of the panel enclosing an editor. */
interface DecodedScopeValue {
  decoderId: string;
  viewer: ViewerFormat;
  result: DecodedResult | null;
  decoding: boolean;
  /** True while an editor holds unsaved text; the format selectors obey it. */
  locked: boolean;
  /** Report an editor's dirty state up, so the selectors can follow it. */
  setEditing: (editing: boolean) => void;
}

const DecodedScope = createContext<DecodedScopeValue | null>(null);

function useDecodedScope(): DecodedScopeValue {
  const scope = useContext(DecodedScope);
  if (!scope) {
    throw new Error('useDecodedScope must be used inside a value panel');
  }
  return scope;
}

/**
 * What a key whose name matches a redaction rule is shown instead of its value:
 * the glob that hid it, and one deliberate click to read it. Nothing of the
 * payload leaks past this gate — the editors below it are never mounted while
 * it shows — so the glass over the pane carries no text to unblur. The eye is
 * the gate's only control, drawn crossed while the value is shut and opening on
 * hover, which is where the click that lifts the glass is written.
 */
function ValueRedactionGate({ pattern, onReveal }: { pattern: string; onReveal: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="value-redacted">
      <button
        type="button"
        className="value-redacted__eye"
        aria-label={t('value.redactedReveal')}
        data-tooltip={t('value.redactedClickHint')}
        onClick={onReveal}
      >
        <EyeOff size={30} className="value-redacted__eye-off" aria-hidden="true" />
        <Eye size={30} className="value-redacted__eye-on" aria-hidden="true" />
      </button>
      <p className="value-redacted__text">{t('value.redactedNotice', { pattern })}</p>
    </div>
  );
}

/** Length / encoding / size line. Each number carries its own name, so the
    status bar reads as two facts rather than as bare tokens of unknown origin. */
function ValueFacts({ meta }: { meta: KeyMeta }) {
  const { t } = useTranslation();
  const length = [meta.length !== null ? meta.length.toLocaleString() : null, meta.encoding]
    .filter((part): part is string => Boolean(part))
    .join(' ');
  return (
    <p className="value-panel__facts mono">
      {length ? <span>{t('value.factLength', { value: length })}</span> : null}
      {meta.memoryBytes !== null ? (
        <span>{t('value.factMemory', { value: formatBytes(meta.memoryBytes) })}</span>
      ) : null}
    </p>
  );
}

function renderPage(profile: ConnectionProfile, envelope: ValueEnvelope) {
  const page = envelope.page;
  switch (page.kind) {
    case 'string':
      return <StringEditor profile={profile} page={page} ttlMs={envelope.meta.ttlMs} />;
    case 'hash':
      return <HashEditor profile={profile} page={page} />;
    case 'list':
      return <CollectionEditor profile={profile} kind="list" page={page} />;
    case 'set':
      return <CollectionEditor profile={profile} kind="set" page={page} />;
    case 'zset':
      return <ZSetInspector profile={profile} page={page} />;
    case 'stream':
      return <StreamEditor profile={profile} page={page} envelope={envelope} />;
    case 'json':
      return <JsonEditor profile={profile} page={page} />;
    case 'bitmap':
      return <BitmapEditor profile={profile} page={page} />;
    case 'hll':
      return <HllEditor page={page} />;
    default:
      return null;
  }
}

/** Kinds that own their whole panel body and paint edge to edge. */
const FLUSH_KINDS = new Set<ValuePage['kind']>([
  'string',
  'hash',
  'list',
  'set',
  'zset',
  'stream',
  'json',
  // Sniffed pseudo-types: both paint their own body rather than a padded form.
  'bitmap',
  'hll',
]);

const BITMAP_BYTES = 64; // bits shown in the grid = BITMAP_BYTES * 8.

function StringEditor({
  profile,
  page,
  ttlMs,
}: {
  profile: ConnectionProfile;
  page: Extract<ValuePage, { kind: 'string' }>;
  /** The key's current expiry, re-applied because `SET` drops TTLs. */
  ttlMs: number;
}) {
  const { t } = useTranslation();
  const { entryId, key } = useValueScope();
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);
  const pushToast = useToastStore((state) => state.push);
  const customDecoders = useDecoderStore((state) => state.decoders);
  const decodedScope = useDecodedScope();
  const { setEditing } = decodedScope;
  const viewer = decodedScope.viewer;
  // Encoding is a round trip of its own, so the save button has to stay shut
  // for its duration the same way it does during the write.
  const [encoding, setEncoding] = useState(false);
  // A decoder other than none means the text on screen may be derived: what is
  // written back has to be re-encoded first, which `save` does below — but only
  // when this payload really decoded. A decoder that finds nothing to unpack here
  // leaves the stored text alone, and a plain-text value stays plain-text editable.
  const decodeActive = decodedScope.decoderId !== 'none';
  // A decode still in flight is the one moment the editor has nothing to hold:
  // its result is about to replace whatever is on screen a frame later.
  const decoding = decodeActive && decodedScope.decoding;
  const decodedHere =
    decodeActive &&
    !decodedScope.decoding &&
    decodedScope.result !== null &&
    decodedScope.result.errors[0] === null;

  // Everything on the surface goes through the viewer — the decoded text when a
  // decoder unpacked this payload, the stored text otherwise. Pretty JSON, hex
  // dumps and bit views all fall out of the same call.
  const source = useMemo(
    () =>
      formatForViewer(
        decodedHere ? (decodedScope.result?.texts[0] ?? '') : page.data,
        viewer,
      ),
    [decodedHere, decodedScope.result, page.data, viewer],
  );
  // A decoded payload is always text, even when the stored bytes are binary, so
  // it can be read as JSON regardless of the page's own encoding.
  const jsonView =
    (viewer === 'json' || viewer === 'unicodeJson') && (decodedHere || page.encoding !== 'hex');
  // A hex dump or a bit view is a rendering, not the value: it stays read-only.
  const derivedView = viewer === 'hex' || viewer === 'binary' || viewer === 'bitset';
  // Bytes with no text form spell themselves as hex, which is a rendering rather
  // than a value — editing it would store the characters spelling the bytes. Only
  // a payload that actually decoded escapes that: its text is handed to the editor.
  const binaryPayload = page.encoding === 'hex' && !decodedHere;
  // Saving a decoded draft means running the decoder backwards. A decoder with
  // no encoder — a serialiser, or a custom one without an encode program —
  // cannot round-trip, so its text stays read-only rather than editable-but-
  // unsavable.
  const encoderReady =
    !decodedHere || isEncodableDecoder(decodedScope.decoderId, customDecoders);
  const canSave = !derivedView && !binaryPayload && encoderReady;
  // JSON gets its own language (validation included); XML and YAML only get a
  // tokeniser, which is all their viewer promises.
  const language = jsonView
    ? 'json'
    : viewer === 'xml'
      ? 'xml'
      : viewer === 'yaml'
        ? 'yaml'
        : 'plaintext';

  const [draft, setDraft] = useState(source);
  // The draft only samples the source on mount, so an auto-refresh that lands a
  // new payload — or a viewer switch that re-reads the same one — would leave
  // the editor showing the old text (and its stale dirty flag would offer to
  // write that draft back over the fresh value).
  useEffect(() => setDraft(source), [source]);
  const dirty = draft !== source;
  // The diff takes the editor's place for as long as the reader asks for it,
  // and the moment the draft is gone there is nothing left to compare.
  const [comparing, setComparing] = useState(false);
  const diffing = comparing && dirty;
  useEffect(() => {
    if (!dirty) {
      setComparing(false);
    }
  }, [dirty]);
  // The selectors live above this editor, so an unsaved draft has to freeze
  // them: either one would re-render the payload and drop the edit.
  useEffect(() => {
    setEditing(dirty);
  }, [dirty, setEditing]);
  useEffect(() => () => setEditing(false), [setEditing]);
  const parsed = useMemo(() => parseJson(draft), [draft]);
  const busy = saving || encoding;
  const diffHint = useDiffHint();

  // One row carries the facts and every action the open view offers, so the
  // payload below keeps the whole panel height.
  const tools = (
    <div className="value-string__tools">
      <DiffHint control={diffHint} />
      {dirty && canSave ? (
        <CompareButton
          control={diffHint}
          label={diffing ? t('value.diffBack') : t('value.diff')}
          pressed={diffing}
          disabled={busy}
          size={13}
          onClick={() => setComparing((open) => !open)}
        />
      ) : null}
      <IconButton label={t('value.copyValue')} onClick={() => void copyToClipboard(draft)}>
        <Copy size={13} />
      </IconButton>
      {dirty && canSave ? (
        <>
          <IconButton label={t('value.revert')} disabled={busy} onClick={() => setDraft(source)}>
            <RotateCcw size={13} />
          </IconButton>
          <Button
            variant="primary"
            small
            disabled={busy || (jsonView && !parsed.ok)}
            icon={busy ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
            onClick={() => void save()}
          >
            {t('value.save')}
          </Button>
        </>
      ) : null}
    </div>
  );

  const bar = (
    <div className="value-string__bar">
      {diffing ? (
        <span className="value-string__diff-legend mono">{t('value.diffLegend')}</span>
      ) : null}
      {tools}
    </div>
  );

  async function save() {
    if (!canSave) {
      return;
    }
    const store = useValueStore.getState();
    if (!decodedHere) {
      // Either no decoder is on, or this payload is not in the form the chosen
      // decoder reads — a plain-text value the editor shows as stored. It goes
      // back as text; nothing was unpacked, so nothing has to be repacked.
      void store.write(entryId, { kind: 'setString', key, data: draft, ttlMs });
      return;
    }
    // The surface shows the readable form; the key has to keep the form it was
    // stored in, so the edit goes back through the decoder before it is written.
    setEncoding(true);
    try {
      const dataB64 = await encodeText(decodedScope.decoderId, draft);
      await store.write(entryId, { kind: 'setBinary', key, dataB64, ttlMs });
    } catch (error) {
      pushToast('error', toIpcError(error).message);
    } finally {
      setEncoding(false);
    }
  }

  // ⌘S / Ctrl+S commits the draft wherever the button would: same gate, so an
  // unsaveable view or an invalid JSON draft is not written from the keyboard.
  const saveRef = useSaveShortcut<HTMLDivElement>(
    dirty && canSave && !busy && !(jsonView && !parsed.ok),
    () => void save(),
  );

  // The editor only has bare hex to hold when a binary payload never decoded, or
  // nothing yet while a decode is in flight — either way it shows a state line
  // rather than a value. A text payload whose decoder found nothing to unpack is
  // not this: it falls through and edits its stored text, like any plain value.
  if (decoding || (decodeActive && binaryPayload)) {
    return (
      <div className="value-string">
        {bar}
        <p className="value-panel__state">
          {decoding
            ? t('value.decoding')
            : (decodedScope.result?.errors[0] ?? t('value.decodeFailed'))}
        </p>
      </div>
    );
  }

  // One editor for every view: the viewer decides the text it receives and
  // whether that text is JSON. What can be saved is what could be written back
  // in the key's own form.
  return (
    <div className="value-string" ref={saveRef}>
      {bar}
      {diffing ? (
        <DraftDiff original={source} modified={draft} />
      ) : (
        <Suspense fallback={<EditorLoading />}>
          <ValueCodeEditor
            value={draft}
            onChange={setDraft}
            readOnly={profile.readOnly || derivedView || binaryPayload || !encoderReady}
            language={language}
            ariaLabel={t('value.title')}
          />
        </Suspense>
      )}
      {jsonView && !parsed.ok ? (
        <p className="value-panel__note">{t('value.jsonInvalid', { message: parsed.error })}</p>
      ) : null}
    </div>
  );
}

/**
 * A RedisJSON document: read with `JSON.GET`, edited in the tree, written back
 * with `JSON.SET`. Editing an existing document never re-applies a TTL, so the
 * key's expiry survives a value change the way a string edit's does.
 */
function JsonEditor({
  profile,
  page,
}: {
  profile: ConnectionProfile;
  page: Extract<ValuePage, { kind: 'json' }>;
}) {
  const { t } = useTranslation();
  const { entryId, key } = useValueScope();
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);
  const { setEditing } = useDecodedScope();

  const view = useMemo(() => {
    const parsed = parseJson(page.raw);
    return parsed.ok ? JSON.stringify(parsed.value, null, 2) : page.raw;
  }, [page]);

  const [draft, setDraft] = useState(view);
  useEffect(() => setDraft(view), [view]);
  const dirty = draft !== view;
  // Same toggle as a string payload: the document is read against the one the
  // server holds, until either side moves on.
  const [comparing, setComparing] = useState(false);
  const diffing = comparing && dirty;
  useEffect(() => {
    if (!dirty) {
      setComparing(false);
    }
  }, [dirty]);
  // Same rule as a string payload: an unsaved document freezes the two
  // selectors, which would otherwise re-render the panel around the draft.
  useEffect(() => {
    setEditing(dirty);
  }, [dirty, setEditing]);
  useEffect(() => () => setEditing(false), [setEditing]);
  const parsed = useMemo(() => parseJson(draft), [draft]);
  const diffHint = useDiffHint();

  function save() {
    void useValueStore.getState().write(entryId, {
      kind: 'jsonSet',
      key,
      data: parsed.ok ? JSON.stringify(parsed.value) : draft,
      ttlMs: null,
    });
  }

  // ⌘S / Ctrl+S commits the document under the same gate as the button.
  const saveRef = useSaveShortcut<HTMLDivElement>(dirty && !saving && parsed.ok, save);

  return (
    <div className="value-string" ref={saveRef}>
      <div className="value-string__bar">
        {diffing ? (
          <span className="value-string__diff-legend mono">{t('value.diffLegend')}</span>
        ) : null}
        <div className="value-string__tools">
          <DiffHint control={diffHint} />
          {dirty ? (
            <CompareButton
              control={diffHint}
              label={diffing ? t('value.diffBack') : t('value.diff')}
              pressed={diffing}
              disabled={saving}
              size={13}
              onClick={() => setComparing((open) => !open)}
            />
          ) : null}
          <IconButton label={t('value.copyValue')} onClick={() => void copyToClipboard(draft)}>
            <Copy size={13} />
          </IconButton>
          {dirty ? (
            <>
              <IconButton
                label={t('value.revert')}
                disabled={saving}
                onClick={() => setDraft(view)}
              >
                <RotateCcw size={13} />
              </IconButton>
              <Button
                variant="primary"
                small
                disabled={saving || !parsed.ok}
                icon={saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                onClick={save}
              >
                {t('value.save')}
              </Button>
            </>
          ) : null}
        </div>
      </div>
      {diffing ? (
        <DraftDiff original={view} modified={draft} />
      ) : (
        <Suspense fallback={<EditorLoading />}>
          <ValueCodeEditor
            value={draft}
            onChange={setDraft}
            readOnly={profile.readOnly}
            language="json"
            ariaLabel={t('value.title')}
          />
        </Suspense>
      )}
      {!parsed.ok ? <p className="value-panel__note">{t('keyspace.newKeyJsonInvalid')}</p> : null}
    </div>
  );
}

/** Read-only byte/bit summary plus a click-to-toggle grid for the loaded
 * window; writes go through SETBIT at the absolute bit offset. */
function BitmapView({
  profile,
  bytes,
  totalBytes,
  baseByte,
}: {
  profile: ConnectionProfile;
  bytes: Uint8Array;
  totalBytes: number;
  /** Byte offset the window was read from, so SETBIT lands on the real bit. */
  baseByte: number;
}) {
  const { t } = useTranslation();
  const { entryId, key } = useValueScope();
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);
  const shown = bytes.subarray(0, BITMAP_BYTES);
  const baseBit = baseByte * 8;
  const set = countBits(bytes);

  return (
    <div className="value-bitmap">
      <p className="value-bitmap__facts mono">
        <span>{t('value.bitmapSize', { bytes: totalBytes.toLocaleString() })}</span>
        <span>{t('value.bitmapBits', { bits: (totalBytes * 8).toLocaleString() })}</span>
        <span>{t('value.bitmapSet', { total: set.toLocaleString() })}</span>
      </p>
      <div className="value-bitmap__grid">
        {Array.from(shown).map((byte, byteIndex) => (
          <div key={byteIndex} className="value-bitmap__byte">
            {Array.from({ length: 8 }, (_, bit) => {
              const mask = 1 << (7 - bit);
              const on = (byte & mask) !== 0;
              const absolute = baseBit + byteIndex * 8 + bit;
              return (
                <button
                  key={bit}
                  type="button"
                  className={`value-bit${on ? ' value-bit--on' : ''}`}
                  disabled={profile.readOnly || saving}
                  aria-label={t('value.bitAt', { index: absolute })}
                  data-tooltip={t('value.bitAt', { index: absolute })}
                  onClick={() =>
                    void useValueStore.getState().write(
                      entryId,
                      {
                        kind: 'setBit',
                        key,
                        offset: absolute,
                        bit: !on,
                      },
                      // Flipping one bit has no save button and the cell changes
                      // under the cursor, so the screen already carries the reply;
                      // a receipt per click would stack one toast per bit.
                      { receipt: false },
                    )
                  }
                >
                  {on ? '1' : '0'}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {bytes.length > BITMAP_BYTES ? (
        <p className="value-panel__note">{t('value.bitmapPartial', { n: BITMAP_BYTES })}</p>
      ) : null}
    </div>
  );
}

/**
 * A string that Redis reports as a bitmap: bits packed eight to a byte. The
 * panel opens straight into the grid, since there is no text to read.
 */
function BitmapEditor({
  profile,
  page,
}: {
  profile: ConnectionProfile;
  page: Extract<ValuePage, { kind: 'bitmap' }>;
}) {
  const bytes = decodeBase64(page.dataB64);
  return (
    <div className="value-string">
      <BitmapView profile={profile} bytes={bytes} totalBytes={page.totalBytes} baseByte={0} />
    </div>
  );
}

/**
 * A HyperLogLog answers one question — roughly how many distinct members it has
 * seen. It stores a sketch, not the members, so there is nothing to list.
 */
function HllEditor({ page }: { page: Extract<ValuePage, { kind: 'hll' }> }) {
  const { t } = useTranslation();
  return (
    <div className="value-hll">
      <p className="value-bitmap__facts mono">
        <span>{t('value.hllCardinality', { total: page.count.toLocaleString() })}</span>
      </p>
    </div>
  );
}

/**
 * Modal for adding elements to a collection key. The body is the create-key
 * dialog's row grid — same fields per type (hash: field/value, zset:
 * member/score, set: member, list: element), same validation, same per-row
 * commands — so inserting reads exactly like creating that type does. Lists
 * additionally pick head or tail; repeated members pick overwrite or ignore
 * (the NX writes), which a set always handles by ignoring. Every filled row is
 * written in sequence, and unless the reload checkbox is off the window
 * refreshes once at the end. Closes on a successful write.
 */
function InsertValueDialog({
  kind,
  onClose,
}: {
  kind: InsertKind;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { entryId, key } = useValueScope();
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);
  const [rows, setRows] = useState<DraftRow[]>(() => [emptyRow(kind)]);
  const [front, setFront] = useState(false);
  const [ignoreExisting, setIgnoreExisting] = useState(false);
  const [reload, setReload] = useState(true);
  const shape = draftShapeOf(kind);
  // A list appends positions rather than addressing members, so it has no
  // "already exists" to decide about; a set swallows duplicates either way.
  const showsHandling = kind === 'hash' || kind === 'zset';

  // The create dialog's validator judges a whole draft; the key name is known
  // here, so the row grid rides on the exact same checks.
  const draft: KeyDraft = { type: kind, name: key, db: 0, ttl: '-1', text: '', rows };
  const problem = validateDraft(draft);
  const touched = usedRows(rows).length > 0;

  function updateRow(index: number, field: RowField, value: string) {
    setRows((current) =>
      current.map((row, position) => (position === index ? { ...row, [field]: value } : row)),
    );
  }

  function addRow(index: number) {
    setRows((current) => {
      const next = [...current];
      next.splice(index + 1, 0, emptyRow(kind));
      return next;
    });
  }

  function removeRow(index: number) {
    setRows((current) =>
      current.length === 1 ? [emptyRow(kind)] : current.filter((_, position) => position !== index),
    );
  }

  async function submit() {
    if (saving || problem) {
      return;
    }
    const { ops } = draftOps(draft);
    const nx = ignoreExisting;
    const writes = ops.map((op) => {
      if (op.kind === 'listPush') {
        return kind === 'list' ? { ...op, front } : op;
      }
      if (op.kind === 'hashSet' || op.kind === 'zsetAdd' || op.kind === 'setAdd') {
        return { ...op, nx };
      }
      return op;
    });
    const ok = await useValueStore.getState().writeMany(entryId, writes, { reload });
    if (ok) {
      onClose();
    }
  }

  return (
    <Modal open onClose={onClose} labelledBy="insert-value-title" className="insert-value">
      <div className="modal__panel">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <Plus size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="insert-value-title">
                {t('value.insertValue')}
              </h2>
              <p className="modal__subtitle mono" title={key}>
                {key}
              </p>
            </div>
          </div>
        </header>

        <div className="modal__body insert-value__body">
          {kind === 'list' ? (
            <Field label={t('value.insertPosition')}>
              <div className="insert-value__position" role="group">
                <Button
                  variant={front ? 'primary' : 'secondary'}
                  small
                  icon={<ArrowUp size={13} />}
                  onClick={() => setFront(true)}
                >
                  {t('value.pushHead')}
                </Button>
                <Button
                  variant={front ? 'secondary' : 'primary'}
                  small
                  icon={<ArrowDown size={13} />}
                  onClick={() => setFront(false)}
                >
                  {t('value.pushTail')}
                </Button>
              </div>
            </Field>
          ) : null}

          {showsHandling ? (
            <Field label={t('value.existingMember')}>
              <div className="insert-value__position" role="group">
                <Button
                  variant={ignoreExisting ? 'secondary' : 'primary'}
                  small
                  onClick={() => setIgnoreExisting(false)}
                >
                  {t('value.overwrite')}
                </Button>
                <Button
                  variant={ignoreExisting ? 'primary' : 'secondary'}
                  small
                  onClick={() => setIgnoreExisting(true)}
                >
                  {t('value.ignore')}
                </Button>
              </div>
            </Field>
          ) : null}

          <div className="new-key__rows">
            {rows.map((row, index) => (
              <div
                key={index}
                className="new-key__row"
                style={{
                  gridTemplateColumns: `repeat(${shape.fields.length}, minmax(0, 1fr)) auto auto`,
                }}
              >
                {shape.fields.map((field) => (
                  <Input
                    key={field}
                    className="input new-key__cell mono"
                    type={field === 'score' ? 'number' : 'text'}
                    step={field === 'score' ? 'any' : undefined}
                    value={row[field] ?? ''}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={t(field === 'value' ? draftValueLabelKey(kind) : draftFieldLabelKey(field))}
                    data-autofocus={index === 0 && field === shape.fields[0] ? '' : undefined}
                    onChange={(event) => updateRow(index, field, event.target.value)}
                  />
                ))}
                <IconButton
                  label={t('keyspace.newKeyAddRow')}
                  data-tooltip={t('keyspace.newKeyAddRow')}
                  onClick={() => addRow(index)}
                >
                  <Plus size={14} aria-hidden="true" />
                </IconButton>
                <IconButton
                  label={t('keyspace.newKeyDeleteRow')}
                  data-tooltip={t('keyspace.newKeyDeleteRow')}
                  onClick={() => removeRow(index)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </IconButton>
              </div>
            ))}
          </div>

          {problem && touched ? (
            <p className="modal__error" role="alert">
              {t(problem)}
            </p>
          ) : null}

          <Checkbox
            className="insert-value__check"
            checked={reload}
            onChange={(event) => setReload(event.target.checked)}
          >
            {t('value.reloadAfterWrite')}
          </Checkbox>
        </div>

        <footer className="modal__foot">
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button
            variant="primary"
            icon={saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            disabled={saving || problem !== null}
            onClick={() => void submit()}
          >
            {t('value.add')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}

/**
 * The value column of the collection grids. A decoded payload can run to many
 * lines — a hex dump, pretty-printed JSON — so the cell is a fixed-height
 * window that scrolls inside itself: the row keeps the grid's rhythm and the
 * whole text stays reachable without opening the detail pane. The tooltip is
 * only kept for short values; a long dump is read in the box, not in a bubble.
 */
function ValueCell({ text }: { text: string }) {
  return (
    <span className="value-cell" title={text.length > 120 ? undefined : text}>
      {text}
    </span>
  );
}

/**
 * One row of the hash table. `field` is the stable selection key and the
 * identity Redis addresses; `value` is the payload; `ordinal` is the 1-based
 * position shown in the row column (fields are sorted server-side).
 */
interface HashRow {
  field: string;
  value: string;
  /** The payload's stored bytes, base64-encoded — what its text was rendered from. */
  valueB64?: string | null;
  ordinal: number;
  /** The cell's text: this value with the decoder and the viewer applied. */
  display: string;
}

/** Row identity for the hash grid. A module constant, so the table's column memo
 * and its row bodies keep comparing equal across renders. */
const hashRowId = (row: HashRow) => row.field;

/** Whether a folded write left every visible fact of this row alone. If it did,
 * the row's view model is reused by reference — which is the only way the
 * grid's row memo survives, repainting just the row that was written. */
const sameHashRow = (a: HashRow, b: HashRow) =>
  a.field === b.field &&
  a.value === b.value &&
  a.valueB64 === b.valueB64 &&
  a.ordinal === b.ordinal &&
  a.display === b.display;

/**
 * Hash inspector aligned with the list/set/zset editors: a framed, resizable
 * Field/Value table with a click-to-open editable detail pane and a collapsible
 * tools rail (in-page filter, insert/delete, page navigation). Fields are
 * materialised and sorted by the backend, so windows page-jump like sets.
 */
function HashEditor({
  profile,
  page,
}: {
  profile: ConnectionProfile;
  page: Extract<ValuePage, { kind: 'hash' }>;
}) {
  const { t } = useTranslation();
  const [selectedField, setSelectedField] = useState<string | null>(null);
  const [insertOpen, setInsertOpen] = useState(false);
  const { entryId, db, key } = useValueScope();
  const loadPage = useValueStore((state) => state.loadPage);
  const loadFiltered = useValueStore((state) => state.loadFiltered);
  const appliedFilter = useValueStore((state) => state.entries[entryId]?.filter ?? null);
  const envelope = useValueStore((state) => state.entries[entryId]?.envelope ?? null);
  const filtering = isValueFilterActive(appliedFilter);
  const paging = useValueStore((state) => state.entries[entryId]?.paging ?? false);
  const pushToast = useToastStore((state) => state.push);
  const decodedScope = useDecodedScope();

  // A write's fold hands the grid a new page object even though it replaced one
  // row, so each row is kept by reference while its visible facts are unchanged
  // — only the written row arrives as a new object, and only its line repaints.
  const rowCache = useRef<Map<string, HashRow>>(new Map());
  const rows = useMemo<HashRow[]>(() => {
    const previous = rowCache.current;
    const kept = new Map<string, HashRow>();
    const decode = decodedScope.result;
    const built = page.items.map((entry, i) => {
      const row: HashRow = {
        field: entry.field,
        value: entry.value,
        valueB64: entry.valueB64,
        ordinal: page.start + i + 1,
        display: cellDisplay(decode, i, entry.value, decodedScope.viewer),
      };
      const old = previous.get(row.field);
      const settled = old !== undefined && sameHashRow(old, row) ? old : row;
      kept.set(row.field, settled);
      return settled;
    });
    rowCache.current = kept;
    return built;
  }, [page, decodedScope.result, decodedScope.viewer]);

  // Filtering materialises the whole key in Rust; rows here are already the
  // current matching window, so the grid renders them as they arrived.
  const visibleRows = rows;

  const selectedRow =
    selectedField != null ? rows.find((row) => row.field === selectedField) ?? null : null;

  const pageSize = Math.max(1, page.end - page.start + 1);
  const totalPages = Math.max(1, Math.ceil(page.total / pageSize));
  const currentPage = Math.floor(page.start / pageSize) + 1;

  // The pane's ×, another row's pencil and a page step all close the row being
  // edited, so all three go through the same question when a draft is open.
  const guard = useRowCloseGuard();
  // A question about a row the grid no longer has has nothing left to answer:
  // dropping it here keeps it from opening over whatever is picked next.
  useEffect(() => {
    if (selectedRow == null) {
      guard.keep();
    }
  }, [selectedRow, guard.keep]);

  // Stable across renders: the grid memoises its rows on these callbacks.
  const selectField = useCallback(
    (id: string) => guard.request(() => setSelectedField((current) => (current === id ? null : id))),
    [guard.request],
  );

  // A page step or a new filter drops the selection so the detail never lingers.
  useEffect(() => {
    setSelectedField(null);
  }, [page.start, appliedFilter]);

  // A row handed back by its own window is opened here, once the page it sat
  // on is the page on screen.
  const fieldIds = useMemo(() => rows.map((row) => row.field), [rows]);
  const applyField = useCallback((field: string) => setSelectedField(field), []);
  useReturnedRow({ kind: 'hash', start: page.start, ids: fieldIds, apply: applyField });

  const columns = useMemo<TableColumn<HashRow>[]>(
    () => [
      {
        id: 'row',
        header: t('value.colRow'),
        size: 44,
        minSize: 36,
        sortValue: (row) => row.ordinal,
        render: (row) => row.ordinal,
      },
      {
        id: 'field',
        header: t('value.colField'),
        size: 180,
        minSize: 80,
        sortValue: (row) => row.field,
        render: (row) => <span title={row.field}>{row.field}</span>,
      },
      {
        id: 'value',
        header: t('value.colValue'),
        sortValue: (row) => row.display,
        render: (row) => <ValueCell text={row.display} />,
      },
    ],
    [t],
  );

  function goPage(next: number) {
    guard.request(() => void loadPage(entryId, (next - 1) * pageSize));
  }

  // One door onto removal: the row's own trash. A dropped element cannot be
  // undone by reloading the way a bad edit can, so it asks first and names what
  // it removed afterwards.
  const removeField = useCallback(
    (field: string) => {
      void useValueStore
        .getState()
        .write(entryId, { kind: 'hashDelete', key, field }, { receipt: false })
        .then((ok) => {
          if (!ok) {
            return;
          }
          setSelectedField((current) => (current === field ? null : current));
          pushToast('success', t('value.rowDeleted', { subject: field }));
        });
    },
    [entryId, key, pushToast, t],
  );

  /**
   * Moves the row into a window of its own, and lets the pane go after: a
   * window that failed to open leaves the grid exactly as it was.
   */
  function detachRow() {
    if (selectedRow == null) {
      return;
    }
    void api
      .openRowWindow(profile.id, db, key, 'hash', selectedRow.field, page.start)
      .then(() => guard.request(() => setSelectedField(null)))
      .catch((error) => pushToast('error', toIpcError(error).message));
  }

  const rowActions = useMemo(
    () => ({
      size: 88,
      render: (row: HashRow) => {
        const actions: RowMenuAction[] = [
          {
            key: 'refresh',
            icon: rowMenuIcons.refresh,
            label: t('value.refreshSelected'),
            run: () => void loadPage(entryId, page.start),
          },
          {
            key: 'edit',
            icon: rowMenuIcons.edit,
            label: t('value.edit'),
            divider: true,
            run: () => {
              if (row.field !== selectedField) {
                guard.request(() => setSelectedField(row.field));
              }
            },
          },
          {
            key: 'copy',
            icon: rowMenuIcons.copy,
            label: t('value.copyValue'),
            run: () => void copyToClipboard(row.value),
          },
          {
            key: 'command',
            icon: rowMenuIcons.command,
            label: t('value.copyCommand'),
            run: () =>
              void copyToClipboard(
                redisRowCommand({
                  kind: 'hash',
                  key,
                  field: row.field,
                  value: row.value,
                  valueB64: row.valueB64,
                }),
              ),
          },
        ];
        if (!profile.readOnly) {
          actions.push({
            key: 'delete',
            icon: rowMenuIcons.delete,
            label: t('value.deleteRow'),
            divider: true,
            danger: true,
            subject: row.field,
            run: () => removeField(row.field),
          });
        }
        return (
          <RowMoreMenu
            label={t('value.more')}
            actions={actions}
            leads={actions.filter((action) => action.key === 'refresh' || action.key === 'edit')}
          />
        );
      },
    }),
    [loadPage, entryId, page.start, t, selectedField, guard.request, key, profile.readOnly, removeField],
  );

  // A plain value edit is one HSET. Redis has no field-rename command, so a
  // changed field becomes a delete and a re-add, sent as one batch. The pane
  // closes on the write landing — a saved row is done with — and stays open on
  // a refusal so the draft is there to fix and retry.
  async function saveHashRow(next: { field: string; value: string; valueB64?: string }) {
    if (selectedRow == null) {
      return;
    }
    const ops = rowWriteOps(
      {
        kind: 'hash',
        ordinal: selectedRow.ordinal,
        value: selectedRow.value,
        valueB64: selectedRow.valueB64,
        field: selectedRow.field,
      },
      key,
      next,
    );
    if (ops == null) {
      return;
    }
    const store = useValueStore.getState();
    const ok =
      ops.length === 1
        ? await store.write(entryId, ops[0])
        : await store.writeMany(entryId, ops);
    if (ok) {
      setSelectedField(null);
    }
  }

  return (
    <div className="collection collection--framed">
      <CollectionBar
        filter={
          <ValueFilterBar
            kind="hash"
            filter={appliedFilter}
            total={envelope?.meta.length ?? page.total}
            historyScope={`${entryId}|hash`}
            onApply={(next) => void loadFiltered(entryId, next)}
          />
        }
        matched={filtering ? envelope?.matched ?? page.total : null}
        total={page.total}
        allTotal={envelope?.meta.length ?? page.total}
        readOnly={profile.readOnly}
        onInsert={() => setInsertOpen(true)}
        paging={paging}
        page={currentPage}
        pageCount={totalPages}
        onPage={goPage}
      />
      {/* The grid and the pane editing one of its rows share the width, so a
          payload stays readable against its neighbours while it is changed. */}
      <div className="collection__main">
        <CollectionTable
          rows={visibleRows}
          columns={columns}
          getRowId={hashRowId}
          selectedId={selectedField}
          onSelect={selectField}
          actions={rowActions}
          busy={paging}
        />
        {selectedRow != null ? (
          <RowDetail
            profile={profile}
            row={{
              kind: 'hash',
              ordinal: selectedRow.ordinal,
              value: selectedRow.value,
              valueB64: selectedRow.valueB64,
              field: selectedRow.field,
            }}
            onClose={() => guard.request(() => setSelectedField(null))}
            onDirtyChange={guard.report}
            onDetach={detachRow}
            onSave={(next) =>
              void saveHashRow({
                field: next.field ?? selectedRow.field,
                value: next.value,
                valueB64: next.valueB64,
              })
            }
          />
        ) : null}
      </div>
      {insertOpen ? (
        <InsertValueDialog kind="hash" onClose={() => setInsertOpen(false)} />
      ) : null}
      <UnsavedCloseDialog
        open={guard.asking && selectedRow != null}
        message={t('value.unsavedRow', { row: selectedRow?.ordinal ?? 0 })}
        onCancel={guard.keep}
        onConfirm={guard.discard}
      />
    </div>
  );
}

/**
 * The question a row pane asks before a gesture closes it over an unsaved edit.
 *
 * The pane reports its own dirtiness here, and every close — the corner ×,
 * another row's pencil, a page step — goes through `request`, so the draft is
 * spent on an answer rather than on a click. The flag is a ref because it is
 * only read at the moment of a click: typing must not repaint the grid beside
 * the pane.
 */
function useRowCloseGuard() {
  const dirty = useRef(false);
  const pending = useRef<(() => void) | null>(null);
  const [asking, setAsking] = useState(false);

  const report = useCallback((next: boolean) => {
    dirty.current = next;
  }, []);

  const request = useCallback((close: () => void) => {
    if (!dirty.current) {
      close();
      return;
    }
    pending.current = close;
    setAsking(true);
  }, []);

  const keep = useCallback(() => {
    pending.current = null;
    setAsking(false);
  }, []);

  // Answering "discard" runs the close that was waiting, unchanged: the pane
  // and the grid still decide what closing means.
  const discard = useCallback(() => {
    const close = pending.current;
    pending.current = null;
    setAsking(false);
    close?.();
  }, []);

  return { asking, report, request, keep, discard };
}

/**
 * The row editor, on the side of the grid rather than under it: a list entry, a
 * set member, a scored member and a hash field differ only in what addresses
 * them, so one pane serves all four. Whatever the row is addressed by gets a
 * short field above the payload; the kinds with nothing to address by show no
 * field at all. The payload takes every pixel of height left to it, since that
 * is what a reader came to look at.
 *
 * A row is a value like any other, so it is read the same way: its bytes go
 * through a decoder to text and that text goes through a viewer to the screen,
 * the two dropdowns under the payload being the panel's pair held to this row
 * alone — the grid's columns keep following the panel. What is saved runs the
 * decoder backwards, so a member stored gzipped comes back gzipped rather than
 * as the JSON it was read as.
 *
 * Writing is delegated: the grid that owns the row knows which command rewrites
 * it and which rename has to go as a delete and a re-add. The pane is not
 * remounted per row — it keeps its editor instance across rows and resets its
 * drafts in place instead.
 */
function RowDetail({
  profile,
  row,
  metaFields,
  onClose,
  onDirtyChange,
  onSave,
  onDetach,
}: {
  profile: ConnectionProfile;
  row: RowSubject;
  /** Labelled facts about the row, shown above its payload. */
  metaFields?: Array<{ label?: ReactNode; value: ReactNode; mono?: boolean }>;
  onClose: () => void;
  /** Whether a draft is open, so a close of the pane can ask before spending it. */
  onDirtyChange: (dirty: boolean) => void;
  onSave: (next: RowEdit) => void;
  /** Opens this row in a window of its own; absent where it already is one. */
  onDetach?: () => void;
}) {
  const { t } = useTranslation();
  const { entryId, key } = useValueScope();
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);
  const customDecoders = useDecoderStore((state) => state.decoders);
  const pushToast = useToastStore((state) => state.push);
  const scope = useDecodedScope();
  const [full, setFull] = useDetailFullscreen();
  // The pane stays mounted across rows: unmounting it tore down the editor (and
  // rebuilt its whole document) on every click. A row change now resets the
  // drafts in place instead, so the editor survives and only swaps its content.
  const rowToken = `${row.kind}:${row.ordinal}:${row.field ?? ''}`;
  const [seenToken, setSeenToken] = useState(rowToken);
  // A format chosen here sticks across rows, the way the picked view mode did:
  // re-deciding it per row had the pane rebuilding itself wherever the grid
  // crossed between JSON and plain-text payloads. It is a preference of this
  // pane only, and goes when the pane closes.
  const preferred = useRef<{ decoderId: string; viewer: ViewerFormat } | null>(null);
  const [decoderChoice, setDecoderId] = useState(
    () => preferred.current?.decoderId ?? scope.decoderId,
  );
  const [viewerChoice, setViewer] = useState<ViewerFormat>(
    () => preferred.current?.viewer ?? scope.viewer,
  );
  // Preferences can switch off the decoder this row remembered. What the pane
  // reads the row with is held to them; the choice itself is kept, so turning
  // the switch back on restores it without another pick.
  const enabledDecoders = useFormatChoiceStore((state) => state.decoders);
  const enabledViewers = useFormatChoiceStore((state) => state.viewers);
  const decoderId = resolveDecoder(decoderChoice, enabledDecoders);
  const viewer = resolveViewer(viewerChoice, enabledViewers);
  // Encoding is a round trip of its own, so the save button has to stay shut for
  // its duration the same way it does during the write.
  const [encoding, setEncoding] = useState(false);

  // While nothing has been chosen here, the pane reads the row the way the panel
  // reads the page; a choice made in the pane is its own and outlasts the panel's.
  useEffect(() => {
    if (preferred.current) {
      return;
    }
    setDecoderId(scope.decoderId);
    setViewer(scope.viewer);
  }, [scope.decoderId, scope.viewer]);

  // The row's own decode. A result is kept against the token it was asked for,
  // so the previous row's text can never be shown under the new row's name for
  // the frame the round trip takes.
  const [decoded, setDecoded] = useState<{ token: string; result: DecodedResult | null } | null>(
    null,
  );
  const [decoding, setDecoding] = useState(false);
  useEffect(() => {
    if (decoderId === 'none') {
      setDecoded(null);
      setDecoding(false);
      return;
    }
    let asked = true;
    setDecoding(true);
    decodeValue(decoderId, row.valueB64)
      .then((result) => {
        if (asked) {
          setDecoded({ token: rowToken, result });
        }
      })
      .catch((error) => {
        // Named as a failed item. A decoder that finds nothing to unpack here is
        // not a broken row — the payload simply is not in that form — so the pane
        // falls back to the stored text exactly as the grid's cell does and keeps
        // it editable. Bytes with no text form are held back by `binaryStored`.
        if (asked) {
          setDecoded({ token: rowToken, result: { texts: [''], errors: [toIpcError(error).message] } });
        }
      })
      .finally(() => {
        if (asked) {
          setDecoding(false);
        }
      });
    return () => {
      asked = false;
    };
  }, [decoderId, row.valueB64, rowToken]);

  const decodeActive = decoderId !== 'none';
  const result = decoded?.token === rowToken ? decoded.result : null;
  // A decode still in flight is the one moment the pane cannot be written from:
  // its result is about to replace whatever is on screen, and a draft saved in
  // between would go back as text over bytes that were only unreadable so far.
  const decodingRow = decodeActive && decoding;
  // Whether this row is being read through its decoder — as opposed to simply
  // stored as text because the chosen decoder has nothing to unpack here. A
  // member that is not gzip, not base64, is a plain member; the grid shows its
  // text without a word of complaint and so does the pane, editable down to the
  // same bytes. Only a payload that actually decoded has to be packed back
  // through its decoder on the way out.
  const decodedHere = decodeActive && !decoding && result !== null && result.errors[0] === null;
  // Everything on the surface of the row: its bytes through its decoder, that
  // text through its viewer. One cell of the pipeline the grid runs for the page.
  const source = useMemo(() => cellDisplay(result, 0, row.value, viewer), [result, row.value, viewer]);
  // A payload with no text form arrives as the hex spelling of its bytes, which
  // is a rendering rather than a value: editing it would store the characters.
  const binaryStored = !decodedHere && isBinaryPayload(row.valueB64);
  // A hex dump, a byte grid or a bit view is a reading of the text, not the text.
  const derivedView = viewer === 'hex' || viewer === 'binary' || viewer === 'bitset';
  // Saving a decoded draft means running the decoder backwards. A decoder with no
  // encoder — a serialiser, or a custom one without an encode program — cannot
  // round-trip, so its text stays read-only rather than editable-but-unsavable.
  const encoderReady = !decodedHere || isEncodableDecoder(decoderId, customDecoders);
  const readOnly =
    profile.readOnly || decodingRow || binaryStored || derivedView || !encoderReady;
  // JSON gets its own language (validation included); XML and YAML only get a
  // tokeniser, which is all their viewer promises.
  const jsonView = (viewer === 'json' || viewer === 'unicodeJson') && (decodedHere || !binaryStored);
  const language = jsonView
    ? 'json'
    : viewer === 'xml'
      ? 'xml'
      : viewer === 'yaml'
        ? 'yaml'
        : 'plaintext';

  const [valueDraft, setValueDraft] = useState(source);
  const [metaDraft, setMetaDraft] = useState(() => rowMetaOf(row));
  if (seenToken !== rowToken) {
    setSeenToken(rowToken);
    // Another row's payload is not this row's draft, whatever the pane was
    // showing a moment ago.
    setValueDraft(row.value);
    setMetaDraft(rowMetaOf(row));
  }
  // The draft follows the row it is showing: a decode that lands, a viewer that
  // reformats the same text, or a refresh that replaces the payload all rewrite
  // the source, and an editor left on the old text would offer to write it back.
  useEffect(() => setValueDraft(source), [source]);
  // Parsing and measuring the whole payload used to run on every render —
  // including each keystroke in the score field of an unrelated row part.
  const parsed = useMemo(() => parseJson(valueDraft), [valueDraft]);
  // UTF-8 byte length of the content shown, surfaced in the pane's head.
  const byteSize = useMemo(() => new TextEncoder().encode(valueDraft).length, [valueDraft]);
  const { changed, invalid } = useMemo(
    () => evaluateRowDraft(row, { value: valueDraft, meta: metaDraft, baseline: source }),
    [row, valueDraft, metaDraft, source],
  );
  const busy = saving || encoding;
  const canSave = !readOnly && changed && !invalid && (!jsonView || parsed.ok);
  // A row draft is unsaved work like any other: it locks the panel's format
  // selectors and a closing tab asks before it takes the draft with it. The
  // pane's own × is a smaller close with a question of its own, so the grid
  // that owns the pane hears the same fact.
  useEffect(() => {
    scope.setEditing(changed);
    onDirtyChange(changed);
  }, [changed, scope.setEditing, onDirtyChange]);
  useEffect(
    () => () => {
      scope.setEditing(false);
      onDirtyChange(false);
    },
    [scope.setEditing, onDirtyChange],
  );
  // Only half of a row draft has two sides worth drawing: a score or a field
  // name that moved on its own is a single line instead, under the input that
  // moved it, since a diff of the untouched payload would say nothing.
  const valueChanged = valueDraft !== source;
  const metaChanged =
    row.kind === 'hash'
      ? metaDraft !== rowMetaOf(row)
      : row.kind === 'zset'
        ? Number.parseFloat(metaDraft) !== row.score
        : false;
  const metaBefore = row.kind === 'zset' ? formatScore(row.score ?? 0) : rowMetaOf(row);
  // The name a hash saves is the draft as typed, unless it was cleared to
  // nothing — that leaves the stored name in place instead of renaming to ''.
  const metaAfter =
    row.kind === 'hash'
      ? metaDraft.trim() === ''
        ? (row.field ?? '')
        : metaDraft
      : metaDraft.trim();
  const [comparing, setComparing] = useState(false);
  const diffHint = useDiffHint();
  const diffing = comparing && valueChanged;
  useEffect(() => {
    if (!valueChanged) {
      setComparing(false);
    }
  }, [valueChanged]);
  const metaKey = rowMetaKey(row.kind);
  // One line at the bottom of the pane, and never two: a second would move the
  // editor's bottom edge, which the pane's height is measured against.
  const notice = decodingRow
    ? t('value.decoding')
    : jsonView && !parsed.ok
      ? t('value.jsonInvalid', { message: parsed.error })
      : null;

  async function save() {
    // A second click while the write is in flight is refused in here, not by
    // dimming or spinning the button: a save that lights up and goes dark again
    // reads as the page refreshing, which is what the row edit just did away
    // with elsewhere. The receipt is the toast, and the row's own change.
    if (busy || !canSave) {
      return;
    }
    // A rename or a re-score writes the payload back too. Untouched, it goes as
    // the bytes the row came in, so nothing the pane merely reformatted is
    // re-encoded into the key.
    if (valueDraft === source) {
      const stored = { value: row.value, valueB64: row.valueB64 ?? undefined };
      onSave(
        row.kind === 'hash'
          ? { ...stored, field: metaDraft.trim() === '' ? row.field : metaDraft }
          : row.kind === 'zset'
            ? { ...stored, score: Number.parseFloat(metaDraft) }
            : stored,
      );
      return;
    }
    // The surface shows the readable form; the key has to keep the form it was
    // stored in, so an edited decoded payload goes back through its decoder. A
    // row that never decoded carries its text as its own bytes, which is what an
    // unwrapped write sends.
    let valueB64: string | undefined;
    if (decodedHere) {
      setEncoding(true);
      try {
        valueB64 = await encodeText(decoderId, valueDraft);
      } catch (error) {
        pushToast('error', toIpcError(error).message);
        setEncoding(false);
        return;
      }
      setEncoding(false);
    }
    const next = { value: valueDraft, valueB64 };
    if (row.kind === 'hash') {
      // A name cleared to nothing is not a rename: the field keeps its own.
      onSave({ ...next, field: metaDraft.trim() === '' ? row.field : metaDraft });
      return;
    }
    if (row.kind === 'zset') {
      onSave({ ...next, score: Number.parseFloat(metaDraft) });
      return;
    }
    onSave(next);
  }

  function revert() {
    setValueDraft(source);
    setMetaDraft(rowMetaOf(row));
  }

  // The row pane keeps the same promise as the whole-value editors: ⌘S / Ctrl+S
  // writes what its save button would write, and nothing while that button is
  // shut.
  const saveRef = useSaveShortcut<HTMLElement>(canSave && !busy, () => void save());

  // Both dropdowns record what was picked before they set it, so the next row the
  // pane opens reads the way this one was made to read.
  function pickDecoder(id: string) {
    preferred.current = { decoderId: id, viewer };
    setDecoderId(id);
  }

  function pickViewer(format: ViewerFormat) {
    preferred.current = { decoderId, viewer: format };
    setViewer(format);
  }

  return (
    <aside className={`value-detail${full ? ' value-detail--full' : ''}`} ref={saveRef}>
      <header className="value-detail__head">
        <span className="value-detail__title">{t('value.editRow')}</span>
        {/* Fullscreen hides the tab strip, so the key name rides along. */}
        {full ? <span className="value-detail__key mono">{key}</span> : null}
        <span className="value-detail__size mono">
          {t('value.row')} {row.ordinal} · {t('value.rowSize')} {formatBytes(byteSize)}
        </span>
        <div className="value-detail__tools">
          <DiffHint control={diffHint} />
          {valueChanged ? (
            <CompareButton
              control={diffHint}
              label={diffing ? t('value.diffBack') : t('value.diff')}
              pressed={diffing}
              disabled={busy}
              size={14}
              onClick={() => setComparing((open) => !open)}
            />
          ) : null}
          <IconButton
            label={t('value.copyValue')}
            data-tooltip={t('value.copyValue')}
            onClick={() => void copyToClipboard(valueDraft)}
          >
            <Copy size={14} />
          </IconButton>
          {onDetach ? (
            <IconButton
              label={t('value.openInWindow')}
              data-tooltip={t('value.openInWindow')}
              onClick={onDetach}
            >
              <SquareArrowOutUpRight size={14} />
            </IconButton>
          ) : null}
          <DetailFullButton full={full} onToggle={() => setFull((current) => !current)} />
          <IconButton label={t('value.close')} onClick={onClose}>
            <X size={14} />
          </IconButton>
        </div>
      </header>

      {metaFields && metaFields.length > 0 ? (
        <div className="value-detail__meta">
          {metaFields.map((fact, index) => (
            <div
              key={index}
              className={`value-detail__meta-row${fact.label == null ? ' value-detail__meta-row--plain' : ''}`}
            >
              {fact.label != null ? (
                <span className="value-detail__meta-label">{fact.label}</span>
              ) : null}
              <span className={`value-detail__meta-value${fact.mono ? ' mono' : ''}`}>
                {fact.value}
              </span>
            </div>
          ))}
        </div>
      ) : null}

      {metaKey ? (
        <label className="value-detail__field">
          <span className="value-detail__label">{t(metaKey)}</span>
          <Input
            className="input value-detail__input mono"
            type="text"
            inputMode={row.kind === 'zset' ? 'decimal' : 'text'}
            value={metaDraft}
            spellCheck={false}
            autoComplete="off"
            readOnly={profile.readOnly}
            aria-label={t(metaKey)}
            onChange={(event) => setMetaDraft(event.target.value)}
          />
        </label>
      ) : null}

      {/* A weight or a name that moved while the payload stayed put: the input
          above only holds the new side, so the old one is named here. */}
      {metaChanged && metaKey ? (
        <p className="value-detail__shift mono">
          <span className="value-detail__label">{t(metaKey)}</span>
          <span className="value-detail__shift-old">{metaBefore}</span>
          <ArrowRight size={11} aria-hidden="true" />
          <span className="value-detail__shift-new">{metaAfter}</span>
        </p>
      ) : null}

      {/* One editor for every view, as in the string payload: the viewer decides
          the text it is handed and whether that text is JSON. Text that will not
          parse stays in place and keeps its marker, so it can be repaired rather
          than replaced. */}
      <div className="value-detail__field value-detail__field--value">
        <span className="value-detail__label">{t(rowValueKey(row.kind))}</span>
        {diffing ? (
          <DraftDiff original={source} modified={valueDraft} />
        ) : (
          <Suspense fallback={<EditorLoading />}>
            <ValueCodeEditor
              value={valueDraft}
              onChange={setValueDraft}
              readOnly={readOnly}
              language={language}
              ariaLabel={t(rowValueKey(row.kind))}
            />
          </Suspense>
        )}
      </div>

      {notice ? (
        <p className="value-json__status value-json__status--bad">{notice}</p>
      ) : null}

      {/* The two dropdowns answer for the text directly above them, so they sit
          under it beside what commits it — the panel's pair, held to this row. */}
      <footer className="value-detail__foot">
        <ValueFormatControls
          decoderId={decoderId}
          viewerFormat={viewer}
          locked={encoding}
          onDecoderChange={pickDecoder}
          onViewerChange={pickViewer}
        />
        {!profile.readOnly ? (
          <div className="value-detail__submit">
            <Button
              variant="ghost"
              small
              disabled={!changed}
              onClick={revert}
            >
              {t('value.revert')}
            </Button>
            <Button variant="primary" small disabled={!canSave} onClick={() => void save()}>
              {t('value.save')}
            </Button>
          </div>
        ) : null}
      </footer>
    </aside>
  );
}

/**
 * One row, in a window of its own.
 *
 * The two scopes a panel would have given it are built here instead — which
 * entry the row writes through, and the decoder and viewer it is read with —
 * so the same pane serves the grid and the window. Everything that decides how
 * a row is rewritten stays with the pane; the window only says which row it is
 * and what to do once it is saved. A draft locks the two selectors below it
 * exactly as it does inside a tab, where the panel head hears the same fact.
 */
export function RowPane({
  profile,
  db,
  keyName,
  row,
  metaFields,
  decoderId,
  viewer,
  onClose,
  onSave,
}: {
  profile: ConnectionProfile;
  db: number;
  keyName: string;
  row: RowSubject;
  metaFields?: Array<{ label?: ReactNode; value: ReactNode; mono?: boolean }>;
  /** The reading the key's panel was left at. */
  decoderId: string;
  viewer: ViewerFormat;
  onClose: () => void;
  onSave: (next: RowEdit) => void;
}) {
  const entryId = valueEntryId(profile.id, db, keyName);
  const scope = useMemo<ValueScopeValue>(
    () => ({ connectionId: profile.id, db, key: keyName, entryId }),
    [profile.id, db, keyName, entryId],
  );
  const [editing, setEditing] = useState(false);
  // The reading the window was opened with is held to what preferences leave
  // switched on, exactly as the tab it came from does.
  const enabledDecoders = useFormatChoiceStore((state) => state.decoders);
  const enabledViewers = useFormatChoiceStore((state) => state.viewers);
  const decoded = useMemo<DecodedScopeValue>(
    () => ({
      decoderId: resolveDecoder(decoderId, enabledDecoders),
      viewer: resolveViewer(viewer, enabledViewers),
      result: null,
      decoding: false,
      locked: editing,
      setEditing,
    }),
    [decoderId, viewer, enabledDecoders, enabledViewers, editing],
  );
  return (
    <ValueScope.Provider value={scope}>
      <DecodedScope.Provider value={decoded}>
        <RowDetail
          profile={profile}
          row={row}
          metaFields={metaFields}
          onClose={onClose}
          onDirtyChange={ignoreDirty}
          onSave={onSave}
        />
      </DecodedScope.Provider>
    </ValueScope.Provider>
  );
}

/** The pane is the only editor in a row's window, so no head is owed the fact. */
function ignoreDirty() {}

/**
 * The row a window handed back, taken by the grid that can show it.
 *
 * A tab opens on the first page of its key, so the request first steps the
 * window to the page the row sat on — `offset` is that page's start — and only
 * then opens the pane. A row that is no longer there is dropped without a word:
 * the key still opens, which is all that is left of it.
 */
function useReturnedRow({
  kind,
  start,
  ids,
  apply,
}: {
  kind: EditableRowKind;
  /** The absolute index of the first row on screen. */
  start: number;
  /** The addresses the grid currently holds, in the order it holds them. */
  ids: readonly string[];
  /** Opens the row in the pane — a selection, not a toggle. */
  apply: (address: string) => void;
}) {
  const { connectionId, db, key, entryId } = useValueScope();
  const loadPage = useValueStore((state) => state.loadPage);
  // A window's page cannot be fetched while the key itself is being read: the
  // store returns early, and the request would wait on a step it never made.
  const loading = useValueStore((state) => state.entries[entryId]?.loading ?? false);
  const pending = useRowPaneStore((state) => state.pending);
  useEffect(() => {
    if (pending === null || loading) {
      return;
    }
    if (pending.connectionId !== connectionId || pending.db !== db || pending.key !== key) {
      return;
    }
    if (pending.kind !== kind) {
      return;
    }
    if (start !== pending.offset) {
      void loadPage(entryId, pending.offset);
      return;
    }
    useRowPaneStore.getState().clear();
    if (ids.includes(pending.address)) {
      apply(pending.address);
    }
  }, [pending, loading, connectionId, db, key, kind, start, ids, apply, entryId, loadPage]);
}

type CollectionKind = 'list' | 'set' | 'zset';

/**
 * A row in the collection table. `id` is the stable selection key: the absolute
 * Redis index (as a string) for a list, which is what LSET and LREM address it
 * by, or the member's `payloadKey` for a set/zset — its bytes where it has any,
 * so the key outlives the pane decoding or re-encoding the text beside it.
 * `ordinal` is the 1-based position shown in the row column. `score` is zset-only.
 */
interface CollectionRow {
  id: string;
  ordinal: number;
  index: number;
  text: string;
  /** The member's stored bytes, base64-encoded — what its text was rendered from. */
  valueB64?: string | null;
  score?: number;
  /** The cell's text: this member with the decoder and the viewer applied. */
  display: string;
}

/** Row identity for the list/set/zset grid, for the same reason as `hashRowId`. */
const collectionRowId = (row: CollectionRow) => row.id;

/** Whether a folded write left this row's visible facts alone — see `sameHashRow`. */
const sameCollectionRow = (a: CollectionRow, b: CollectionRow) =>
  a.id === b.id &&
  a.ordinal === b.ordinal &&
  a.index === b.index &&
  a.text === b.text &&
  a.valueB64 === b.valueB64 &&
  a.score === b.score &&
  a.display === b.display;

/**
 * Shared inspector for the index/range-addressable collections (list, set, zset).
 * Mirrors the RDM-style table + right tools rail + bottom detail that List uses:
 * resizable columns, framed scroll viewport, in-page filter, insert/delete, page
 * navigation, and a click-to-open editable detail pane.
 */
function CollectionEditor({
  profile,
  kind,
  page,
  lead,
}: {
  profile: ConnectionProfile;
  kind: CollectionKind;
  page: Extract<ValuePage, { kind: 'list' } | { kind: 'set' } | { kind: 'zset' }>;
  /** Head of the tool strip, owned by whoever is reading the rows (see ZSetInspector). */
  lead?: ReactNode;
}) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [insertOpen, setInsertOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const { entryId, db, key } = useValueScope();
  const loadPage = useValueStore((state) => state.loadPage);
  const loadFiltered = useValueStore((state) => state.loadFiltered);
  const appliedFilter = useValueStore((state) => state.entries[entryId]?.filter ?? null);
  const envelope = useValueStore((state) => state.entries[entryId]?.envelope ?? null);
  const filtering = isValueFilterActive(appliedFilter);
  const paging = useValueStore((state) => state.entries[entryId]?.paging ?? false);
  const pushToast = useToastStore((state) => state.push);
  const decodedScope = useDecodedScope();

  // As in the hash grid: a write's fold only replaces the row it wrote, so the
  // untouched rows keep their view models and the grid paints one line.
  const rowCache = useRef<Map<string, CollectionRow>>(new Map());
  const rows = useMemo<CollectionRow[]>(() => {
    const previous = rowCache.current;
    const kept = new Map<string, CollectionRow>();
    const settle = (row: CollectionRow) => {
      const old = previous.get(row.id);
      const settled = old !== undefined && sameCollectionRow(old, row) ? old : row;
      kept.set(row.id, settled);
      return settled;
    };
    const built: CollectionRow[] = [];
    const decode = decodedScope.result;
    const displayOf = (i: number, original: string) =>
      cellDisplay(decode, i, original, decodedScope.viewer);
    if (kind === 'zset') {
      const zpage = page as Extract<ValuePage, { kind: 'zset' }>;
      zpage.items.forEach((entry, i) => {
        const index = zpage.start + i;
        built.push(
          settle({
            id: rowAddressOf('zset', {
              index,
              value: entry.member,
              valueB64: entry.memberB64,
            }),
            ordinal: index + 1,
            index,
            text: entry.member,
            valueB64: entry.memberB64,
            score: entry.score,
            display: displayOf(i, entry.member),
          }),
        );
      });
    } else {
      const lpage = page as Extract<ValuePage, { kind: 'list' } | { kind: 'set' }>;
      lpage.items.forEach((value, i) => {
        const index = lpage.start + i;
        built.push(
          settle({
            // Position for a list, bytes for a member — see `CollectionRow.id`.
            id: rowAddressOf(kind, { index, value, valueB64: lpage.itemsB64[i] }),
            ordinal: index + 1,
            index,
            text: value,
            valueB64: lpage.itemsB64[i],
            display: displayOf(i, value),
          }),
        );
      });
    }
    rowCache.current = kept;
    return built;
  }, [kind, page, decodedScope.result, decodedScope.viewer]);

  // The whole-key filter runs in Rust; this window is already narrowed.
  const visibleRows = rows;

  const selectedRow = selectedId != null ? rows.find((row) => row.id === selectedId) ?? null : null;

  // Pagination is driven by the backend window: PAGE items per page, `start`
  // is the absolute index of the first row on screen.
  const pageSize = Math.max(1, page.end - page.start + 1);
  const totalPages = Math.max(1, Math.ceil(page.total / pageSize));
  const currentPage = Math.floor(page.start / pageSize) + 1;

  // The pane's ×, another row's pencil and a page step all close the row being
  // edited, so all three go through the same question when a draft is open.
  const guard = useRowCloseGuard();
  // A question about a row the grid no longer has has nothing left to answer:
  // dropping it here keeps it from opening over whatever is picked next.
  useEffect(() => {
    if (selectedRow == null) {
      guard.keep();
    }
  }, [selectedRow, guard.keep]);

  // Stable across renders: the grid memoises its rows on these callbacks.
  const selectRow = useCallback(
    (id: string) => guard.request(() => setSelectedId((current) => (current === id ? null : id))),
    [guard.request],
  );

  // Moving to another page, key or type drops the selection and any pending ask.
  useEffect(() => {
    setSelectedId(null);
    setDeleteOpen(false);
  }, [entryId, page.start, kind, appliedFilter]);

  // A row handed back by its own window is opened here, once the page it sat
  // on is the page on screen.
  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const applyRow = useCallback((id: string) => setSelectedId(id), []);
  useReturnedRow({ kind, start: page.start, ids: rowIds, apply: applyRow });

  const columns = useMemo<TableColumn<CollectionRow>[]>(() => {
    const definition: TableColumn<CollectionRow>[] = [
      {
        id: 'row',
        header: t('value.colRow'),
        size: 44,
        minSize: 36,
        // A set has no stable order, so its row column does not sort.
        sortValue: kind === 'set' ? undefined : (row) => row.ordinal,
        render: (row) => row.ordinal,
      },
    ];
    if (kind === 'zset') {
      definition.push({
        id: 'score',
        header: t('value.colScore'),
        size: 96,
        minSize: 56,
        sortValue: (row) => row.score ?? 0,
        render: (row) => formatScore(row.score ?? 0),
      });
    }
    definition.push({
      id: 'value',
      header: t('value.colValue'),
      sortValue: (row) => row.display,
      render: (row) => <ValueCell text={row.display} />,
    });
    return definition;
  }, [kind, t]);

  function goPage(next: number) {
    guard.request(() => void loadPage(entryId, (next - 1) * pageSize));
  }

  // One door onto removal, as in the hash grid: the row's own trash, asking
  // first and naming what it removed afterwards.
  const removeRow = useCallback(
    (row: CollectionRow) => {
      const op: ValueWriteOp =
        kind === 'list'
          ? { kind: 'listDelete', key, index: Number(row.id) }
          : kind === 'set'
            ? { kind: 'setRemove', key, member: row.text, memberB64: row.valueB64 }
            : { kind: 'zsetRemove', key, member: row.text, memberB64: row.valueB64 };
      void useValueStore
        .getState()
        .write(entryId, op, { receipt: false })
        .then((ok) => {
          if (!ok) {
            return;
          }
          setSelectedId((current) => (current === row.id ? null : current));
          pushToast('success', t('value.rowDeleted', { subject: row.text }));
        });
    },
    [entryId, key, kind, pushToast, t],
  );

  /**
   * Moves the row into a window of its own, and lets the pane go after: a
   * window that failed to open leaves the grid exactly as it was.
   */
  function detachRow() {
    if (selectedRow == null) {
      return;
    }
    void api
      .openRowWindow(profile.id, db, key, kind, selectedRow.id, page.start)
      .then(() => guard.request(() => setSelectedId(null)))
      .catch((error) => pushToast('error', toIpcError(error).message));
  }

  const rowActions = useMemo(
    () => ({
      size: 88,
      render: (row: CollectionRow) => {
        const actions: RowMenuAction[] = [];
        if (kind === 'list') {
          actions.push({
            key: 'refresh',
            icon: rowMenuIcons.refresh,
            label: t('value.refreshSelected'),
            run: () => void loadPage(entryId, page.start),
          });
        }
        actions.push(
          {
            key: 'edit',
            icon: rowMenuIcons.edit,
            label: t('value.edit'),
            divider: kind === 'list',
            run: () => {
              if (row.id !== selectedId) {
                guard.request(() => setSelectedId(row.id));
              }
            },
          },
          {
            key: 'copy',
            icon: rowMenuIcons.copy,
            label: t('value.copyValue'),
            run: () => void copyToClipboard(row.text),
          },
          {
            key: 'command',
            icon: rowMenuIcons.command,
            label: t('value.copyCommand'),
            run: () =>
              void copyToClipboard(
                kind === 'list'
                  ? redisRowCommand({
                      kind: 'list',
                      key,
                      index: row.index,
                      value: row.text,
                      valueB64: row.valueB64,
                    })
                  : kind === 'set'
                    ? redisRowCommand({
                        kind: 'set',
                        key,
                        member: row.text,
                        memberB64: row.valueB64,
                      })
                    : redisRowCommand({
                        kind: 'zset',
                        key,
                        score: row.score ?? 0,
                        member: row.text,
                        memberB64: row.valueB64,
                      }),
              ),
          },
        );
        if (!profile.readOnly) {
          actions.push({
            key: 'delete',
            icon: rowMenuIcons.delete,
            label: t('value.deleteRow'),
            divider: true,
            danger: true,
            subject: row.text,
            run: () => removeRow(row),
          });
        }
        return (
          <RowMoreMenu
            label={t('value.more')}
            actions={actions}
            leads={actions.filter((action) =>
              kind === 'list'
                ? action.key === 'refresh' || action.key === 'edit'
                : action.key === 'edit' || action.key === 'delete',
            )}
          />
        );
      },
    }),
    [kind, loadPage, entryId, page.start, t, selectedId, guard.request, key, profile.readOnly, removeRow],
  );

  // Save the row edits. What each kind writes — an in-place list rewrite, a
  // member rename as one remove-and-re-add batch — lives in `rowWriteOps`, so
  // the pane's window writes them the same way this grid does. The pane closes
  // on the write landing — a saved row is done with, the way a removed one is —
  // and stays open on a refusal so the draft is there to fix.
  async function saveCollectionRow(next: { text: string; textB64?: string; score?: number }) {
    if (selectedRow == null) {
      return;
    }
    const ops = rowWriteOps(
      {
        kind,
        ordinal: selectedRow.ordinal,
        value: selectedRow.text,
        valueB64: selectedRow.valueB64,
        score: selectedRow.score,
      },
      key,
      { value: next.text, valueB64: next.textB64, score: next.score },
    );
    if (ops == null) {
      return;
    }
    const store = useValueStore.getState();
    const ok =
      ops.length === 1
        ? await store.write(entryId, ops[0])
        : await store.writeMany(entryId, ops);
    if (ok) {
      setSelectedId(null);
    }
  }

  return (
    <div className="collection collection--framed">
      <CollectionBar
        lead={lead}
        filter={
          <ValueFilterBar
            kind={kind}
            filter={appliedFilter}
            total={envelope?.meta.length ?? page.total}
            historyScope={`${entryId}|${kind}`}
            onApply={(next) => void loadFiltered(entryId, next)}
          />
        }
        matched={filtering ? envelope?.matched ?? page.total : null}
        total={page.total}
        allTotal={envelope?.meta.length ?? page.total}
        readOnly={profile.readOnly}
        onInsert={() => setInsertOpen(true)}
        onDelete={
          kind === 'list' ? () => guard.request(() => setDeleteOpen(true)) : undefined
        }
        paging={paging}
        page={currentPage}
        pageCount={totalPages}
        onPage={goPage}
      />
      {/* The grid and the pane editing one of its rows share the width, so a
          payload stays readable against its neighbours while it is changed. */}
      <div className="collection__main">
        <CollectionTable
          rows={visibleRows}
          columns={columns}
          getRowId={collectionRowId}
          selectedId={selectedId}
          onSelect={selectRow}
          actions={rowActions}
          busy={paging}
        />
        {selectedRow != null ? (
          <RowDetail
            profile={profile}
            row={{
              kind,
              ordinal: selectedRow.ordinal,
              value: selectedRow.text,
              valueB64: selectedRow.valueB64,
              score: selectedRow.score,
            }}
            onClose={() => guard.request(() => setSelectedId(null))}
            onDirtyChange={guard.report}
            onDetach={detachRow}
            onSave={(next) =>
              void saveCollectionRow({
                text: next.value,
                textB64: next.valueB64,
                score: next.score,
              })
            }
          />
        ) : null}
      </div>
      {insertOpen ? (
        <InsertValueDialog kind={kind} onClose={() => setInsertOpen(false)} />
      ) : null}
      {kind === 'list' && deleteOpen ? (
        <ListDeleteRowsDialog
          open={deleteOpen}
          entryId={entryId}
          keyName={key}
          onCancel={() => setDeleteOpen(false)}
          onDeleted={() => {
            setDeleteOpen(false);
            setSelectedId(null);
            void loadPage(entryId, page.start);
          }}
        />
      ) : null}
      <UnsavedCloseDialog
        open={guard.asking && selectedRow != null}
        message={t('value.unsavedRow', { row: selectedRow?.ordinal ?? 0 })}
        onCancel={guard.keep}
        onConfirm={guard.discard}
      />
    </div>
  );
}

/** The two readings a sorted set can be given. */
type ZSetView = 'values' | 'positions';

/**
 * Sorted-set inspector, offering the ranking and the positions of the same rows.
 *
 * A geo index is a sorted set as far as the server is concerned: `TYPE` answers
 * `zset` for both, and `GEOPOS` decodes any score under 2^52 into a place — a
 * leaderboard's 1 lands on the south-west corner of the grid. Nothing above this
 * component can tell the two apart, so the reading is chosen rather than guessed,
 * and the position grid keeps every member's raw score beside it.
 */
function ZSetInspector({
  profile,
  page,
}: {
  profile: ConnectionProfile;
  page: Extract<ValuePage, { kind: 'zset' }>;
}) {
  const { t } = useTranslation();
  const { entryId, db, key } = useValueScope();
  const loadPage = useValueStore((state) => state.loadPage);
  const paging = useValueStore((state) => state.entries[entryId]?.paging ?? false);
  const [view, setView] = useState<ZSetView>('values');
  // A row pane's draft is the reader's work: flipping the reading would unmount
  // the pane under it, so the switch waits until that draft is saved or
  // reverted, the way the format selectors already do.
  const { locked } = useDecodedScope();

  // Both readings share one window, so a page step looks the same from either.
  const pageSize = Math.max(1, page.end - page.start + 1);
  const switcher = (
    <div className="value-section-tabs value-section-tabs--zset" role="tablist" aria-label={t('geo.viewSwitch')}>
      {([
        ['values', 'geo.viewValues'],
        ['positions', 'geo.viewPositions'],
      ] as const).map(([value, label]) => (
        <button
          key={value}
          type="button"
          disabled={locked}
          className={`value-section-tabs__item${view === value ? ' value-section-tabs__item--on' : ''}`}
          onClick={() => setView(value)}
        >
          {t(label)}
        </button>
      ))}
      <span className="value-section-tabs__hint" data-tooltip={t('geo.viewHint')}>
        <Info size={13} aria-hidden="true" />
      </span>
    </div>
  );

  function goPage(next: number) {
    void loadPage(entryId, (next - 1) * pageSize);
  }

  return view === 'values' ? (
    <CollectionEditor profile={profile} kind="zset" page={page} lead={switcher} />
  ) : (
    <GeoEditor
      profile={profile}
      entryId={entryId}
      db={db}
      keyName={key}
      page={page}
      lead={switcher}
      paging={paging}
      onPage={goPage}
    />
  );
}

interface StreamTableRow {
  id: string;
  time: string;
  content: string;
  fields: HashEntry[];
  raw: StreamEntry;
  sortKey: string;
}

function StreamEditor({
  profile,
  page,
  envelope,
}: {
  profile: ConnectionProfile;
  page: Extract<ValuePage, { kind: 'stream' }>;
  envelope: ValueEnvelope;
}) {
  const { t } = useTranslation();
  const { entryId, key, db } = useValueScope();
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);
  const readOnly = profile.readOnly;
  const pushToast = useToastStore((state) => state.push);
  const [section, setSection] = useState<'entries' | 'groups'>('entries');
  const [addOpen, setAddOpen] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [sort, setSort] = useState<{ id: 'id' | null; desc: boolean }>({ id: 'id', desc: true });
  const [offset, setOffset] = useState(0);
  const paging = useValueStore((state) => state.entries[entryId]?.paging ?? false);
  const loadPage = useValueStore((state) => state.loadPage);
  const loadFiltered = useValueStore((state) => state.loadFiltered);
  const appliedFilter = useValueStore((state) => state.entries[entryId]?.filter ?? null);
  const filtering = isValueFilterActive(appliedFilter);
  const decodedScope = useDecodedScope();

  useEffect(() => {
    setOffset(0);
    setDetailId(null);
  }, [entryId, appliedFilter]);

  // Fields decode positionally across the whole page (see `extractRaw` in
  // lib/decode), so the index is the number of fields in earlier entries plus
  // this field's offset.
  function streamFieldText(entryIndex: number, fieldIndex: number, original: string): string {
    let offset = 0;
    for (let i = 0; i < entryIndex; i += 1) offset += page.entries[i].fields.length;
    return cellDisplay(decodedScope.result, offset + fieldIndex, original, decodedScope.viewer);
  }

  const rows = useMemo<StreamTableRow[]>(
    () =>
      page.entries.map((entry, index) => {
        const fields = entry.fields.map((field, position) => ({
          ...field,
          value: streamFieldText(index, position, field.value),
        }));
        return {
          id: entry.id,
          time: formatStreamTime(entry.id),
          content: streamFieldsJson(fields),
          fields,
          raw: entry,
          sortKey: streamIdKey(entry.id),
        };
      }),
    [page.entries, decodedScope.result, decodedScope.viewer],
  );

  const rowIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const totalEntries = Math.max(
    1,
    envelope.matched ?? envelope.meta.length ?? page.entries.length,
  );
  const totalPages = Math.max(1, Math.ceil(totalEntries / STREAM_PAGE_SIZE));
  const currentPage = Math.min(totalPages, Math.floor(offset / STREAM_PAGE_SIZE) + 1);

  function goPage(next: number) {
    const target = (next - 1) * STREAM_PAGE_SIZE;
    setOffset(target);
    setDetailId(null);
    void loadPage(entryId, target);
  }

  useEffect(() => {
    setDetailId(null);
  }, [offset]);

  useReturnedRow({
    kind: 'stream',
    start: offset,
    ids: rowIds,
    apply: (address) => setDetailId(address),
  });

  const visibleRows = useMemo(() => {
    const list = [...rows];
    if (sort.id === 'id') {
      list.sort((a, b) =>
        sort.desc ? b.sortKey.localeCompare(a.sortKey) : a.sortKey.localeCompare(b.sortKey),
      );
    }
    return list;
  }, [rows, sort]);

  const detailRow = detailId != null ? rows.find((row) => row.id === detailId) ?? null : null;
  const detailIndex = detailRow != null ? rows.indexOf(detailRow) : -1;
  const detailSubject = useMemo<RowSubject | null>(
    () =>
      detailRow != null
        ? {
            kind: 'stream',
            ordinal: detailIndex + 1,
            value: streamFieldsPrettyJson(detailRow.fields),
            streamId: detailRow.id,
            streamTime: detailRow.time,
          }
        : null,
    [detailRow, detailIndex],
  );
  const detailMeta = useMemo(
    () =>
      detailRow == null
        ? []
        : [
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
                    onClick={() => void copyToClipboard(detailRow.id)}
                  >
                    {detailRow.id}
                  </button>
                  <span className="stream-detail-time">{detailRow.time}</span>
                </>
              ),
            },
          ],
    [detailRow, t],
  );
  const detailProfile = useMemo(() => ({ ...profile, readOnly: true }), [profile]);
  const detailScope = useMemo<DecodedScopeValue>(
    () => ({
      decoderId: 'none',
      viewer: 'json',
      result: null,
      decoding: false,
      locked: false,
      setEditing: noop,
    }),
    [],
  );
  const columns = useMemo<TableColumn<StreamTableRow>[]>(
    () => [
      {
        id: 'id',
        header: t('stream.colId'),
        size: 190,
        minSize: 140,
        sortValue: (row) => row.sortKey,
        render: (row) => row.id,
      },
      {
        id: 'time',
        header: t('stream.colTime'),
        size: 220,
        minSize: 180,
        render: (row) => row.time,
      },
      {
        id: 'content',
        header: t('stream.colContent'),
        render: (row) => <ValueCell text={row.content} />,
      },
    ],
    [t],
  );

  function removeRow(row: StreamTableRow) {
    void useValueStore
      .getState()
      .write(entryId, { kind: 'streamDelete', key, ids: [row.id] })
      .then((ok) => {
        if (!ok) {
          return;
        }
        setDetailId((current) => (current === row.id ? null : current));
        pushToast('success', t('value.rowDeleted', { subject: row.id }));
      });
  }

  const rowActions = useMemo(
    () => ({
      size: 56,
      render: (row: StreamTableRow) => {
        const actions: RowMenuAction[] = [
          {
            key: 'view',
            icon: rowMenuIcons.view,
            label: t('stream.viewDetail'),
            run: () => setDetailId(row.id),
          },
          {
            key: 'copy',
            icon: rowMenuIcons.copy,
            label: t('value.copyValue'),
            divider: true,
            run: () => void copyToClipboard(row.content),
          },
          {
            key: 'id',
            icon: <Hash size={13} aria-hidden="true" />,
            label: t('stream.copyId'),
            run: () => void copyToClipboard(row.id),
          },
          {
            key: 'command',
            icon: rowMenuIcons.command,
            label: t('value.copyCommand'),
            run: () => void copyToClipboard(redisStreamEntryCommand(key, row.raw)),
          },
        ];
        if (!readOnly) {
          actions.push({
            key: 'delete',
            icon: rowMenuIcons.delete,
            label: t('value.deleteRow'),
            divider: true,
            danger: true,
            subject: row.id,
            run: () => removeRow(row),
          });
        }
        return (
          <RowMoreMenu
            label={t('value.more')}
            actions={actions}
            leads={actions.filter((action) => action.key === 'view')}
          />
        );
      },
    }),
    [readOnly, key, t, removeRow, setDetailId],
  );

  function addEntry(
    newId: string,
    fields: { field: string; value: string }[],
    reload: boolean,
  ) {
    void useValueStore
      .getState()
      .write(entryId, { kind: 'streamAdd', key, id: newId, fields }, { reload })
      .then((ok) => {
        if (ok) {
          setAddOpen(false);
        }
      });
  }

  const sectionTabs = () => (
    <div className="value-section-tabs" role="tablist" aria-label={t('stream.sections')}>
      <button
        type="button"
        className={`value-section-tabs__item${section === 'entries' ? ' value-section-tabs__item--on' : ''}`}
        onClick={() => setSection('entries')}
      >
        {t('stream.sectionEntries')}
      </button>
      <button
        type="button"
        className={`value-section-tabs__item${section === 'groups' ? ' value-section-tabs__item--on' : ''}`}
        onClick={() => setSection('groups')}
      >
        {t('stream.sectionGroups')}
      </button>
    </div>
  );

  return section === 'groups' ? (
    <div className="value-collection-wrap">
      {sectionTabs()}
      <StreamGroupsPanel profile={profile} db={db} keyName={key} />
    </div>
  ) : (
    <div className="value-collection-wrap">
      {sectionTabs()}
      <div className="collection">
        <CollectionBar
          filter={
            <ValueFilterBar
              kind="stream"
              filter={appliedFilter}
              total={envelope.meta.length ?? page.entries.length}
              historyScope={`${entryId}|stream`}
              onApply={(next) => {
                setOffset(0);
                setDetailId(null);
                void loadFiltered(entryId, next);
              }}
            />
          }
          matched={filtering ? envelope.matched ?? totalEntries : null}
          total={totalEntries}
          allTotal={envelope.meta.length ?? totalEntries}
          readOnly={readOnly}
          onInsert={readOnly ? undefined : () => setAddOpen(true)}
          paging={paging}
          page={currentPage}
          pageCount={totalPages}
          onPage={goPage}
        />
        <div className="collection__main">
          <CollectionTable
            rows={visibleRows}
            columns={columns}
            getRowId={(row) => row.id}
            selectedId={detailId}
            onSelect={(rowId) => setDetailId((current) => (current === rowId ? null : rowId))}
            actions={rowActions}
            emptyState={
              <div className="module__empty sg-empty">
                <List size={22} aria-hidden="true" />
                <h2 className="module__empty-title">
                  {filtering ? t('stream.entriesNoMatch') : t('stream.entriesEmpty')}
                </h2>
                <p className="module__empty-body">
                  {filtering ? t('stream.entriesNoMatchBody') : t('stream.entriesEmptyBody')}
                </p>
              </div>
            }
            remoteSort={{
              id: sort.id,
              desc: sort.desc,
              onChange: (column, desc) =>
                setSort({ id: column === 'id' ? 'id' : null, desc }),
            }}
          />
          {detailRow != null && detailSubject ? (
            <DecodedScope.Provider value={detailScope}>
              <RowDetail
                profile={detailProfile}
                row={detailSubject}
                metaFields={detailMeta}
                onClose={() => setDetailId(null)}
                onDirtyChange={noop}
                onDetach={() => {
                  void api
                    .openRowWindow(profile.id, db, key, 'stream', detailRow.id, offset)
                    .then(() => setDetailId(null))
                    .catch((error) =>
                      useToastStore.getState().push('error', toIpcError(error).message),
                    );
                }}
                onSave={noop}
              />
            </DecodedScope.Provider>
          ) : null}
        </div>
      </div>

      {!readOnly ? (
        <StreamAddDialog
          open={addOpen}
          keyName={key}
          busy={saving}
          onCancel={() => setAddOpen(false)}
          onSave={(newId, fields, reload) => addEntry(newId, fields, reload)}
        />
      ) : null}
    </div>
  );
}

type JsonParse = { ok: true; value: unknown } | { ok: false; error: string };

function parseJson(text: string): JsonParse {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Fullscreen flag for a row detail pane; Escape leaves it as well as the button. */
function useDetailFullscreen() {
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!full) {
      return;
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setFull(false);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [full]);
  return [full, setFull] as const;
}

/** Top-right toggle shared by the hash and collection detail panes. */
function DetailFullButton({ full, onToggle }: { full: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  return (
    <IconButton label={t(full ? 'value.collapse' : 'value.expand')} onClick={onToggle}>
      {full ? <Shrink size={14} /> : <Expand size={14} />}
    </IconButton>
  );
}

/** Bitmap payloads cross IPC as base64; the grid works on bytes. */
function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function countBits(bytes: Uint8Array): number {
  const TABLE = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];
  let total = 0;
  for (const byte of bytes) {
    total += TABLE[byte & 0x0f] + TABLE[byte >> 4];
  }
  return total;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
