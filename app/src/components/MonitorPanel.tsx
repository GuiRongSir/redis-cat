import {
  AlertTriangle,
  ArrowDownToLine,
  Check,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Loader2,
  Pause,
  Play,
  Search,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { Input } from 'antd';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { baseName, exportFileName } from '../lib/export';
import { api, toIpcError } from '../lib/ipc';
import {
  BUFFER_LIMIT,
  distinctCommands,
  formatClock,
  formatGap,
  toggleCommand,
  lineText,
  measureRows,
  MONITOR_LIMIT_MAX,
  monitorNdjson,
  monitorSheetRows,
  visibleRows,
  type MonitorRow,
} from '../lib/monitor';
import { useVirtualRows } from '../lib/useVirtualRows';
import type { ConnectionProfile, MonitorDroppedEvent } from '../lib/types';
import { EMPTY_ROWS, useMonitorStore } from '../store/monitor';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { FeedLimitSetting } from './FeedLimitSetting';
import { FilterMenu, MenuDivider, MenuItem, MenuScroll } from './FilterMenu';
import { IconButton } from './ui';

const DROPPED_EVENT = 'monitor://dropped';

/** Fixed so the windowing math stays exact and a column of rows can be scanned. */
const ROW_HEIGHT = 30;
const OVERSCAN = 8;

interface MonitorPanelProps {
  profile: ConnectionProfile;
}

/**
 * The server's command stream, read live. One page, three bands: the controls,
 * a line of state when there is something to say, and the transcript.
 *
 * `MONITOR` is the one view in this app that costs the server real work, so
 * starting it is a two-step arm rather than a click — the warning rides on the
 * button that carries out the action instead of sitting above it as copy.
 *
 * The page never holds the lines. The buffer belongs to the transcript below,
 * which draws its own window of them and answers the rail's two questions —
 * whether anything arrived, and whether anything survives the filter — as
 * flags. A burst therefore repaints that window and its own tally, and leaves
 * the controls beside it exactly as they were.
 */
export function MonitorPanel({ profile }: MonitorPanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const id = profile.id;

  const [query, setQuery] = useState('');
  const [commands, setCommands] = useState<string[]>([]);
  const [follow, setFollow] = useState(true);

  // Applying or clearing the command filter changes the list's height under
  // the reader. Landing on the tail keeps the newest surviving lines on screen
  // instead of leaving the viewport scrolled past a now-shorter list.
  useLayoutEffect(() => {
    setFollow(true);
  }, [commands]);
  const [arming, setArming] = useState(false);
  const [confirming, setConfirming] = useState<'none' | 'clear'>('none');
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const refreshNonce = useViewRefresh(id, 'monitor');

  const running = useMonitorStore((state) => Boolean(state.feeds[id]?.running));
  const paused = useMonitorStore((state) => Boolean(state.feeds[id]?.paused));
  const reason = useMonitorStore((state) => state.feeds[id]?.reason ?? null);
  const error = useMonitorStore((state) => state.feeds[id]?.error ?? null);
  const hasRows = useMonitorStore((state) => (state.feeds[id]?.rows.length ?? 0) > 0);
  // Two answers rather than the rows themselves: a selector that returned the
  // buffer would redraw every button on the rail once per arriving batch. The
  // measurement it reads is the one the transcript draws with, so this costs a
  // lookup on a buffer already measured this frame.
  const hasVisible = useMonitorStore(
    (state) => measureRows(state.feeds[id]?.rows ?? EMPTY_ROWS, query, commands).count > 0,
  );
  const limit = useMonitorStore((state) => state.limits[id] ?? BUFFER_LIMIT);
  const start = useMonitorStore((state) => state.start);
  const pause = useMonitorStore((state) => state.pause);
  const resume = useMonitorStore((state) => state.resume);
  const stop = useMonitorStore((state) => state.stop);
  const sync = useMonitorStore((state) => state.sync);
  const goFrozen = useMonitorStore((state) => state.goFrozen);
  const clear = useMonitorStore((state) => state.clear);
  const setLimit = useMonitorStore((state) => state.setLimit);

  // The socket outlives this component, so what it is doing is asked of the
  // backend rather than remembered. The pushed lines themselves arrive on a
  // channel the store owns, so they keep landing while the page is hidden.
  useEffect(() => {
    void sync(id).catch((cause: unknown) => {
      pushToast('error', toIpcError(cause).message);
    });
  }, [id, sync, refreshNonce, pushToast]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void listen<MonitorDroppedEvent>(DROPPED_EVENT, (event) => {
      if (!disposed && event.payload.id === id) {
        goFrozen(event.payload);
      }
    })
      .then((stopListening) => {
        if (disposed) {
          stopListening();
        } else {
          unlisten = stopListening;
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [id, goFrozen]);

  /** One tick in the command filter: a tick keeps that command, none keep all. */
  function pickCommand(command: string) {
    setCommands((current) => toggleCommand(current, command));
  }

  async function run(action: () => Promise<void>) {
    if (busy) {
      return;
    }
    setBusy(true);
    try {
      await action();
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setBusy(false);
    }
  }

  /** The armed button is the warning: it says what the click costs, on the click. */
  function onArmStart() {
    setArming(false);
    void run(() => start(id));
  }

  function onTogglePause() {
    void run(() => (paused ? resume(id) : pause(id)));
  }

  /**
   * Write out what the reader was looking at — the filtered view, not the
   * buffer behind it — because that is the only answer to what "export" means
   * beside a grid with a filter on. Where it lands is the save panel's answer.
   *
   * The rows are read at the click: keeping them here would redraw the rail
   * every time a batch landed behind it.
   */
  async function exportFeed(format: 'ndjson' | 'xlsx') {
    if (exporting) {
      return;
    }
    const rows = visibleRows(
      useMonitorStore.getState().feeds[id]?.rows ?? EMPTY_ROWS,
      query,
      commands,
    );
    if (rows.length === 0) {
      return;
    }
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'monitor', profile.name),
              filterLabel: t('monitor.xlsxFilter'),
              sheetName: t('monitor.feed'),
              headers: [
                t('monitor.colTime'),
                t('monitor.colGap'),
                t('monitor.colDb'),
                t('monitor.colClient'),
                t('monitor.colCommand'),
                t('monitor.colArgs'),
              ],
              rows: monitorSheetRows(rows),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'ndjson', 'monitor', profile.name),
              filterLabel: t('monitor.ndjsonFilter'),
              text: monitorNdjson(rows),
            });
      if (saved) {
        pushToast('success', t('monitor.exported', { total: rows.length, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="monitor" aria-label={t('monitor.title')}>
      <div className="mon-rail">
        {arming ? (
          <span className="module__confirm">
            <button
              type="button"
              className="module__danger"
              disabled={busy}
              onClick={onArmStart}
            >
              <AlertTriangle size={12} aria-hidden="true" />
              {t('monitor.arm')}
            </button>
            <button type="button" className="module__ghost" onClick={() => setArming(false)}>
              {t('common.cancel')}
            </button>
          </span>
        ) : running ? (
          <button
            type="button"
            className="tool-btn tool-btn--live"
            disabled={busy}
            aria-label={t('monitor.stop')}
            data-tooltip={t('monitor.stop')}
            onClick={() => void run(() => stop(id))}
          >
            <Pause size={12} aria-hidden="true" />
            <span className="tool-btn__label">{t('monitor.stop')}</span>
          </button>
        ) : (
          <button
            type="button"
            className="tool-btn tool-btn--silent"
            disabled={busy}
            aria-label={t('monitor.start')}
            data-tooltip={t('monitor.start')}
            onClick={() => setArming(true)}
          >
            {busy ? (
              <Loader2 size={12} className="spin" aria-hidden="true" />
            ) : (
              <Play size={12} aria-hidden="true" />
            )}
            <span className="tool-btn__label">{t('monitor.start')}</span>
          </button>
        )}
        <button
          type="button"
          className={`tool-btn${paused ? ' tool-btn--on' : ''}`}
          disabled={!running || busy}
          aria-pressed={paused}
          aria-label={paused ? t('monitor.resume') : t('monitor.pause')}
          data-tooltip={paused ? t('monitor.resume') : t('monitor.pause')}
          onClick={onTogglePause}
        >
          {paused ? (
            <Play size={12} aria-hidden="true" />
          ) : (
            <Pause size={12} aria-hidden="true" />
          )}
          <span className="tool-btn__label">
            {paused ? t('monitor.resume') : t('monitor.pause')}
          </span>
        </button>
        <button
          type="button"
          className={`tool-btn tool-btn--icon${follow ? ' tool-btn--accent' : ''}`}
          aria-pressed={follow}
          aria-label={t('monitor.follow')}
          data-tooltip={t('monitor.follow')}
          onClick={() => setFollow((on) => !on)}
        >
          <ArrowDownToLine size={12} aria-hidden="true" />
        </button>
        <FilterMenu
          label={t('monitor.commands')}
          current={
            commands.length === 0
              ? t('monitor.allCommands')
              : t('monitor.commandCount', { n: commands.length })
          }
          icon={<Terminal size={11} />}
          triggerClassName="mon-commands"
          dirty={commands.length > 0}
          disabled={!hasRows}
        >
          {commands.length > 0 ? (
            <>
              <MenuItem selected={false} icon={<X size={11} />} onSelect={() => setCommands([])}>
                {t('monitor.clearCommands')}
              </MenuItem>
              <MenuDivider />
            </>
          ) : null}
          <MonitorCommands id={id} selected={commands} onToggle={pickCommand} />
        </FilterMenu>
        <label className="module__search mon-search">
          <Search size={13} aria-hidden="true" />
          <Input
            className="input"
            variant="borderless"
            type="text"
            value={query}
            placeholder={t('monitor.search')}
            aria-label={t('monitor.search')}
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
        {running ? (
          <span
            className="mon-warn"
            data-tooltip={t('monitor.loadWarning')}
            role="img"
            aria-label={t('monitor.loadWarning')}
          >
            <AlertTriangle size={12} aria-hidden="true" />
          </span>
        ) : null}
        <MonitorCount id={id} query={query} commands={commands} />
        <FilterMenu
          label={t('monitor.export')}
          current={t('monitor.export')}
          icon={<Download size={11} />}
          triggerClassName="filter-btn--ghost"
          disabled={!hasVisible || exporting}
        >
          <MenuItem
            selected={false}
            icon={<FileSpreadsheet size={11} />}
            onSelect={() => void exportFeed('xlsx')}
          >
            {t('monitor.exportExcel')}
          </MenuItem>
          <MenuItem
            selected={false}
            icon={<FileJson size={11} />}
            onSelect={() => void exportFeed('ndjson')}
          >
            {t('monitor.exportNdjson')}
          </MenuItem>
        </FilterMenu>
        {confirming === 'clear' ? (
          <span className="module__confirm">
            <button
              type="button"
              className="module__danger"
              onClick={() => {
                setConfirming('none');
                clear(id);
              }}
            >
              <Check size={12} aria-hidden="true" />
              {t('monitor.clearConfirm')}
            </button>
            <button type="button" className="module__ghost" onClick={() => setConfirming('none')}>
              {t('common.cancel')}
            </button>
          </span>
        ) : (
          <IconButton
            label={t('monitor.clear')}
            disabled={!hasRows}
            onClick={() => setConfirming('clear')}
          >
            <Trash2 size={14} aria-hidden="true" />
          </IconButton>
        )}
        <FeedLimitSetting
          title={t('monitor.settings')}
          keepLabel={t('monitor.limitKeep')}
          unitLabel={t('monitor.limitUnit')}
          hint={t('monitor.limitHint', { max: MONITOR_LIMIT_MAX.toLocaleString() })}
          limit={limit}
          max={MONITOR_LIMIT_MAX}
          onChange={(next) => setLimit(id, next)}
          modified={limit !== BUFFER_LIMIT}
        />
      </div>

      {error ? <p className="mon-note mon-note--error">{error.message}</p> : null}
      {!error && reason ? <p className="mon-note">{t('monitor.stopped')}</p> : null}

      <MonitorTranscript
        id={id}
        query={query}
        commands={commands}
        follow={follow}
        running={running}
        paused={paused}
        onLeaveTail={() => setFollow(false)}
      />
    </section>
  );
}

/**
 * The commands the filter offers, counted once when the menu is opened.
 *
 * The buffer may hold a hundred thousand lines, and counting them is a walk of
 * the whole buffer. Following the feed while the menu is open would make that
 * walk happen every frame — the one thing on this page that would cost as much
 * at rest as it does in use, for a list the reader is reading rather than
 * watching. The list is therefore read off the buffer at the moment it opens:
 * a command the server says next is offered the next time it is asked for.
 */
function MonitorCommands({
  id,
  selected,
  onToggle,
}: {
  id: string;
  selected: string[];
  onToggle: (command: string) => void;
}) {
  const [offered] = useState(() =>
    distinctCommands(useMonitorStore.getState().feeds[id]?.rows ?? EMPTY_ROWS),
  );

  return (
    <MenuScroll>
      {offered.map((command) => (
        <MenuItem
          key={command}
          selected={selected.includes(command)}
          checkbox
          onSelect={() => onToggle(command)}
        >
          {command}
        </MenuItem>
      ))}
    </MenuScroll>
  );
}

/** The rail's tally: the one label that has to follow every arriving batch. */
function MonitorCount({
  id,
  query,
  commands,
}: {
  id: string;
  query: string;
  commands: string[];
}) {
  const { t } = useTranslation();
  const count = useMonitorStore(
    (state) => measureRows(state.feeds[id]?.rows ?? EMPTY_ROWS, query, commands).count,
  );
  const dropped = useMonitorStore((state) => state.feeds[id]?.dropped ?? 0);
  return (
    <span className="mon-tools__count mono">
      {t('monitor.lines', { n: count.toLocaleString() })}
      {dropped > 0 ? ` · ${t('monitor.dropped', { n: dropped.toLocaleString() })}` : ''}
    </span>
  );
}

interface MonitorTranscriptProps {
  id: string;
  query: string;
  commands: string[];
  follow: boolean;
  running: boolean;
  paused: boolean;
  onLeaveTail: () => void;
}

/**
 * The transcript, and the only part of the page a batch redraws.
 *
 * The buffer is subscribed here rather than by the page, so the rail beside it —
 * the arm button, the filter, the search box and the tally — keeps the same
 * elements while a busy server writes. Everything that changes slowly arrives
 * as a prop, so a batch costs one windowed repaint and nothing else.
 *
 * The rows are windowed by hand rather than handed to the shared grid: a
 * hundred thousand lines would be a DOM no table built for a page of one
 * hundred rows is willing to hold, and only the slice on screen is ever drawn.
 */
function MonitorTranscript({
  id,
  query,
  commands,
  follow,
  running,
  paused,
  onLeaveTail,
}: MonitorTranscriptProps) {
  const { t } = useTranslation();
  const rows = useMonitorStore((state) => state.feeds[id]?.rows ?? EMPTY_ROWS);
  // The same measurement the rail's tally reads: one walk of the buffer per
  // revision, however many parts of the page ask what it keeps.
  const visible = useMemo(
    () => measureRows(rows, query, commands).visible,
    [rows, query, commands],
  );
  const { scrollRef, window } = useVirtualRows({
    count: visible.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN,
    pinToEnd: follow,
  });

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(follow);
  followRef.current = follow;
  /** A remount (another page was up, now this one is) asks for a fresh tail. */
  const [mountTick, setMountTick] = useState(0);

  // Rows are handed to the same element the windowing hook measures, so one
  // node answers to both.
  const attachScroll = useCallback(
    (node: HTMLDivElement | null) => {
      bodyRef.current = node;
      scrollRef(node);
      if (node) {
        setMountTick((tick) => tick + 1);
      }
    },
    [scrollRef],
  );

  /** Put the newest line on screen — the only thing "following" ever does. */
  const stickToEnd = useCallback(() => {
    const box = bodyRef.current;
    if (box && followRef.current) {
      box.scrollTop = box.scrollHeight;
    }
  }, []);

  // New lines land at the bottom, well past where a follower is looking, so
  // following means moving the scroll with them. A reader who scrolled back
  // into the transcript keeps their place until they ask to be brought back.
  // `mountTick` covers the case where the whole transcript is built off screen:
  // a ref attached in the same commit is not yet readable from this effect.
  useLayoutEffect(() => {
    stickToEnd();
  }, [visible, follow, mountTick, stickToEnd]);

  // Another page was up while the lines arrived, so the box had no height to
  // scroll: the tail is reached on the first measurement after it is shown again.
  useEffect(() => {
    const box = bodyRef.current;
    if (!box) {
      return;
    }
    const observer = new ResizeObserver(stickToEnd);
    observer.observe(box);
    return () => observer.disconnect();
  }, [mountTick, stickToEnd]);

  // Scrolling away from the tail is what turns following off, so the button and
  // the view never disagree about whether the newest line is on screen.
  function onBodyScroll() {
    const box = bodyRef.current;
    if (!box || !follow) {
      return;
    }
    if (box.scrollHeight - box.scrollTop - box.clientHeight > ROW_HEIGHT) {
      onLeaveTail();
    }
  }

  const copy = useCallback((row: MonitorRow) => {
    void copyToClipboard(lineText(row));
  }, []);

  const slice = visible.slice(window.startIndex, window.endIndex);

  /**
   * One command, one line, read the way the server wrote it: its clock, the
   * database and peer it came from, then the call itself — command and operands
   * both in the quotes `redis-cli monitor` prints, which is the only thing that
   * tells one operand with a space in it from two operands. A row never wraps —
   * two lines would read as two commands — so a long payload is cut and the
   * whole of it handed to the tooltip layer.
   */
  function renderRow(row: MonitorRow) {
    return (
      <div className={`mon-row${paused ? ' mon-row--held' : ''}`} key={row.key} role="listitem">
        <span className="mon-row__clock">{formatClock(row.atUs)}</span>
        <span className="mon-row__peer">{`[${row.db} ${row.client}]`}</span>
        <span className="mon-row__text" data-tooltip-when-clipped="">
          <span className="mon-row__cmd">{`"${row.command}"`}</span>
          {row.argsQuoted ? (
            <span className="mon-row__args">{` ${row.argsQuoted}`}</span>
          ) : null}
        </span>
        <span className="mon-row__gap">{formatGap(row.gapUs)}</span>
        <IconButton
          className="mon-row__copy"
          label={t('monitor.copyCommand')}
          onClick={() => copy(row)}
        >
          <Copy size={11} aria-hidden="true" />
        </IconButton>
      </div>
    );
  }

  return (
    <div className="mon-grid">
      {visible.length === 0 ? (
        <p className="mon-empty">
          {query.trim() || commands.length > 0
            ? t('monitor.noMatch')
            : running
              ? t('monitor.waiting')
              : t('monitor.feedEmpty')}
        </p>
      ) : (
        <div className="mon-scroll" ref={attachScroll} role="list" onScroll={onBodyScroll}>
          <div className="tree-spacer" style={{ height: window.padTop }} aria-hidden="true" />
          {slice.map(renderRow)}
          <div className="tree-spacer" style={{ height: window.padBottom }} aria-hidden="true" />
        </div>
      )}
    </div>
  );
}