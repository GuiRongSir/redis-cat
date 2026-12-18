import {
  Activity,
  ArrowDownToLine,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Hash,
  Inbox,
  ListChecks,
  Loader2,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCw,
  Search,
  Send,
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
  type FormEvent,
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
  anyMessageMatches,
  filterFeed,
  filterSubscriptions,
  firstLine,
  formatClock,
  isMultiLine,
  messageJson,
  messageSheetRows,
  takePage,
  type FeedRow,
} from '../lib/pubsub';
import type {
  ConnectionProfile,
  PubSubDroppedEvent,
  PubSubMessagesEvent,
  PubSubSubscription,
} from '../lib/types';
import {
  EMPTY_ROWS,
  EMPTY_SUBSCRIPTIONS,
  MESSAGE_LIMIT,
  MESSAGE_LIMIT_MAX,
  sameSubscription,
  usePubSubStore,
} from '../store/pubsub';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { FeedLimitSetting } from './FeedLimitSetting';
import { FilterMenu, MenuDivider, MenuItem, MenuScroll, MenuSection } from './FilterMenu';
import { Button, IconButton } from './ui';

const MESSAGES_EVENT = 'pubsub://messages';
const DROPPED_EVENT = 'pubsub://dropped';

/** Row identity, fixed so the grid does not rebuild on every keystroke. */
const rowId = (row: FeedRow) => String(row.key);

/** The grid's own row height (`.ct__row`), the tolerance following gives a reader. */
const ROW_HEIGHT = 27;

interface PubSubPanelProps {
  profile: ConnectionProfile;
}

/**
 * Live publish/subscribe for one connection, laid out the way the operation
 * history is: one head line carrying both what this client holds and what can be
 * done to the transcript, the records themselves in the shared grid, and one
 * line at the bottom for sending. The two halves of that line are held apart by
 * a rule, because they answer to different things — the channels on the left,
 * the messages on the right. The held channels live behind the line's own
 * trigger rather than spread along it, since a client may hold sixty-four of
 * them and the head has one height.
 *
 * The rail remembers channels; the wire only carries them while the switch is
 * on, and it starts off. A list is therefore never lost by stopping, and adding
 * a channel throws the switch itself — writing one down means wanting to hear it.
 *
 * The feed is a transcript rather than a chat window, so it reads oldest first
 * and the newest line is the last one. Following is the default and the reader
 * decides when to stop it: scrolling away from the bottom hands the transcript
 * back to them, and the switch on the tool row is what brings the newest line
 * back into view.
 */
