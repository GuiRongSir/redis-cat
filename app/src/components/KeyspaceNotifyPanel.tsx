import { Input } from 'antd';
import {
  AlertTriangle,
  ArrowDownToLine,
  BellRing,
  Bolt,
  Check,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Inbox,
  KeyRound,
  Loader2,
  Pause,
  Play,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { baseName, exportFileName } from '../lib/export';
import { formatTimestamp } from '../lib/history';
import { api, toIpcError } from '../lib/ipc';
import {
  anyEventMatches,
  filterEvents,
  notifyConfigFor,
  notifyConfigProblem,
  notifyJson,
  notifyKind,
  notifySheetRows,
  NOTIFY_VIEW_ALL,
  viewFilter,
  viewNarrowed,
  type NotifyEventRow,
  type NotifySource,
  type NotifyView,
} from '../lib/keyspaceNotify';
import { formatClock } from '../lib/pubsub';
import type {
  ConnectionProfile,
  ConnectionRuntime,
  PubSubDroppedEvent,
  PubSubMessagesEvent,
} from '../lib/types';
import {
  DEFAULT_SOURCES,
  EMPTY_CONFIG,
  EMPTY_EVENTS,
  useKeyspaceNotifyStore,
} from '../store/keyspaceNotify';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { FilterMenu, MenuItem } from './FilterMenu';
import { KeyspaceNotifyFilter } from './KeyspaceNotifyFilter';
import { KeyspaceNotifySettings } from './KeyspaceNotifySettings';
import { Button, IconButton } from './ui';

const MESSAGES_EVENT = 'pubsub://messages';
const DROPPED_EVENT = 'pubsub://dropped';

/** Row identity, fixed so the grid does not rebuild on every keystroke. */
const rowId = (row: NotifyEventRow) => String(row.key);

/** The grid's own row height (`.ct__row`), the tolerance following gives a reader. */
const ROW_HEIGHT = 27;

interface KeyspaceNotifyPanelProps {
  profile: ConnectionProfile;
  runtime: ConnectionRuntime;
}

/**
 * Keyspace notifications for one connection, read as a transcript.
 *
 * Redis publishes each change twice — once on the key's own channel, once on the
 * event's — so a subscription is three decisions rather than one: which side
 * to listen to, which databases, and which events. The keyevent side is named
 * after its event, so a chosen event is an exact channel; the keyspace side is
 * named after the key and can only be taken whole. All three are holds on the
 * wire, and they live behind the gear at the rail's end.
 *
 * The rail's own filter is a different thing wearing the same three lists: it
 * narrows the rows that have already arrived and nothing else, which is why a
 * tick there never re-subscribes. The search box narrows the same reading, and
 * neither of them touches what is heard.
 *
 * The page also has to report the server's own side of the bargain: a server
 * whose `notify-keyspace-events` names no side publishes nothing at all, and one
 * naming `A` alone looks enabled while staying silent. The gate above the grid
 * says which of those it is and, where the setting can be written, offers the
 * one line that fixes it.
 */
export function KeyspaceNotifyPanel({ profile, runtime }: KeyspaceNotifyPanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const readOnly = profile.readOnly;
  const id = profile.id;

  const dbs = useKeyspaceNotifyStore((state) => state.dbs[id] ?? null);
  const sources = useKeyspaceNotifyStore((state) => state.sources[id] ?? DEFAULT_SOURCES);
  const picked = useKeyspaceNotifyStore((state) => state.picked[id] ?? null);
  const listening = useKeyspaceNotifyStore((state) => Boolean(state.listening[id]));
  const config = useKeyspaceNotifyStore((state) => state.configs[id] ?? EMPTY_CONFIG);
  const setListening = useKeyspaceNotifyStore((state) => state.setListening);
  const readConfig = useKeyspaceNotifyStore((state) => state.readConfig);
  const enable = useKeyspaceNotifyStore((state) => state.enable);
  const receive = useKeyspaceNotifyStore((state) => state.receive);
  const goSilent = useKeyspaceNotifyStore((state) => state.goSilent);
  const clearFeed = useKeyspaceNotifyStore((state) => state.clearFeed);

  const [switching, setSwitching] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [query, setQuery] = useState('');
  const [view, setView] = useState<NotifyView>(NOTIFY_VIEW_ALL);
  const [follow, setFollow] = useState(true);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [exporting, setExporting] = useState(false);
  const refreshNonce = useViewRefresh(id, 'notify');

  const bodyRef = useRef<HTMLDivElement>(null);

  // The page never holds the buffer itself: the rows belong to the grid below,
  // and a message that redrew this component would repaint the rail beside it —
  // which a pointer resting on one of its buttons reads as a flicker. The rail
  // asks two questions of the buffer instead, and both are answered as a flag:
  // whether anything arrived, and whether anything survives the view.
  const hasEvents = useKeyspaceNotifyStore((state) => (state.events[id]?.length ?? 0) > 0);
  const hasVisible = useKeyspaceNotifyStore((state) =>
    anyEventMatches(state.events[id] ?? EMPTY_EVENTS, viewFilter(view, query)),
  );

  // Any database answers `CONFIG GET`, so the read stands on the profile's own.
  useEffect(() => {
    void readConfig(id, profile.db);
  }, [id, profile.db, readConfig, refreshNonce]);

  // Backend events, routed to this connection only. The panel stays mounted
  // while hidden, so a scope that is on keeps filling the buffer in the
  // background; a paused one is held off at the door by the store.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void listen<PubSubMessagesEvent>(MESSAGES_EVENT, (event) => {
      if (!disposed && event.payload.id === id) {
        receive(event.payload);
      }
    })
      .then((stop) => {
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [id, receive]);

  // A subscriber socket that died takes the wire with it but not the scope: the
  // databases and sides stay as they were, dimmed, until the switch is thrown.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void listen<PubSubDroppedEvent>(DROPPED_EVENT, (event) => {
      if (disposed || event.payload.id !== id) {
        return;
      }
      goSilent(event.payload);
      pushToast('info', t('notify.dropped'));
    })
      .then((stop) => {
        if (disposed) {
          stop();
        } else {
          unlisten = stop;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [id, goSilent, pushToast, t]);

  const databaseCount = Math.max(1, runtime.mode === 'cluster' ? 1 : runtime.databases);
  const databases = Array.from({ length: databaseCount }, (_, index) => index);

  /** Leaving the bottom is the reader's own doing, so it switches following off. */
  const onLeaveTail = useCallback(() => setFollow(false), []);

  /** Catching up to the bottom is the only thing turning following back on does. */
  function toggleFollow() {
    const next = !follow;
    setFollow(next);
    if (next && bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }

  const toggleExpand = useCallback((key: string) => {
    setExpandedKey((current) => (current === key ? null : key));
  }, []);

  const copy = useCallback((text: string) => {
    void copyToClipboard(text);
  }, []);

  const renderDetail = useCallback((row: NotifyEventRow) => <NotifyDetail row={row} />, []);

  const rowActions = useMemo(
    () => ({
      // The key name is the one thing a row is usually read for; copying it is
      // the one thing a click on the row cannot do.
      //
      // Wide enough for the header word as well as the button: the column is
      // right-aligned with an 8px gutter, so 22px of control plus the gutter
      // leaves `Actions` (the longest word either language uses here) whole.
      // It reads at the same width as the transcript's own actions column.
      size: 56,
      render: (row: NotifyEventRow) => (
        <IconButton
          className="ct__act"
          label={t('notify.copyKey')}
          onClick={() => copy(row.keyName)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      ),
    }),
    [copy, t],
  );

  const detail = useMemo(
    () => ({ expandedId: expandedKey, render: renderDetail }),
    [expandedKey, renderDetail],
  );

  const columns = useMemo<TableColumn<NotifyEventRow>[]>(
    () => [
      {
        id: 'time',
        header: t('notify.colTime'),
        // 12 monospaced glyphs plus the header's sort carets have to fit here,
        // or the milliseconds get chopped off the clock.
        size: 118,
        minSize: 110,
        sortValue: (row) => row.at,
        render: (row) => <span className="ksn-time">{formatClock(row.at)}</span>,
      },
      {
        id: 'source',
        header: t('notify.colSource'),
        size: 104,
        minSize: 88,
        resizable: true,
        sortValue: (row) => row.source,
        render: (row) => (
          <span className="ksn-source">
            {row.source === 'keyspace' ? (
              <KeyRound size={11} aria-hidden="true" />
            ) : (
              <BellRing size={11} aria-hidden="true" />
            )}
            <span className="htext">{t(`notify.source.${row.source}`)}</span>
          </span>
        ),
      },
      {
        id: 'db',
        header: t('notify.colDb'),
        size: 64,
        minSize: 52,
        resizable: true,
        sortValue: (row) => row.db,
        render: (row) => <span className="ksn-db mono">{row.db}</span>,
      },
      {
        id: 'event',
        header: t('notify.colEvent'),
        size: 172,
        minSize: 120,
        resizable: true,
        sortValue: (row) => row.event,
        // The family tints the name rather than taking a column of its own: the
        // event is what the row is read for, and its family is a property of it.
        render: (row) => (
          <span className={`ksn-event ksn-event--${notifyKind(row.event)}`}>{row.event}</span>
        ),
      },
      {
        id: 'key',
        header: t('notify.colKey'),
        minSize: 160,
        resizable: true,
        sortValue: (row) => row.keyName,
        render: (row) => <span className="htext">{row.keyName}</span>,
      },
    ],
    [t],
  );

  /** The switch. Pausing leaves the scope exactly as it was. */
  function onSwitch() {
    const next = !listening;
    setSwitching(true);
    void setListening(id, next)
      .catch((cause: unknown) => {
        pushToast('error', toIpcError(cause).message);
      })
      .finally(() => setSwitching(false));
  }

  const narrowed = Boolean(query.trim());
  /**
   * A dimension narrowed to nothing — on the wire or in the view — keeps no
   * row, and saying so is clearer than a feed that looks merely quiet.
   */
  const emptied =
    view.dbs?.length === 0 ||
    view.picked?.length === 0 ||
    view.sources.length === 0 ||
    dbs?.length === 0 ||
    picked?.length === 0;
  const problem = config.loaded ? notifyConfigProblem(config, sources, picked) : null;
  const flagsShown = config.flags || t('notify.config.none');
  const nextFlags = notifyConfigFor(config.flags, sources, picked);

  function gateText(kind: NonNullable<typeof problem>): string {
    switch (kind) {
      case 'error':
        return t('notify.config.error', { message: config.error ?? '' });
      case 'unknown':
        return t('notify.config.unknown');
      case 'off':
        return t('notify.config.off', { flags: flagsShown });
      case 'classes':
        return t('notify.config.classes', { flags: flagsShown });
      case 'events':
        return t('notify.config.events', { flags: flagsShown });
      case 'keyspace':
        return t('notify.config.keyspace', { flags: flagsShown });
      default:
        return t('notify.config.keyevent', { flags: flagsShown });
    }
  }

  function onEnable() {
    setEnabling(true);
    void enable(id, profile.db)
      .then(() => pushToast('success', t('notify.config.enabled', { flags: nextFlags })))
      .catch((cause: unknown) => {
        pushToast('error', toIpcError(cause).message);
      })
      .finally(() => setEnabling(false));
  }

  /**
   * Write the feed out. What goes is what the reader was looking at — the
   * filtered view — because that is the only answer to what "export" means next
   * to a grid with a filter on. Where it lands is the save panel's answer.
   */
  async function exportEvents(format: 'json' | 'xlsx') {
    if (exporting) {
      return;
    }
    // Read at the click rather than kept in this component: the file holds the
    // view as the reader sees it right now, and holding those rows here would
    // redraw the rail every time a message landed behind it.
    const rows = filterEvents(
      useKeyspaceNotifyStore.getState().events[id] ?? EMPTY_EVENTS,
      viewFilter(view, query),
    );
    if (rows.length === 0) {
      return;
    }
    const labels = {
      header: [
        t('notify.colTime'),
        t('notify.colSource'),
        t('notify.colDb'),
        t('notify.colEvent'),
        t('notify.colKey'),
        t('notify.channel'),
      ],
      source: (source: NotifySource) =>
        source === 'keyspace' ? t('notify.source.keyspace') : t('notify.source.keyevent'),
    };
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'keyspace-events', profile.name),
              filterLabel: t('notify.xlsxFilter'),
              sheetName: t('notify.feed'),
              headers: labels.header,
              rows: notifySheetRows(rows, labels),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json', 'keyspace-events', profile.name),
              filterLabel: t('notify.jsonFilter'),
              text: notifyJson(rows),
            });
      if (saved) {
        pushToast('success', t('notify.exported', { total: rows.length, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="ksn" aria-label={t('notify.title')}>
      <div className="ksn-rail">
        <button
          type="button"
          className={`tool-btn ksn-switch${listening ? ' tool-btn--live' : ' tool-btn--silent'}`}
          aria-pressed={listening}
          aria-label={listening ? t('notify.stop') : t('notify.start')}
          data-tooltip={listening ? t('notify.stop') : t('notify.start')}
          disabled={switching}
          onClick={onSwitch}
        >
          {switching ? (
            <Loader2 size={12} className="spin" aria-hidden="true" />
          ) : listening ? (
            <Pause size={12} aria-hidden="true" />
          ) : (
            <Play size={12} aria-hidden="true" />
          )}
          <span className="tool-btn__label">
            {listening ? t('notify.stop') : t('notify.start')}
          </span>
        </button>

        <button
          type="button"
          className={`tool-btn tool-btn--icon${follow ? ' tool-btn--accent' : ''}`}
          aria-pressed={follow}
          aria-label={t('notify.follow')}
          data-tooltip={t('notify.follow')}
          onClick={toggleFollow}
        >
          <ArrowDownToLine size={12} aria-hidden="true" />
        </button>

        <KeyspaceNotifyFilter
          view={view}
          onChange={setView}
          databases={databases}
          defaultDb={profile.db}
        />

        <span className="ksn-rail__rule" aria-hidden="true" />

        <label className="module__search ksn-search">
          <Search size={13} aria-hidden="true" />
          <Input
            className="input"
            variant="borderless"
            type="text"
            value={query}
            placeholder={t('notify.search')}
            aria-label={t('notify.search')}
            spellCheck={false}
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                setQuery('');
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="module__search-clear"
              aria-label={t('module.clearSearch')}
              data-tooltip={t('module.clearSearch')}
              onClick={() => setQuery('')}
            >
              <X size={11} aria-hidden="true" />
            </button>
          ) : null}
        </label>

        <NotifyCount id={id} />

        <FilterMenu
          label={t('notify.export')}
          current={t('notify.export')}
          icon={<Download size={11} />}
          triggerClassName="filter-btn--ghost"
          disabled={!hasVisible || exporting}
        >
          <MenuItem
            selected={false}
            icon={<FileSpreadsheet size={11} />}
            onSelect={() => void exportEvents('xlsx')}
          >
            {t('notify.exportExcel')}
          </MenuItem>
          <MenuItem
            selected={false}
            icon={<FileJson size={11} />}
            onSelect={() => void exportEvents('json')}
          >
            {t('notify.exportJson')}
          </MenuItem>
        </FilterMenu>

        {confirming ? (
          <span className="module__confirm">
            <button
              type="button"
              className="module__danger"
              onClick={() => {
                setConfirming(false);
                clearFeed(id);
                setExpandedKey(null);
              }}
            >
              <Check size={12} aria-hidden="true" />
              {t('notify.clearConfirm')}
            </button>
            <button type="button" className="module__ghost" onClick={() => setConfirming(false)}>
              {t('common.cancel')}
            </button>
          </span>
        ) : (
          <IconButton
            label={t('notify.clear')}
            disabled={!hasEvents}
            onClick={() => setConfirming(true)}
          >
            <Trash2 size={14} aria-hidden="true" />
          </IconButton>
        )}

        <KeyspaceNotifySettings
          id={id}
          db={profile.db}
          readOnly={readOnly}
          databases={databases}
          defaultDb={profile.db}
        />
      </div>

      {problem ? (
        <div className="ksn-gate">
          <p
            className={`ksn-gate__text${problem === 'error' ? ' ksn-gate__text--error' : ''}`}
          >
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{gateText(problem)}</span>
          </p>
          {!readOnly && config.flags !== null && !config.error ? (
            <>
              <span className="ksn-gate__note mono">
                {t('notify.config.runtime')} · {nextFlags}
              </span>
              <Button
                variant="secondary"
                small
                loading={enabling}
                icon={<Bolt size={12} aria-hidden="true" />}
                onClick={onEnable}
              >
                {t('notify.config.enable')}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}

      <NotifyTranscript
        id={id}
        view={view}
        query={query}
        listening={listening}
        follow={follow}
        emptied={emptied}
        narrowed={narrowed}
        columns={columns}
        detail={detail}
        actions={rowActions}
        bodyRef={bodyRef}
        onExpand={toggleExpand}
        onLeaveTail={onLeaveTail}
      />
    </section>
  );
}

interface NotifyTranscriptProps {
  id: string;
  view: NotifyView;
  query: string;
  listening: boolean;
  follow: boolean;
  /** A dimension narrowed to nothing, so an empty grid is not a quiet one. */
  emptied: boolean;
  narrowed: boolean;
  columns: TableColumn<NotifyEventRow>[];
  detail: { expandedId: string | null; render: (row: NotifyEventRow) => ReactNode };
  actions: { size: number; render: (row: NotifyEventRow) => ReactNode };
  bodyRef: RefObject<HTMLDivElement>;
  onExpand: (key: string) => void;
  onLeaveTail: () => void;
}

/**
 * The transcript, and the only part of the page a message redraws.
 *
 * The buffer is subscribed here rather than by the page, so the rail beside it —
 * the switch, the filter, the search box and the bubbles they show — keeps the
 * same elements while a busy server writes. Everything that changes slowly (the
 * view, the columns, the opened row) arrives as a prop, so an event costs one
 * grid repaint and nothing else.
 */
function NotifyTranscript({
  id,
  view,
  query,
  listening,
  follow,
  emptied,
  narrowed,
  columns,
  detail,
  actions,
  bodyRef,
  onExpand,
  onLeaveTail,
}: NotifyTranscriptProps) {
  const { t } = useTranslation();
  const events = useKeyspaceNotifyStore((state) => state.events[id] ?? EMPTY_EVENTS);
  // The subscription has already narrowed what is on the wire; the filter and
  // the search box narrow what of it is read, and neither of them on the wire.
  // The buffer is oldest-first and is read that way: the transcript runs down
  // the page the way it arrived, so the newest line is the last one.
  const visible = useMemo(
    () => filterEvents(events, viewFilter(view, query)),
    [events, query, view],
  );

  const buffered = useRef(0);
  const followRef = useRef(follow);
  followRef.current = follow;
  // Following pins the window to the tail as well as the scroll offset, so the
  // newest line is drawn in the same commit that appended it.
  const virtual = useMemo(() => ({ rowHeight: ROW_HEIGHT, pinToEnd: follow }), [follow]);

  // Following means holding the bottom. A transcript grows downwards, so what is
  // added lands below whoever is reading further up — their place is kept by not
  // touching the offset, and only the following reader is moved.
  useLayoutEffect(() => {
    const box = bodyRef.current;
    const added = events.length - buffered.current;
    buffered.current = events.length;
    if (box && added > 0 && followRef.current) {
      box.scrollTop = box.scrollHeight;
    }
  }, [visible, events.length, bodyRef]);

  /** Leaving the bottom is the reader's own doing, so it switches following off. */
  function onBodyScroll() {
    const box = bodyRef.current;
    if (box && follow && box.scrollHeight - box.scrollTop - box.clientHeight > ROW_HEIGHT) {
      onLeaveTail();
    }
  }

  return (
    <div className="ksn-grid">
      {visible.length === 0 ? (
        <div className="module__empty ksn-empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">
            {emptied || ((narrowed || viewNarrowed(view)) && events.length > 0)
              ? t('notify.noMatch')
              : listening
                ? t('notify.feedEmpty')
                : t('notify.paused')}
          </p>
        </div>
      ) : (
        <CollectionTable
          rows={visible}
          columns={columns}
          getRowId={rowId}
          selectedId={null}
          onSelect={onExpand}
          detail={detail}
          actions={actions}
          bodyRef={bodyRef}
          onBodyScroll={onBodyScroll}
          virtual={virtual}
        />
      )}
    </div>
  );
}

/** The rail's tally: the one label that has to follow every message. */
function NotifyCount({ id }: { id: string }) {
  const { t } = useTranslation();
  const count = useKeyspaceNotifyStore((state) => state.events[id]?.length ?? 0);
  // A second number, not a second walk: what the ceiling let go is kept with
  // the buffer as it is trimmed, so this selector costs one lookup.
  const dropped = useKeyspaceNotifyStore((state) => state.dropped[id] ?? 0);
  return (
    <span className="ksn-rail__count mono">
      {t('notify.received', { n: count.toLocaleString() })}
      {dropped > 0 ? ` · ${t('notify.trimmed', { n: dropped.toLocaleString() })}` : ''}
    </span>
  );
}

/** Opened row: the channel and the payload the one line could not hold. */
function NotifyDetail({ row }: { row: NotifyEventRow }) {
  const { t, i18n } = useTranslation();
  return (
    <div className="hdetail">
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('notify.key')}</span>
        <span className="hdetail__value mono">{row.keyName}</span>
        <IconButton
          className="ct__act"
          label={t('notify.copyKey')}
          onClick={() => void copyToClipboard(row.keyName)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('notify.event')}</span>
        <span className="hdetail__value mono">{row.event}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('notify.kindLabel')}</span>
        <span className="hdetail__value">{t(`notify.kind.${notifyKind(row.event)}`)}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('notify.colSource')}</span>
        <span className="hdetail__value">{t(`notify.source.${row.source}`)}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('notify.colDb')}</span>
        <span className="hdetail__value mono">{row.db}</span>
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('notify.channel')}</span>
        <span className="hdetail__value mono">{row.channel}</span>
        <IconButton
          className="ct__act"
          label={t('notify.copyChannel')}
          onClick={() => void copyToClipboard(row.channel)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('notify.colTime')}</span>
        <span className="hdetail__value mono">{formatTimestamp(row.at, i18n.language)}</span>
      </div>
    </div>
  );
}
