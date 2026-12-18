import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { Dropdown, Input, Progress, Segmented } from 'antd';
import {
  ChartPie,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  FileSearch,
  FolderOpen,
  FolderTree,
  List,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { formatBytes } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import {
  RDB_PAGE_SIZE,
  RDB_STRING_WINDOW,
  clampListWidth,
  expiryRows,
  fileLabel,
  keyQuery,
  pageCountOf,
  rdbKeyId,
  rdbNotices,
  readListWidth,
  typeRows,
  windowOf,
  writeListWidth,
} from '../lib/rdb';
import type {
  IpcError,
  KeyType,
  RdbKey,
  RdbKeyPage,
  RdbOpenProgress,
  RdbReport,
  RdbValue,
  ValuePage,
} from '../lib/types';
import { useRdbStore, type RdbTab, type RdbTypeView, type RdbView } from '../store/rdb';
import { useToastStore } from '../store/toast';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { ModulePage } from './ModulePage';
import { RdbTree } from './RdbTree';
import { RdbTypePie } from './RdbTypePie';
import { RdbValueView, isReadablePage, useValueReading } from './RdbValueView';
import { DataTable, ShareBar, TYPE_BADGE } from './StatTable';
import { ValueFormatControls } from './ValueFormatControls';
import { Badge, Button, IconButton, Select } from './ui';
import { PageJump } from './PageJump';

/** Emitted while a dump is being read; see `commands::rdb` on the Rust side. */
const PROGRESS_EVENT = 'rdb://progress';

/** The types the reader can report, in the order the filter offers them. */
const TYPE_FILTERS: KeyType[] = ['string', 'hash', 'list', 'set', 'zset', 'stream', 'module'];

const EXPORT_FORMATS = ['json', 'ndjson', 'csv'] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** A local moment, for a key whose expiry the dump recorded. */
function formatAt(milliseconds: number): string {
  return new Date(milliseconds).toLocaleString();
}

/**
 * A dump on disk, read without a server.
 *
 * Nothing here connects anywhere: the file is parsed by this app, key names and
 * values are drawn from the parse, and the only thing written back is an export
 * the person asks for. Every figure is the reader's own account of the file, so
 * what it could not decode is listed rather than quietly left out.
 */
export function RdbPanel() {
  const { t } = useTranslation();
  const report = useRdbStore((state) => state.report);
  const setReport = useRdbStore((state) => state.setReport);
  // Where the reader is in the dump belongs to the store: the module page is
  // unmounted when another one takes the main area, and a file still open is
  // not a file just opened.
  const { tab, view, typeView, db, search, keyType, page, selected, valuePage } =
    useRdbStore((state) => state.browse);
  const patchBrowse = useRdbStore((state) => state.patchBrowse);
  const pushToast = useToastStore((state) => state.push);

  const [opening, setOpening] = useState(false);
  const [progress, setProgress] = useState<RdbOpenProgress | null>(null);
  const [openError, setOpenError] = useState<IpcError | null>(null);
  const [exporting, setExporting] = useState(false);

  // Browser state. The search field keeps its own text and only reaches the
  // reader once the typing pauses, so a key name is not re-matched per keystroke.
  const [applied, setApplied] = useState(() => search.trim());
  const [keys, setKeys] = useState<RdbKeyPage | null>(null);
  const [loadingKeys, setLoadingKeys] = useState(false);
  const [keysError, setKeysError] = useState<IpcError | null>(null);

  const [value, setValue] = useState<RdbValue | null>(null);
  const [loadingValue, setLoadingValue] = useState(false);
  const [valueError, setValueError] = useState<IpcError | null>(null);

  // How the selected key is read: the live inspector's decoder and viewer pair,
  // on the same rules and the same per-key memory.
  const reading = useValueReading(selected?.key ?? null, value?.page ?? null);

  // The two panes divide the window at a width of the reader's choosing. Until
  // the grip is moved the keys keep a measured share of it.
  const [listWidth, setListWidth] = useState<number | null>(() => readListWidth());
  const [splitting, setSplitting] = useState(false);
  const browserRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLElement>(null);
  const splitDrag = useRef<{ x: number; width: number; total: number } | null>(null);
  const splitAt = useRef(0);

  // A read in progress reports how far it has got. The listener lives only for
  // the length of the read: nothing that is not reading should hear about it.
  useEffect(() => {
    if (!opening) {
      return;
    }
    let disposed = false;
    let stop: UnlistenFn | null = null;
    void listen<RdbOpenProgress>(PROGRESS_EVENT, (event) => {
      if (!disposed) {
        setProgress(event.payload);
      }
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
        } else {
          stop = unlisten;
        }
      })
      .catch(() => {
        // A plain browser preview has no event bus; the read still finishes.
      });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [opening]);

  // The field only reaches the reader once the typing pauses. The first run
  // belongs to the visit itself: a page reopened on a search it already
  // applied must not page the reader back to the first window.
  const firstSearch = useRef(true);
  useEffect(() => {
    if (firstSearch.current) {
      firstSearch.current = false;
      return;
    }
    const id = window.setTimeout(() => {
      setApplied(search.trim());
      patchBrowse({ page: 0 });
    }, 250);
    return () => window.clearTimeout(id);
  }, [search, patchBrowse]);

  // The key list follows the filters. A read still in flight is abandoned by
  // the cleanup rather than allowed to overwrite a newer one. The tree reads
  // its own levels instead, so nothing is paged while it is on screen.
  useEffect(() => {
    if (!report || view !== 'list') {
      return;
    }
    let cancelled = false;
    setLoadingKeys(true);
    api
      .rdbKeys(keyQuery({ db, search: applied, keyType, page }))
      .then((next) => {
        if (!cancelled) {
          setKeys(next);
          setKeysError(null);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setKeysError(toIpcError(cause));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingKeys(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [report, db, applied, keyType, page, view]);

  useEffect(() => {
    if (!selected) {
      setValue(null);
      return;
    }
    const window = windowOf(selected.keyType, valuePage);
    let cancelled = false;
    setLoadingValue(true);
    api
      .rdbValue(selected.offset, window.start, window.limit)
      .then((next) => {
        if (!cancelled) {
          setValue(next);
          setValueError(null);
        }
      })
      .catch((cause) => {
        if (!cancelled) {
          setValueError(toIpcError(cause));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingValue(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selected, valuePage]);

  async function open() {
    setOpening(true);
    setOpenError(null);
    setProgress(null);
    try {
      const next = await api.rdbOpen(t('rdb.filterDump'));
      if (!next) {
        return;
      }
      setReport(next);
      setValue(null);
      setApplied('');
      setKeys(null);
    } catch (cause) {
      setOpenError(toIpcError(cause));
    } finally {
      setOpening(false);
      setProgress(null);
    }
  }

  async function close() {
    try {
      await api.rdbClose();
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
      return;
    }
    setReport(null);
    setKeys(null);
    setValue(null);
    setOpenError(null);
  }

  async function exportAs(format: ExportFormat) {
    setExporting(true);
    try {
      const path = await api.rdbExport(format, t(`rdb.filter.${format}`));
      if (path) {
        pushToast(
          'success',
          t('rdb.exported', { keys: (report?.keys ?? 0).toLocaleString(), file: fileLabel(path) }),
        );
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  /** Open one key in the inspector, wherever the row it came from lives. */
  const selectKey = useCallback(
    (key: RdbKey) => {
      setValue(null);
      patchBrowse({ tab: 'browse', selected: key, valuePage: 0 });
    },
    [patchBrowse],
  );

  function startSplit(event: ReactPointerEvent<HTMLDivElement>) {
    const browser = browserRef.current;
    const list = listRef.current;
    if (!browser || !list || event.button !== 0) {
      return;
    }
    // The browser would otherwise start a text selection at the grip and drag
    // it across both panes as the pointer moves.
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const width = list.getBoundingClientRect().width;
    splitDrag.current = {
      x: event.clientX,
      width,
      total: browser.getBoundingClientRect().width,
    };
    splitAt.current = width;
    setSplitting(true);
  }

  function moveSplit(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = splitDrag.current;
    if (!drag) {
      return;
    }
    const next = clampListWidth(drag.width + event.clientX - drag.x, drag.total);
    splitAt.current = next;
    setListWidth(next);
  }

  function endSplit(event: ReactPointerEvent<HTMLDivElement>) {
    if (!splitDrag.current) {
      return;
    }
    splitDrag.current = null;
    setSplitting(false);
    // The width is remembered when the hand lets go, not on every pixel of the
    // drag.
    writeListWidth(splitAt.current);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  // The grip is a control like any other: it takes focus and steps with the
  // arrow keys, one measure per press.
  function keySplit(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = event.key === 'ArrowLeft' ? -16 : event.key === 'ArrowRight' ? 16 : 0;
    const browser = browserRef.current;
    const list = listRef.current;
    if (step === 0 || !browser || !list) {
      return;
    }
    event.preventDefault();
    const next = clampListWidth(
      list.getBoundingClientRect().width + step,
      browser.getBoundingClientRect().width,
    );
    setListWidth(next);
    writeListWidth(next);
  }

  const dbOptions = useMemo(
    () => [
      { value: -1, label: t('rdb.allDbs') },
      ...(report?.databases ?? []).map((entry) => ({
        value: entry.db,
        label: `db${entry.db} · ${entry.keys.toLocaleString()}`,
      })),
    ],
    [report, t],
  );

  const typeOptions = useMemo(
    () => [
      { value: '', label: t('rdb.allTypes') },
      ...TYPE_FILTERS.map((entry) => ({ value: entry, label: entry })),
    ],
    [t],
  );

  const keyColumns = useMemo<TableColumn<RdbKey>[]>(
    () => [
      {
        id: 'db',
        header: t('rdb.colDb'),
        size: 40,
        minSize: 40,
        sortValue: (key) => key.db,
        render: (key) => <span className="mono rdb-row__dim">{key.db}</span>,
      },
      {
        id: 'key',
        header: t('rdb.colKey'),
        // A name column that takes the whole slack pushes the type badge to the
        // far edge of the grid, where it reads as an afterthought. A measured
        // default keeps the type beside the name, and the drag grip on this
        // column's edge is also the rule between the two.
        size: 360,
        minSize: 120,
        sortValue: (key) => key.key,
        render: (key) => (
          <span className="rdb-row__key">
            <code title={key.key}>{key.key}</code>
            {key.keyLossy ? <Badge tone="muted">{t('rdb.lossyName')}</Badge> : null}
          </span>
        ),
      },
      {
        id: 'type',
        header: t('rdb.colType'),
        // Room for the longest badge — a six-letter type — inside the cell's
        // own 10px gutters, so no name is trimmed to fit the column.
        size: 80,
        minSize: 72,
        sortValue: (key) => key.keyType,
        render: (key) => (
          <span className={`rdb-row__type ${TYPE_BADGE} value-type--${key.keyType}`}>
            {key.keyType}
          </span>
        ),
      },
      {
        id: 'bytes',
        header: t('rdb.colBytes'),
        size: 74,
        minSize: 64,
        sortValue: (key) => key.bytes,
        render: (key) => <span className="mono">{formatBytes(key.bytes)}</span>,
      },
      {
        id: 'elements',
        header: t('rdb.colElements'),
        size: 76,
        minSize: 64,
        sortValue: (key) => key.elements,
        render: (key) => (
          <span className="mono rdb-row__dim">
            {key.elements > 0 ? key.elements.toLocaleString() : '—'}
          </span>
        ),
      },
      // The grid hands whatever width is left to its last column. An empty one
      // takes it, so the figures stay gathered at the left beside the names
      // instead of being spread across the row.
      { id: 'fill', header: '', render: () => null },
    ],
    [t],
  );

  const valuePages = value ? pageCountOf(valueTotal(value.page, value.key), valueWindow(value)) : 1;
  // Whether the shown page is one a decoder or a viewer has anything to say
  // about; an empty or module key is read as it came.
  const readable = value != null && isReadablePage(value.page);

  // What the dump could not hand over whole: bytes with no text form, and a
  // string window that is only part of the value. Both read after the value, in
  // the strip under it, so neither takes a line from what the viewer needs.
  const valueNotes = useMemo(() => {
    if (!value) {
      return [];
    }
    const page = value.page;
    const notes: string[] = [];
    // Only the bytes themselves are a hex rendering; once a decoder is read
    // over them the panel is showing a text it produced, not that rendering.
    if (page.kind === 'string' && page.encoding !== 'utf8' && reading.decoderId === 'none') {
      notes.push(t('rdb.binaryHint'));
    }
    if (value.truncated && page.kind === 'string') {
      notes.push(
        t('rdb.window', {
          read: page.nextOffset.toLocaleString(),
          total: page.totalBytes.toLocaleString(),
        }),
      );
    }
    return notes;
  }, [value, reading.decoderId, t]);

  // The histogram is derived from the report, so it only changes when a file is
  // opened; the ring must not rebuild itself on every unrelated render.
  const typeStats = useMemo(() => (report ? typeRows(report) : []), [report]);

  const head = (
    <>
      {report ? (
        <Segmented
          size="small"
          value={tab}
          options={[
            { value: 'browse', label: t('rdb.browse') },
            { value: 'stats', label: t('rdb.stats') },
          ]}
          onChange={(next) => patchBrowse({ tab: next as RdbTab })}
        />
      ) : null}
      {report ? (
        <Button
          variant="primary"
          small
          icon={<FolderOpen size={13} aria-hidden="true" />}
          loading={opening}
          onClick={() => void open()}
        >
          {t('rdb.reopen')}
        </Button>
      ) : null}
      {report ? (
        <Dropdown
          disabled={exporting}
          menu={{
            items: EXPORT_FORMATS.map((format) => ({
              key: format,
              label: format.toUpperCase(),
            })),
            onClick: ({ key }) => void exportAs(key as ExportFormat),
          }}
        >
          {/* The trigger is a span so antd can put its ref on a host element;
              the button inside keeps the look and the keyboard focus. */}
          <span className="rdb-export">
            <Button small loading={exporting}>
              {t('rdb.export')}
            </Button>
          </span>
        </Dropdown>
      ) : null}
      {report ? (
        <Button small onClick={() => void close()}>
          {t('rdb.close')}
        </Button>
      ) : null}
    </>
  );

  return (
    <ModulePage
      className="module--rdb"
      icon={<FileSearch size={14} aria-hidden="true" />}
      title={t('rdb.title')}
      meta={report ? `${fileLabel(report.path)} · ${formatBytes(report.fileSize)}` : undefined}
      tools={head}
    >
      {!report ? (
        <div className="module__empty">
          <FileSearch size={22} aria-hidden="true" />
          <h2 className="module__empty-title">{t('rdb.emptyTitle')}</h2>
          <p className="module__empty-body">{t('rdb.emptyBody')}</p>
          <Button
            variant="primary"
            icon={<FolderOpen size={14} aria-hidden="true" />}
            loading={opening}
            onClick={() => void open()}
          >
            {t('rdb.open')}
          </Button>
          {opening ? (
            <div className="rdb-open">
              <Progress
                percent={
                  progress && progress.total > 0
                    ? Math.round((progress.bytes / progress.total) * 100)
                    : 0
                }
                showInfo={false}
                size="small"
              />
              <span className="rdb-open__figure mono">
                {progress
                  ? `${formatBytes(progress.bytes)} / ${formatBytes(progress.total)} · ${progress.keys.toLocaleString()}`
                  : t('rdb.reading')}
              </span>
            </div>
          ) : null}
          {openError ? <p className="rdb-error">{openError.message}</p> : null}
        </div>
      ) : tab === 'stats' ? (
        renderStats(report)
      ) : (
        <div
          className={`rdb-browser${splitting ? ' rdb-browser--splitting' : ''}`}
          ref={browserRef}
        >
          <section
            className="rdb-list"
            ref={listRef}
            aria-label={t('rdb.keys')}
            style={listWidth == null ? undefined : { width: listWidth }}
          >
            <div className="rdb-list__tools">
              <Input
                allowClear
                size="small"
                className="rdb-list__search"
                prefix={<Search size={12} aria-hidden="true" />}
                placeholder={t('rdb.searchPlaceholder')}
                aria-label={t('rdb.searchPlaceholder')}
                value={search}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => patchBrowse({ search: event.target.value })}
              />
              <Select
                size="small"
                ariaLabel={t('rdb.colDb')}
                value={db ?? -1}
                options={dbOptions}
                onChange={(next) => {
                  patchBrowse({ db: Number(next) === -1 ? null : Number(next), page: 0 });
                }}
              />
              <Select
                size="small"
                ariaLabel={t('rdb.colType')}
                value={keyType ?? ''}
                options={typeOptions}
                onChange={(next) => {
                  patchBrowse({
                    keyType: next === '' ? null : (next as KeyType),
                    page: 0,
                  });
                }}
              />
              <Segmented
                size="small"
                className="rdb-list__view"
                value={view}
                options={[
                  {
                    value: 'list',
                    icon: <List size={12} aria-hidden="true" />,
                    title: t('rdb.viewList'),
                  },
                  {
                    value: 'tree',
                    icon: <FolderTree size={12} aria-hidden="true" />,
                    title: t('rdb.viewTree'),
                  },
                ]}
                onChange={(next) => patchBrowse({ view: next as RdbView })}
              />
            </div>

            {view === 'tree' ? (
              <RdbTree
                report={report}
                db={db}
                search={applied}
                keyType={keyType}
                selectedId={selected ? rdbKeyId(selected) : null}
                onSelect={selectKey}
              />
            ) : (
              <>
                {keysError ? <p className="rdb-error">{keysError.message}</p> : null}

                <CollectionTable
                  rows={keys?.items ?? []}
                  columns={keyColumns}
                  getRowId={rdbKeyId}
                  selectedId={selected ? rdbKeyId(selected) : null}
                  onSelect={(id) => {
                    const row = keys?.items.find((item) => rdbKeyId(item) === id);
                    if (row) {
                      selectKey(row);
                    }
                  }}
                  busy={loadingKeys}
                />

                <div className="rdb-list__footer">
                  <span className="rdb-list__total mono">
                    {t('rdb.keyTotal', { total: (keys?.total ?? 0).toLocaleString() })}
                  </span>
                  <Pager
                    page={page + 1}
                    pageCount={pageCountOf(keys?.total ?? 0, RDB_PAGE_SIZE)}
                    paging={loadingKeys}
                    onPage={(next) => patchBrowse({ page: next - 1 })}
                  />
                </div>
              </>
            )}
          </section>

          {/* The seam between the panes, and the hand on it: it is wider than
              the rule it draws so it can be caught without either pane giving
              up a visible line. */}
          <div
            className={`rdb-split${splitting ? ' rdb-split--on' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={t('rdb.resize')}
            aria-valuenow={listWidth ?? undefined}
            tabIndex={0}
            onPointerDown={startSplit}
            onPointerMove={moveSplit}
            onPointerUp={endSplit}
            onPointerCancel={endSplit}
            onKeyDown={keySplit}
          />

          <section className="rdb-inspector" aria-label={t('rdb.value')}>
            {!selected ? null : (
              <>
                <header className="rdb-inspector__head">
                  <span className={`value-type value-type--${selected.keyType}`}>
                    {selected.keyType}
                  </span>
                  <code className="rdb-inspector__name" title={selected.key}>
                    {selected.key}
                  </code>
                  <IconButton
                    label={t('value.copyKey')}
                    onClick={() => void copyToClipboard(selected.key)}
                  >
                    <Copy size={13} />
                  </IconButton>
                  <IconButton
                    label={t('rdb.closeKey')}
                    onClick={() => {
                      setValue(null);
                      patchBrowse({ selected: null });
                    }}
                  >
                    <X size={13} />
                  </IconButton>
                </header>
                <div className="rdb-inspector__facts mono">
                  <span>{`db${selected.db}`}</span>
                  <span>{selected.encoding}</span>
                  <span>{formatBytes(selected.bytes)}</span>
                  {selected.elements > 0 ? (
                    <span>{t('rdb.elements', { total: selected.elements.toLocaleString() })}</span>
                  ) : null}
                  <span>
                    {selected.expireAtMs
                      ? t('rdb.expiresAt', { time: formatAt(selected.expireAtMs) })
                      : t('rdb.noExpiry')}
                  </span>
                </div>
                <div className="rdb-inspector__body">
                  {valueError ? (
                    <p className="rdb-error">{valueError.message}</p>
                  ) : loadingValue && !value ? (
                    <p className="module__state">
                      <Loader2 size={14} className="spin" aria-hidden="true" />
                    </p>
                  ) : value ? (
                    <RdbValueView page={value.page} reading={reading} keyName={selected.key} />
                  ) : null}
                </div>
                {value && (valueNotes.length > 0 || valuePages > 1 || readable) ? (
                  <div className="rdb-inspector__footer">
                    {valueNotes.length > 0 ? (
                      <p className="rdb-inspector__note">{valueNotes.join(' · ')}</p>
                    ) : null}
                    {readable ? (
                      <ValueFormatControls
                        decoderId={reading.decoderId}
                        viewerFormat={reading.viewer}
                        locked={false}
                        onDecoderChange={reading.changeDecoder}
                        onViewerChange={reading.changeViewer}
                      />
                    ) : null}
                    {valuePages > 1 ? (
                      <Pager
                        page={valuePage + 1}
                        pageCount={valuePages}
                        paging={loadingValue}
                        onPage={(next) => patchBrowse({ valuePage: next - 1 })}
                      />
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </section>
        </div>
      )}
    </ModulePage>
  );

  /** How many entries there are to page through, per page shape. */
  function valueTotal(page: ValuePage, key: RdbKey): number {
    switch (page.kind) {
      case 'string':
        return page.totalBytes;
      case 'stream':
        return key.elements;
      case 'hash':
      case 'list':
      case 'set':
      case 'zset':
        return page.total;
      default:
        return 0;
    }
  }

  function valueWindow(current: RdbValue): number {
    return current.page.kind === 'string' ? RDB_STRING_WINDOW : RDB_PAGE_SIZE;
  }

  function renderStats(current: RdbReport): ReactNode {
    const types = typeStats;
    const expiries = expiryRows(current);
    const expiring =
      current.expiry.past +
      current.expiry.withinHour +
      current.expiry.withinDay +
      current.expiry.later;
    const notices = rdbNotices(current);

    return (
      <div className="rdb-stats">
        <dl className="status-panel__metrics panel-metrics">
          <div className="status-metric">
            <dt>{t('rdb.statKeys')}</dt>
            <dd>{current.keys.toLocaleString()}</dd>
          </div>
          <div className="status-metric">
            <dt>{t('rdb.statBytes')}</dt>
            <dd>{formatBytes(current.fileSize)}</dd>
          </div>
          <div className="status-metric">
            <dt>{t('rdb.statVersion')}</dt>
            <dd>{current.version}</dd>
          </div>
          <div className="status-metric">
            <dt>{t('rdb.statExpiring')}</dt>
            <dd>{expiring.toLocaleString()}</dd>
          </div>
          <div className="status-metric">
            <dt>{t('rdb.statElapsed')}</dt>
            <dd>{current.elapsedMs.toLocaleString()} ms</dd>
          </div>
        </dl>

        {notices.length > 0 ? (
          <ul className="panel-notices">
            {notices.map((notice) => (
              <li key={notice.kind} className="panel-notice">
                <span className="panel-notice__label">
                  {t(`rdb.notice.${notice.kind}`, { count: notice.count })}
                </span>
                {notice.detail ? <code>{notice.detail}</code> : null}
              </li>
            ))}
          </ul>
        ) : null}

        <div className="rdb-stats__split">
          <div className="rdb-stats__main">
            <section className="rdb-card" aria-label={t('rdb.types')}>
              <header className="rdb-card__head">
                <h2 className="rdb-card__title">{t('rdb.types')}</h2>
                <Segmented
                  size="small"
                  className="rdb-card__switch"
                  value={typeView}
                  options={[
                    {
                      value: 'table',
                      icon: <List size={12} aria-hidden="true" />,
                      title: t('rdb.typeList'),
                    },
                    {
                      value: 'pie',
                      icon: <ChartPie size={12} aria-hidden="true" />,
                      title: t('rdb.typePie'),
                    },
                  ]}
                  onChange={(next) => patchBrowse({ typeView: next as RdbTypeView })}
                />
              </header>
              {typeView === 'pie' ? (
                <RdbTypePie rows={types} />
              ) : (
                <DataTable
                  columns={[
                    t('rdb.colType'),
                    t('rdb.colEncodings'),
                    t('rdb.colKeys'),
                    t('rdb.colElements'),
                    t('rdb.colBytes'),
                    t('rdb.colShare'),
                  ]}
                  rows={types.map((row) => ({
                    id: row.keyType,
                    cells: [
                      <span
                        key="t"
                        className={`${TYPE_BADGE} value-type--${row.keyType}`}
                      >
                        {row.keyType}
                      </span>,
                      <code key="e" className="rdb-row__dim">
                        {row.encodings.join(', ')}
                      </code>,
                      <span key="k" className="mono">
                        {row.keys.toLocaleString()}
                      </span>,
                      <span key="n" className="mono rdb-row__dim">
                        {row.elements.toLocaleString()}
                      </span>,
                      <span key="b" className="mono">
                        {formatBytes(row.bytes)}
                      </span>,
                      <ShareBar key="s" share={row.share} />,
                    ],
                  }))}
                />
              )}
            </section>

            <section className="rdb-card" aria-label={t('rdb.largest')}>
              <h2 className="rdb-card__title">{t('rdb.largest')}</h2>
              <DataTable
                columns={[
                  t('rdb.colDb'),
                  t('rdb.colKey'),
                  t('rdb.colType'),
                  t('rdb.colBytes'),
                  t('rdb.colElements'),
                ]}
                rows={current.largest.map((key) => ({
                  id: rdbKeyId(key),
                  cells: [
                    <span key="d" className="mono rdb-row__dim">
                      {key.db}
                    </span>,
                    <button
                      key="k"
                      type="button"
                      className="rdb-link"
                      onClick={() => selectKey(key)}
                    >
                      {key.key}
                    </button>,
                    <span
                      key="t"
                      className={`${TYPE_BADGE} value-type--${key.keyType}`}
                    >
                      {key.keyType}
                    </span>,
                    <span key="b" className="mono">
                      {formatBytes(key.bytes)}
                    </span>,
                    <span key="n" className="mono rdb-row__dim">
                      {key.elements.toLocaleString()}
                    </span>,
                  ],
                }))}
              />
            </section>

            {current.unsupported.length > 0 ? (
              <section className="rdb-card" aria-label={t('rdb.unsupported')}>
                <h2 className="rdb-card__title">{t('rdb.unsupported')}</h2>
                <DataTable
                  columns={[
                    t('rdb.colDb'),
                    t('rdb.colKey'),
                    t('rdb.colReason'),
                    t('rdb.colOffset'),
                  ]}
                  rows={current.unsupported.map((entry) => ({
                    id: `${entry.db}:${entry.offset}`,
                    cells: [
                      <span key="d" className="mono rdb-row__dim">
                        {entry.db}
                      </span>,
                      <code key="k">{entry.key || `type ${entry.typeCode}`}</code>,
                      <span key="r">{entry.reason}</span>,
                      <span key="o" className="mono rdb-row__dim">
                        {entry.offset.toLocaleString()}
                      </span>,
                    ],
                  }))}
                />
              </section>
            ) : null}
          </div>

          <div className="rdb-stats__side">
            <section className="rdb-card" aria-label={t('rdb.expiry')}>
              <h2 className="rdb-card__title">{t('rdb.expiry')}</h2>
              <DataTable
                columns={[t('rdb.colBucket'), t('rdb.colKeys'), t('rdb.colShare')]}
                rows={expiries.map((row) => ({
                  id: row.bucket,
                  cells: [
                    t(`rdb.bucket.${row.bucket}`),
                    <span key="k" className="mono">
                      {row.count.toLocaleString()}
                    </span>,
                    <ShareBar key="s" share={row.share} />,
                  ],
                }))}
              />
            </section>

            <section className="rdb-card" aria-label={t('rdb.databases')}>
              <h2 className="rdb-card__title">{t('rdb.databases')}</h2>
              <DataTable
                columns={[
                  t('rdb.colDb'),
                  t('rdb.colKeys'),
                  t('rdb.statExpiring'),
                  t('rdb.colBytes'),
                ]}
                rows={current.databases.map((row) => ({
                  id: String(row.db),
                  cells: [
                    <code key="d">{`db${row.db}`}</code>,
                    <span key="k" className="mono">
                      {row.keys.toLocaleString()}
                    </span>,
                    <span key="e" className="mono rdb-row__dim">
                      {row.expires.toLocaleString()}
                    </span>,
                    <span key="b" className="mono">
                      {formatBytes(row.bytes)}
                    </span>,
                  ],
                }))}
              />
            </section>

            {current.aux.length > 0 ? (
              <section className="rdb-card" aria-label={t('rdb.aux')}>
                <h2 className="rdb-card__title">{t('rdb.aux')}</h2>
                <ul className="rdb-aux">
                  {current.aux.map((entry) => (
                    <li key={entry.name} className="rdb-aux__row">
                      <code className="rdb-aux__name">{entry.name}</code>
                      <span className="rdb-aux__value mono">{entry.value}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        </div>
      </div>
    );
  }
}

interface PagerProps {
  /** One-based, as the strip shows it. */
  page: number;
  pageCount: number;
  paging: boolean;
  onPage: (page: number) => void;
}

/** The inspector's own pager, wrapped for a block that scrolls its rows. */
function Pager({ page, pageCount, paging, onPage }: PagerProps) {
  const { t } = useTranslation();
  if (pageCount <= 1) {
    return null;
  }
  return (
    <div className="collection__pager rdb-pager">
      <IconButton
        label={t('value.firstPage')}
        disabled={paging || page <= 1}
        onClick={() => onPage(1)}
      >
        <ChevronsLeft size={13} />
      </IconButton>
      <IconButton
        label={t('value.prevPage')}
        disabled={paging || page <= 1}
        onClick={() => onPage(page - 1)}
      >
        <ChevronLeft size={13} />
      </IconButton>
      <PageJump page={page} pageCount={pageCount} onPage={onPage} disabled={paging} />
      <IconButton
        label={t('value.nextPage')}
        disabled={paging || page >= pageCount}
        onClick={() => onPage(page + 1)}
      >
        <ChevronRight size={13} />
      </IconButton>
      <IconButton
        label={t('value.lastPage')}
        disabled={paging || page >= pageCount}
        onClick={() => onPage(pageCount)}
      >
        <ChevronsRight size={13} />
      </IconButton>
    </div>
  );
}