export function PubSubPanel({ profile }: PubSubPanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const readOnly = profile.readOnly;
  const id = profile.id;

  const channels = usePubSubStore((state) => state.wanted[id] ?? EMPTY_SUBSCRIPTIONS);
  const listening = usePubSubStore((state) => Boolean(state.listening[id]));
  const overview = usePubSubStore((state) => state.overviews[id]);
  const hold = usePubSubStore((state) => state.hold);
  const release = usePubSubStore((state) => state.release);
  const startOrStop = usePubSubStore((state) => state.setListening);
  const sync = usePubSubStore((state) => state.sync);
  const publish = usePubSubStore((state) => state.publish);
  const loadOverview = usePubSubStore((state) => state.loadOverview);
  const receive = usePubSubStore((state) => state.receive);
  const goSilent = usePubSubStore((state) => state.goSilent);
  const removeRows = usePubSubStore((state) => state.removeRows);
  const clearFeed = usePubSubStore((state) => state.clearFeed);

  const [switching, setSwitching] = useState(false);
  const [channel, setChannel] = useState('');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const [batchMode, setBatchMode] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'none' | 'clear' | 'batch'>('none');
  const [exporting, setExporting] = useState(false);
  const refreshNonce = useViewRefresh(id, 'pubsub');

  const bodyRef = useRef<HTMLDivElement>(null);

  // The page never holds the buffer itself: the rows belong to the grid below,
  // and a message that redrew this component would repaint the rail beside it —
  // which a pointer resting on one of its buttons reads as a flicker. The rail
  // asks two questions of the buffer instead, and both are answered as a flag:
  // whether anything arrived, and whether anything survives the search.
  const hasRows = usePubSubStore((state) => (state.messages[id]?.length ?? 0) > 0);
  const hasVisible = usePubSubStore((state) =>
    anyMessageMatches(state.messages[id] ?? EMPTY_ROWS, query),
  );
  const limit = usePubSubStore((state) => state.limits[id] ?? MESSAGE_LIMIT);
  const setLimit = usePubSubStore((state) => state.setLimit);

  const reload = useCallback(async () => {
    try {
      await sync(id);
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
    void loadOverview(id);
  }, [id, sync, loadOverview, pushToast]);

  useEffect(() => {
    void reload();
  }, [reload, refreshNonce]);

  // Backend events, routed to this connection only. The panel stays mounted
  // while hidden, so a subscribed channel keeps filling the feed in the
  // background; a stopped one is held off at the door.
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

  // A subscriber socket that died takes the wire with it but not the rail: the
  // channels stay listed, dimmed, until the switch is thrown again.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void listen<PubSubDroppedEvent>(DROPPED_EVENT, (event) => {
      if (disposed || event.payload.id !== id) {
        return;
      }
      goSilent(event.payload);
      pushToast('info', t('pubsub.dropped'));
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

  // The grid rebuilds its cells whenever a column or a slot function changes
  // identity, so everything it is handed is pinned here.
  const toggleExpand = useCallback((key: string) => {
    setExpandedKey((current) => (current === key ? null : key));
  }, []);

  const copy = useCallback(
    (text: string) => {
      void copyToClipboard(text);
    },
    [],
  );

  const dropRows = useCallback(
    (keys: string[]) => {
      setExpandedKey((current) => (current && keys.includes(current) ? null : current));
      setChecked((current) => current.filter((key) => !keys.includes(key)));
      removeRows(id, keys);
    },
    [id, removeRows],
  );

  const renderDetail = useCallback((row: FeedRow) => <MessageDetail row={row} />, []);

  const rowActions = useMemo(
    () => ({
      // Copy is the one thing a click on the row cannot do; the row's own
      // removal sits beside it because a transcript is edited by deletion.
      size: 56,
      render: (row: FeedRow) => (
        <>
          <IconButton
            className="ct__act"
            label={t('pubsub.copyMessage')}
            onClick={() => copy(row.payload)}
          >
            <Copy size={12} aria-hidden="true" />
          </IconButton>
          <IconButton
            className="ct__act ct__act--danger"
            label={t('pubsub.deleteRow')}
            onClick={() => dropRows([rowId(row)])}
          >
            <Trash2 size={12} aria-hidden="true" />
          </IconButton>
        </>
      ),
    }),
    [copy, dropRows, t],
  );

  const selection = useMemo(
    () => (batchMode ? { checked, onChange: setChecked } : undefined),
    [batchMode, checked],
  );
  const detail = useMemo(
    () => ({ expandedId: expandedKey, render: renderDetail }),
    [expandedKey, renderDetail],
  );

  const columns = useMemo<TableColumn<FeedRow>[]>(
    () => [
      {
        id: 'time',
        header: t('pubsub.colTime'),
        // 12 monospaced glyphs plus the header's sort carets have to fit here,
        // or the milliseconds get chopped off the clock.
        size: 118,
        minSize: 110,
        sortValue: (row) => row.at,
        render: (row) => <span className="ps-time">{formatClock(row.at)}</span>,
      },
      {
        id: 'channel',
        header: t('pubsub.colChannel'),
        size: 196,
        minSize: 110,
        resizable: true,
        sortValue: (row) => row.channel,
        // A message matched by a glob is the one case where the channel named
        // here is not the subscription held: the pip says which it was.
        render: (row) => (
          <span className="ps-channel">
            <span className="htext">{row.channel}</span>
            {row.fromPattern ? (
              <span
                className="ps-channel__hit"
                role="img"
                aria-label={t('pubsub.matched')}
                data-tooltip={t('pubsub.matched')}
              />
            ) : null}
          </span>
        ),
      },
      {
        id: 'payload',
        header: t('pubsub.colMessage'),
        minSize: 160,
        resizable: true,
        // One line per row, the first of the payload: a grid of transcripts is
        // scanned, and what will not fit is opened rather than shrunk.
        render: (row) => (
          <span className="ps-payload">
            <span className="htext">{firstLine(row.payload)}</span>
            {isMultiLine(row.payload) ? (
              <span
                className="ps-payload__more"
                role="img"
                aria-label={t('pubsub.multiLine')}
                data-tooltip={t('pubsub.multiLine')}
              >
                ⋯
              </span>
            ) : null}
          </span>
        ),
      },
    ],
    [t],
  );

  const nothingChecked = checked.length === 0;

  /** The ticked rows as the buffer holds them now — read at the click, never
   *  kept here, or the rail would repaint on every message behind it. */
  function checkedRowsNow(): FeedRow[] {
    const rows = filterFeed(usePubSubStore.getState().messages[id] ?? EMPTY_ROWS, query);
    return rows.filter((row) => checked.includes(rowId(row)));
  }

  /**
   * Remember a channel and hear it. Adding one is asking to receive it, so the
   * switch comes with it rather than being left to throw by hand — a row that
   * sits dimmed after a click would read as broken, not as held.
   */
  function remember(subscription: PubSubSubscription) {
    return hold(id, subscription).then(() => {
      if (!listening) {
        return startOrStop(id, true);
      }
    });
  }

  /**
   * Hold a channel onto the rail, throwing the switch along with it. The refusal
   * is reported and then handed back, so the menu can leave the name typed for
   * another try rather than swallowing it.
   */
  function addSubscription(subscription: PubSubSubscription) {
    return remember(subscription).catch((cause: unknown) => {
      pushToast('error', toIpcError(cause).message);
      throw cause;
    });
  }

  function onDrop(subscription: PubSubSubscription) {
    void release(id, subscription).catch((cause: unknown) => {
      pushToast('error', toIpcError(cause).message);
    });
  }

  function onWatch(name: string) {
    void remember({ name, pattern: false }).catch((cause: unknown) => {
      pushToast('error', toIpcError(cause).message);
    });
  }

  /**
   * Throw the master switch. Stopping releases every channel on the wire and
   * keeps the rail, so this is a pause the server can see rather than a way to
   * lose a list — which is why it asks for no confirmation.
   */
  function onSwitch() {
    const next = !listening;
    setSwitching(true);
    void startOrStop(id, next)
      .catch((cause: unknown) => {
        pushToast('error', toIpcError(cause).message);
      })
      .finally(() => setSwitching(false));
  }

  /**
   * Send, creating the channel on the way if this client has never heard of it.
   * Redis gives a channel no existence of its own — a publish to nowhere is
   * simply delivered to nobody — so "the channel does not exist" can only mean
   * "it is not in the list", and writing it into the list is what creating it
   * means here. The switch is left alone: speaking to a channel is not asking
   * to hear it. A channel that could not be added still gets its message, and
   * the refusal is what gets reported.
   */
  async function onPublish(event: FormEvent) {
    event.preventDefault();
    const target = channel.trim();
    if (!target || sending) {
      return;
    }
    setSending(true);
    const wanted = { name: target, pattern: false };
    let refusal: string | null = null;
    if (!channels.some((item) => sameSubscription(item, wanted))) {
      try {
        await hold(id, wanted);
      } catch (cause: unknown) {
        refusal = toIpcError(cause).message;
      }
    }
    try {
      const receivers = await publish(id, target, body);
      setBody('');
      pushToast(
        refusal ? 'error' : 'success',
        refusal ?? t('pubsub.published', { receivers: receivers.toLocaleString() }),
      );
    } catch (cause: unknown) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setSending(false);
    }
  }

  function toggleBatchMode() {
    if (batchMode) {
      setChecked([]);
    }
    setBatchMode(!batchMode);
  }

  function copyMessages() {
    const rows = checkedRowsNow();
    if (rows.length === 0) {
      return;
    }
    void copyToClipboard(rows.map((row) => row.payload).join('\n'));
  }

  /**
   * Write the feed out. What goes is what the reader was looking at — the
   * ticked rows when any are ticked, the filtered view otherwise — because that
   * is the only answer to what "export" means next to a grid with a filter on.
   * Where it lands is the save panel's answer, never ours.
   */
  async function exportMessages(format: 'json' | 'xlsx') {
    const ticked = batchMode ? checkedRowsNow() : [];
    const rows =
      ticked.length > 0
        ? ticked
        : filterFeed(usePubSubStore.getState().messages[id] ?? EMPTY_ROWS, query);
    if (rows.length === 0 || exporting) {
      return;
    }
    const labels = {
      header: [
        t('pubsub.colTime'),
        t('pubsub.colChannel'),
        t('pubsub.source'),
        t('pubsub.colMessage'),
      ],
      source: (fromPattern: boolean) =>
        fromPattern ? t('pubsub.matchedByPattern') : t('pubsub.matchedByChannel'),
    };
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'messages', profile.name),
              filterLabel: t('pubsub.xlsxFilter'),
              sheetName: t('pubsub.feed'),
              headers: labels.header,
              rows: messageSheetRows(rows, labels),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json', 'messages', profile.name),
              filterLabel: t('pubsub.jsonFilter'),
              text: messageJson(rows),
            });
      if (saved) {
        pushToast('success', t('pubsub.exported', { total: rows.length, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  const held = (name: string) =>
    channels.some((item) => sameSubscription(item, { name, pattern: false }));

  return (
    <section className="pubsub" aria-label={t('pubsub.title')}>
      <div className="ps-rail">
        <button
          type="button"
          className={`tool-btn ps-switch${listening ? ' tool-btn--live' : ' tool-btn--silent'}`}
          aria-pressed={listening}
          aria-label={listening ? t('pubsub.stopAll') : t('pubsub.startAll')}
          data-tooltip={listening ? t('pubsub.stopAll') : t('pubsub.startAll')}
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
            {listening ? t('pubsub.stopAll') : t('pubsub.startAll')}
          </span>
        </button>
        <button
          type="button"
          className={`tool-btn tool-btn--icon${follow ? ' tool-btn--accent' : ''}`}
          aria-pressed={follow}
          aria-label={t('pubsub.follow')}
          data-tooltip={t('pubsub.follow')}
          onClick={toggleFollow}
        >
          <ArrowDownToLine size={12} aria-hidden="true" />
        </button>

        <div className="ps-channels">
          <FilterMenu
            label={t('pubsub.subscriptions')}
            current={
              channels.length === 0
                ? t('pubsub.subscriptions')
                : t('pubsub.subCount', { n: channels.length })
            }
            icon={<Radio size={11} />}
            triggerClassName="ps-sub"
          >
            <SubscriptionList
              subscriptions={channels}
              listening={listening}
              onDrop={onDrop}
              onAdd={addSubscription}
            />
          </FilterMenu>
          <FilterMenu
            label={t('pubsub.active')}
            current={t('pubsub.active')}
            icon={<Activity size={11} />}
            triggerClassName="ps-active"
          >
            <MenuSection
              label={t('pubsub.patternCount', { total: overview?.data?.patterns ?? 0 })}
            />
            {overview?.loading && !overview.data ? (
              <p className="ps-menu__state">
                <Loader2 size={13} className="spin" aria-hidden="true" />
              </p>
            ) : overview?.error ? (
              <p className="ps-menu__state ps-menu__state--error">{overview.error.message}</p>
            ) : !overview?.data || overview.data.channels.length === 0 ? (
              <p className="ps-menu__state">{t('pubsub.noChannels')}</p>
            ) : (
              <MenuScroll>
                {overview.data.channels.map((stat) => (
                  <MenuItem
                    key={stat.channel}
                    selected={held(stat.channel)}
                    icon={<Hash size={11} />}
                    meta={stat.subscribers}
                    onSelect={() => onWatch(stat.channel)}
                  >
                    {stat.channel}
                  </MenuItem>
                ))}
              </MenuScroll>
            )}
            <MenuDivider />
            <MenuItem
              selected={false}
              icon={<RotateCw size={11} />}
              onSelect={() => void loadOverview(id)}
            >
              {t('pubsub.refreshOverview')}
            </MenuItem>
          </FilterMenu>
        </div>

        <span className="ps-rail__rule" aria-hidden="true" />

        <label className="module__search">
          <Search size={13} aria-hidden="true" />
          <Input
            className="input"
            variant="borderless"
            type="text"
            value={query}
            placeholder={t('pubsub.search')}
            aria-label={t('pubsub.search')}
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
        <button
          type="button"
          className={`tool-btn${batchMode ? ' tool-btn--on' : ''}`}
          aria-pressed={batchMode}
          aria-label={t(batchMode ? 'pubsub.batchExit' : 'pubsub.batch')}
          data-tooltip={t(batchMode ? 'pubsub.batchExit' : 'pubsub.batch')}
          onClick={toggleBatchMode}
        >
          <ListChecks size={12} aria-hidden="true" />
          <span className="tool-btn__label">
            {t(batchMode ? 'pubsub.batchExit' : 'pubsub.batch')}
          </span>
        </button>
        <PubSubCount id={id} />
        <FilterMenu
          label={t('pubsub.export')}
          current={t('pubsub.export')}
          icon={<Download size={11} />}
          triggerClassName="filter-btn--ghost"
          disabled={!hasVisible || exporting}
        >
          <MenuItem
            selected={false}
            icon={<FileSpreadsheet size={11} />}
            onSelect={() => void exportMessages('xlsx')}
          >
            {t('pubsub.exportExcel')}
          </MenuItem>
          <MenuItem
            selected={false}
            icon={<FileJson size={11} />}
            onSelect={() => void exportMessages('json')}
          >
            {t('pubsub.exportJson')}
          </MenuItem>
        </FilterMenu>
        {confirming === 'clear' ? (
          <span className="module__confirm">
            <button
              type="button"
              className="module__danger"
              onClick={() => {
                setConfirming('none');
                clearFeed(id);
                setChecked([]);
                setExpandedKey(null);
              }}
            >
              <Check size={12} aria-hidden="true" />
              {t('pubsub.clearConfirm')}
            </button>
            <button type="button" className="module__ghost" onClick={() => setConfirming('none')}>
              {t('common.cancel')}
            </button>
          </span>
        ) : (
          <IconButton
            label={t('pubsub.clear')}
            disabled={!hasRows}
            onClick={() => setConfirming('clear')}
          >
            <Trash2 size={14} aria-hidden="true" />
          </IconButton>
        )}
        <FeedLimitSetting
          title={t('pubsub.settings')}
          keepLabel={t('pubsub.limitKeep')}
          unitLabel={t('pubsub.limitUnit')}
          hint={t('pubsub.limitHint', { max: MESSAGE_LIMIT_MAX.toLocaleString() })}
          limit={limit}
          max={MESSAGE_LIMIT_MAX}
          onChange={(next) => setLimit(id, next)}
          modified={limit !== MESSAGE_LIMIT}
        />
      </div>

      {batchMode ? (
        <div className="hbatch">
          <span className="hbatch__count">{t('pubsub.selected', { total: checked.length })}</span>
          <button
            type="button"
            className="module__ghost"
            onClick={() => setChecked([])}
            disabled={nothingChecked}
          >
            <X size={11} aria-hidden="true" />
            {t('pubsub.clearSelection')}
          </button>
          <button
            type="button"
            className="module__ghost"
            onClick={copyMessages}
            disabled={nothingChecked}
          >
            <Copy size={11} aria-hidden="true" />
            {t('pubsub.copyMessages')}
          </button>
          {confirming === 'batch' ? (
            <span className="module__confirm">
              <button
                type="button"
                className="module__danger"
                onClick={() => {
                  setConfirming('none');
                  dropRows(checked);
                }}
              >
                <Check size={12} aria-hidden="true" />
                {t('pubsub.deleteConfirm', { total: checked.length })}
              </button>
              <button
                type="button"
                className="module__ghost"
                onClick={() => setConfirming('none')}
              >
                {t('common.cancel')}
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="module__ghost module__ghost--danger"
              onClick={() => setConfirming('batch')}
              disabled={nothingChecked}
            >
              <Trash2 size={11} aria-hidden="true" />
              {t('pubsub.deleteSelected')}
            </button>
          )}
        </div>
      ) : null}

      <PubSubTranscript
        id={id}
        query={query}
        follow={follow}
        columns={columns}
        detail={detail}
        actions={rowActions}
        selection={selection}
        bodyRef={bodyRef}
        onExpand={toggleExpand}
        onLeaveTail={onLeaveTail}
      />

      {!readOnly ? (
        <form
          className="ps-publish"
          onSubmit={(event) => {
            void onPublish(event);
          }}
        >
          <Input
            className="ps-publish__channel mono"
            size="large"
            value={channel}
            onChange={(event) => setChannel(event.target.value)}
            placeholder={t('pubsub.channelPlaceholder')}
            aria-label={t('pubsub.channel')}
            spellCheck={false}
          />
          <Input
            className="ps-publish__body"
            size="large"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            placeholder={t('pubsub.messagePlaceholder')}
            aria-label={t('pubsub.message')}
            spellCheck={false}
          />
          <Button
            type="submit"
            variant="primary"
            className="ps-publish__send"
            icon={<Send size={14} aria-hidden="true" />}
            loading={sending}
            disabled={channel.trim().length === 0}
          >
            {t('pubsub.send')}
          </Button>
        </form>
      ) : null}
    </section>
  );
}

/**
 * The subscription list, opened from the rail's trigger: searchable, and paged
 * so a reader holding the ceiling of channels still gets one menu of a height.
 *
 * Adding is asked for here rather than along the rail, because the rail's own
 * trigger is the first thing a reader reaches for when they want another
 * channel: one row opens the form, and the new name joins the list beneath it.
 * The form stays available with an empty list, which is the only time it is
 * needed.
 *
 * Its own state, in its own component, because a menu body is only mounted
 * while it is open — so a search typed last time, and a name half typed, are
 * gone by this time without anything having to remember to clear them.
 */
function SubscriptionList({
  subscriptions,
  listening,
  onDrop,
  onAdd,
}: {
  subscriptions: PubSubSubscription[];
  listening: boolean;
  onDrop: (subscription: PubSubSubscription) => void;
  onAdd: (subscription: PubSubSubscription) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [term, setTerm] = useState('');
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState('');
  const [asPattern, setAsPattern] = useState(false);
  const [busy, setBusy] = useState(false);

  const matched = useMemo(() => filterSubscriptions(subscriptions, term), [subscriptions, term]);
  const shown = useMemo(() => takePage(matched, page), [matched, page]);
  const hidden = matched.length - shown.length;

  /** The menu stays open on purpose: the new channel joins the list below. */
  function submit(event: FormEvent) {
    event.preventDefault();
    const name = draft.trim();
    if (!name || busy) {
      return;
    }
    setBusy(true);
    void onAdd({ name, pattern: asPattern })
      .then(() => setDraft(''))
      .catch(() => undefined)
      .finally(() => setBusy(false));
  }

  return (
    <>
      <button
        type="button"
        className="filter-menu__item"
        aria-expanded={adding}
        onClick={() => setAdding((open) => !open)}
      >
        <span className="filter-menu__icon" aria-hidden="true">
          <Plus size={11} />
        </span>
        <span className="filter-menu__name">{t('pubsub.addSubscription')}</span>
      </button>
      {adding ? (
        <div className="ps-menu__add">
          <div className="ps-seg" role="radiogroup" aria-label={t('pubsub.kind')}>
            <button
              type="button"
              role="radio"
              aria-checked={!asPattern}
              className={`ps-seg__option${!asPattern ? ' ps-seg__option--on' : ''}`}
              onClick={() => setAsPattern(false)}
            >
              {t('pubsub.channel')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={asPattern}
              className={`ps-seg__option${asPattern ? ' ps-seg__option--on' : ''}`}
              onClick={() => setAsPattern(true)}
            >
              {t('pubsub.pattern')}
            </button>
          </div>
          <form className="ps-add" onSubmit={submit}>
            <Input
              className="ps-add__field mono"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={t('pubsub.namePlaceholder')}
              aria-label={asPattern ? t('pubsub.pattern') : t('pubsub.channel')}
              spellCheck={false}
            />
            <IconButton
              className="ps-add__go"
              type="submit"
              label={t('pubsub.subscribe')}
              disabled={busy || draft.trim().length === 0}
            >
              {busy ? (
                <Loader2 size={13} className="spin" aria-hidden="true" />
              ) : (
                <Plus size={14} aria-hidden="true" />
              )}
            </IconButton>
          </form>
        </div>
      ) : null}
      {subscriptions.length > 0 ? (
        <label className="module__search ps-sub__search">
          <Search size={12} aria-hidden="true" />
          <Input
            className="input"
            variant="borderless"
            value={term}
            onChange={(event) => {
              setTerm(event.target.value);
              setPage(1);
            }}
            placeholder={t('pubsub.searchSubscription')}
            aria-label={t('pubsub.searchSubscription')}
            spellCheck={false}
          />
        </label>
      ) : null}
      {matched.length === 0 ? (
        <p className="ps-menu__state">
          {subscriptions.length === 0 ? t('pubsub.none') : t('pubsub.noSubscriptionMatch')}
        </p>
      ) : (
        <MenuScroll className={listening ? 'ps-sub__list' : 'ps-sub__list ps-sub__list--idle'}>
          {shown.map((subscription) => (
            <div
              className="filter-menu__item ps-sub__row"
              key={`${subscription.pattern ? 'p' : 'c'}:${subscription.name}`}
            >
              <span className="filter-menu__name mono">{subscription.name}</span>
              {subscription.pattern ? (
                <em className="ps-sub__kind">{t('pubsub.pattern')}</em>
              ) : null}
              <button
                type="button"
                className="ps-sub__drop"
                aria-label={t('pubsub.unsubscribe')}
                data-tooltip={t('pubsub.unsubscribe')}
                onClick={() => onDrop(subscription)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          ))}
          {/* The rest is offered rather than scrolled through, so the menu keeps
              one height however many channels the reader holds. */}
          {hidden > 0 ? (
            <button
              type="button"
              className="ps-sub__more"
              onClick={() => setPage((value) => value + 1)}
            >
              <ChevronDown size={11} aria-hidden="true" />
              {t('pubsub.loadMore', { total: hidden })}
            </button>
          ) : null}
        </MenuScroll>
      )}
    </>
  );
}

interface PubSubTranscriptProps {
  id: string;
  query: string;
  follow: boolean;
  columns: TableColumn<FeedRow>[];
  detail: { expandedId: string | null; render: (row: FeedRow) => ReactNode };
  actions: { size: number; render: (row: FeedRow) => ReactNode };
  selection?: { checked: string[]; onChange: (ids: string[]) => void };
  bodyRef: RefObject<HTMLDivElement>;
  onExpand: (key: string) => void;
  onLeaveTail: () => void;
}

/**
 * The transcript, and the only part of the page a message redraws.
 *
 * The buffer is subscribed here rather than by the page, so the rail beside it —
 * the switch, the channels, the search box and the bubbles they show — keeps the
 * same elements while a busy channel writes. Everything that changes slowly
 * (the search, the columns, the ticked rows) arrives as a prop, so a message
 * costs one grid repaint and nothing else.
 */
function PubSubTranscript({
  id,
  query,
  follow,
  columns,
  detail,
  actions,
  selection,
  bodyRef,
  onExpand,
  onLeaveTail,
}: PubSubTranscriptProps) {
  const { t } = useTranslation();
  const feed = usePubSubStore((state) => state.messages[id] ?? EMPTY_ROWS);
  // The buffer is oldest-first and is read that way: the transcript runs down
  // the page the way it arrived, so the newest line is the last one.
  const visible = useMemo(() => filterFeed(feed, query), [feed, query]);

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
    const added = feed.length - buffered.current;
    buffered.current = feed.length;
    if (box && added > 0 && followRef.current) {
      box.scrollTop = box.scrollHeight;
    }
  }, [visible, feed.length, bodyRef]);

  /** Leaving the bottom is the reader's own doing, so it switches following off. */
  function onBodyScroll() {
    const box = bodyRef.current;
    if (box && follow && box.scrollHeight - box.scrollTop - box.clientHeight > ROW_HEIGHT) {
      onLeaveTail();
    }
  }

  return (
    <div className="ps-grid">
      {visible.length === 0 ? (
        <div className="module__empty ps-empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">
            {query.trim() ? t('pubsub.noMatch') : t('pubsub.feedEmpty')}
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
          selection={selection}
          bodyRef={bodyRef}
          onBodyScroll={onBodyScroll}
          virtual={virtual}
        />
      )}
    </div>
  );
}

/** The rail's tally: the one label that has to follow every message. */
function PubSubCount({ id }: { id: string }) {
  const { t } = useTranslation();
  const count = usePubSubStore((state) => state.messages[id]?.length ?? 0);
  return (
    <span className="ps-rail__count mono">
      {t('pubsub.received', { n: count.toLocaleString() })}
    </span>
  );
}

/** Opened row: the payload the grid's one line could not hold. */
function MessageDetail({ row }: { row: FeedRow }) {
  const { t, i18n } = useTranslation();
  return (
    <div className="hdetail">
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('pubsub.channel')}</span>
        <span className="hdetail__value mono">{row.channel}</span>
        <IconButton
          className="ct__act"
          label={t('pubsub.copyChannel')}
          onClick={() => void copyToClipboard(row.channel)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('pubsub.message')}</span>
        <pre className="hdetail__value ps-detail__payload mono">{row.payload}</pre>
        <IconButton
          className="ct__act"
          label={t('pubsub.copyMessage')}
          onClick={() => void copyToClipboard(row.payload)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('pubsub.source')}</span>
        <span className="hdetail__value">
          {row.fromPattern ? t('pubsub.matchedByPattern') : t('pubsub.matchedByChannel')}
        </span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('pubsub.colTime')}</span>
        <span className="hdetail__value mono">{formatTimestamp(row.at, i18n.language)}</span>
      </div>
    </div>
  );
}
