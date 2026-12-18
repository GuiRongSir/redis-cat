import {
  AlertTriangle,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Inbox,
  ListChecks,
  Loader2,
  RotateCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Input } from 'antd';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { baseName, exportFileName } from '../lib/export';
import { api, toIpcError } from '../lib/ipc';
import {
  filterSlowlog,
  formatDuration,
  formatSlowlogTime,
  slowlogClient,
  slowlogCommand,
  slowlogJson,
  slowlogSheetRows,
  sortSlowlog,
  SLOWLOG_SORTS,
  type SlowlogSort,
} from '../lib/slowlog';
import type { ConnectionProfile, IpcError, SlowlogEntry } from '../lib/types';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { FilterMenu, MenuItem } from './FilterMenu';
import { PageJump } from './PageJump';
import { IconButton, Select } from './ui';

interface SlowlogPanelProps {
  profile: ConnectionProfile;
}

/** Row identity, fixed so the grid does not rebuild on every keystroke. */
const rowId = (row: SlowlogEntry) => String(row.id);

/** Rows one page shows; the log the server hands over is short enough to cut here. */
const PAGE_SIZES = [50, 100, 200];

/**
 * The server's slow log for one connection, laid out the way the operation
 * history lays its records out: a line of tools over a real grid, where the
 * columns can be dragged and sorted, a row opens to give up what its cells cut
 * short, and ticking rows is how a subset gets copied or written out.
 *
 * The log is the server's: `SLOWLOG GET` hands the whole of it over in one
 * answer and `RESET` is the only way to take anything out of it. So the pages
 * are cut here, after the whole list has been ordered by whichever header is
 * sorted, and the filters run here rather than in a query.
 */
export function SlowlogPanel({ profile }: SlowlogPanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const readOnly = profile.readOnly;
  const id = profile.id;

  const [entries, setEntries] = useState<SlowlogEntry[] | null>(null);
  const [error, setError] = useState<IpcError | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [batchMode, setBatchMode] = useState(false);
  const [confirming, setConfirming] = useState<'none' | 'reset'>('none');
  const [exporting, setExporting] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [sort, setSort] = useState<SlowlogSort>({ id: null, desc: false });
  const refreshNonce = useViewRefresh(id, 'slowlog');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setEntries(await api.slowlogList(id));
      setError(null);
    } catch (cause) {
      setError(toIpcError(cause));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshNonce]);

  const visible = useMemo(
    () => (entries ? filterSlowlog(entries, query) : []),
    [entries, query],
  );
  const sorted = useMemo(() => sortSlowlog(visible, sort), [visible, sort]);
  const pageCount = Math.max(1, Math.ceil(sorted.length / pageSize));
  const page = Math.min(pageIndex, pageCount - 1);
  const pageStart = page * pageSize;
  const paged = sorted.slice(pageStart, pageStart + pageSize);
  const first = sorted.length === 0 ? 0 : pageStart + 1;
  const last = Math.min(sorted.length, pageStart + pageSize);

  // A search that hides most of the log must not strand the reader on a page
  // that is no longer there.
  useEffect(() => {
    setPageIndex(0);
  }, [query]);

  useEffect(() => {
    if (pageIndex > pageCount - 1) {
      setPageIndex(pageCount - 1);
    }
  }, [pageCount, pageIndex]);

  // The whole list is ordered before it is cut, so the grid only reports which
  // header to sort by rather than reordering the one page it was handed.
  const remoteSort = useMemo(
    () => ({
      id: sort.id,
      desc: sort.desc,
      onChange: (id: string | null, desc: boolean) => {
        setSort({ id, desc });
        setPageIndex(0);
      },
    }),
    [sort],
  );

  const checkedRows = useMemo(
    () => visible.filter((entry) => checkedIds.includes(String(entry.id))),
    [checkedIds, visible],
  );
  // Batch mode offers its bar before anything is ticked, so the reader can see
  // what the column is for; the actions wait for a row. Ticked rows are counted
  // from what is on the screen rather than from the ids, because `SLOWLOG RESET`
  // starts the ids over and a tick left behind could otherwise land on a different
  // entry.
  const nothingChecked = checkedRows.length === 0;

  const toggleExpand = useCallback((rowId: string) => {
    setExpandedId((current) => (current === rowId ? null : rowId));
  }, []);

  const renderDetail = useCallback(
    (row: SlowlogEntry) => <SlowlogDetail entry={row} />,
    [],
  );

  // A row cannot be deleted here, so the trailing column carries the one thing
  // a click on the row cannot do: take the command out to paste elsewhere.
  const rowActions = useMemo(
    () => ({
      size: 66,
      render: (row: SlowlogEntry) => (
        <IconButton
          className="ct__act"
          label={t('slowlog.copyCommand')}
          onClick={() => void copyToClipboard(slowlogCommand(row))}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      ),
    }),
    [t],
  );

  const selection = useMemo(
    () => (batchMode ? { checked: checkedIds, onChange: setCheckedIds } : undefined),
    [batchMode, checkedIds],
  );
  const detail = useMemo(() => ({ expandedId, render: renderDetail }), [expandedId, renderDetail]);

  // Every column is sized and sorted by what the server reported, so the grid
  // sorts in place: there is no query behind it to ask.
  const columns = useMemo<TableColumn<SlowlogEntry>[]>(
    () => [
      {
        id: 'time',
        header: t('slowlog.colTime'),
        // 19 monospace cells plus the row's padding: the stamp must never be
        // cut, since a clipped second is the same as no second at all.
        size: 162,
        minSize: 154,
        resizable: true,
        sortValue: SLOWLOG_SORTS.time,
        render: (row) => <span className="htext mono">{formatSlowlogTime(row.timeUnix)}</span>,
      },
      {
        id: 'duration',
        header: t('slowlog.colDuration'),
        size: 96,
        minSize: 72,
        resizable: true,
        sortValue: SLOWLOG_SORTS.duration,
        render: (row) => (
          <span className="hduration mono">{formatDuration(row.durationUs)}</span>
        ),
      },
      {
        id: 'client',
        header: t('slowlog.colClient'),
        // `127.0.0.1:52895` is the address a reader usually meets; a longer
        // one is cut with the rest of the cells and read in the opened row.
        size: 136,
        minSize: 120,
        resizable: true,
        sortValue: SLOWLOG_SORTS.client,
        render: (row) => <span className="htext mono">{slowlogClient(row)}</span>,
      },
      {
        id: 'command',
        header: t('slowlog.colCommand'),
        minSize: 200,
        resizable: true,
        sortValue: SLOWLOG_SORTS.command,
        render: (row) => <span className="htext mono">{slowlogCommand(row)}</span>,
      },
    ],
    [t],
  );

  async function handleReset() {
    try {
      await api.slowlogReset(id);
      pushToast('success', t('slowlog.resetDone'));
      setCheckedIds([]);
      setExpandedId(null);
      setPageIndex(0);
      await refresh();
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    }
  }

  function copyCommands() {
    if (nothingChecked) {
      return;
    }
    void copyToClipboard(checkedRows.map((entry) => slowlogCommand(entry)).join('\n'));
    pushToast('success', t('slowlog.copiedCommands', { total: checkedRows.length }));
  }

  function toggleBatchMode() {
    if (batchMode) {
      setCheckedIds([]);
    }
    setBatchMode(!batchMode);
  }

  /**
   * Write out what the reader was looking at — the ticked rows when any are
   * ticked, the filtered view otherwise — because that is the only answer to
   * what "export" means beside a grid with a filter on. Where it lands is the
   * save panel's answer, never ours, and a panel they dismiss leaves no word.
   */
  async function exportEntries(format: 'json' | 'xlsx') {
    const rows = batchMode && !nothingChecked ? checkedRows : visible;
    if (rows.length === 0 || exporting) {
      return;
    }
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'slowlog', profile.name),
              filterLabel: t('slowlog.xlsxFilter'),
              sheetName: t('slowlog.feed'),
              headers: [
                t('slowlog.colTime'),
                t('slowlog.colDuration'),
                t('slowlog.colClient'),
                t('slowlog.colCommand'),
              ],
              rows: slowlogSheetRows(rows),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json', 'slowlog', profile.name),
              filterLabel: t('slowlog.jsonFilter'),
              text: slowlogJson(rows),
            });
      if (saved) {
        pushToast('success', t('slowlog.exported', { total: rows.length, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="slowlog" aria-label={t('slowlog.title')}>
      <div className="sl-rail">
        <label className="module__search">
          <Search size={13} aria-hidden="true" />
          <Input
            className="input"
            variant="borderless"
            type="text"
            value={query}
            placeholder={t('slowlog.search')}
            aria-label={t('slowlog.search')}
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
          aria-label={t(batchMode ? 'slowlog.batchExit' : 'slowlog.batch')}
          data-tooltip={t(batchMode ? 'slowlog.batchExit' : 'slowlog.batch')}
          onClick={toggleBatchMode}
        >
          <ListChecks size={12} aria-hidden="true" />
          <span className="tool-btn__label">
            {t(batchMode ? 'slowlog.batchExit' : 'slowlog.batch')}
          </span>
        </button>
        <span className="sl-rail__count mono">
          {t('slowlog.count', { total: entries?.length ?? 0 })}
          {query && entries ? ` · ${t('slowlog.shown', { total: visible.length })}` : ''}
        </span>
        <FilterMenu
          label={t('slowlog.export')}
          current={t('slowlog.export')}
          icon={<Download size={11} />}
          triggerClassName="filter-btn--ghost"
          disabled={visible.length === 0 || exporting}
        >
          <MenuItem
            selected={false}
            icon={<FileSpreadsheet size={11} />}
            onSelect={() => void exportEntries('xlsx')}
          >
            {t('slowlog.exportExcel')}
          </MenuItem>
          <MenuItem
            selected={false}
            icon={<FileJson size={11} />}
            onSelect={() => void exportEntries('json')}
          >
            {t('slowlog.exportJson')}
          </MenuItem>
        </FilterMenu>
        <IconButton label={t('slowlog.refresh')} onClick={() => void refresh()} disabled={loading}>
          {loading ? (
            <Loader2 size={14} className="spin" aria-hidden="true" />
          ) : (
            <RotateCw size={14} aria-hidden="true" />
          )}
        </IconButton>
        {!readOnly ? (
          confirming === 'reset' ? (
            <span className="module__confirm">
              <button
                type="button"
                className="module__danger"
                onClick={() => {
                  setConfirming('none');
                  void handleReset();
                }}
              >
                <Check size={12} aria-hidden="true" />
                {t('slowlog.resetConfirm')}
              </button>
              <button type="button" className="module__ghost" onClick={() => setConfirming('none')}>
                {t('common.cancel')}
              </button>
            </span>
          ) : (
            <IconButton
              label={t('slowlog.reset')}
              data-tooltip={t('slowlog.reset')}
              onClick={() => setConfirming('reset')}
              disabled={!entries || entries.length === 0}
            >
              <Trash2 size={14} aria-hidden="true" />
            </IconButton>
          )
        ) : null}
      </div>

      {/* A reload that failed with rows still held is one line above the grid,
          not a grid swallowed whole: what is on the screen is still true of the
          server it was read from. */}
      {error && entries ? <p className="sl-note sl-note--error">{error.message}</p> : null}

      {loading && !entries ? (
        <div className="module__state">
          <Loader2 size={15} className="spin" aria-hidden="true" />
          <span>{t('common.loading')}</span>
        </div>
      ) : error && !entries ? (
        <div className="module__state module__state--error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{t('slowlog.loadFailed')}</span>
          <button type="button" className="link-button" onClick={() => void refresh()}>
            {t('common.retry')}
          </button>
        </div>
      ) : !entries || entries.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">{t('slowlog.empty')}</p>
        </div>
      ) : visible.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">{t('slowlog.noMatch')}</p>
        </div>
      ) : (
        <div className="hgrid">
          {batchMode ? (
            <div className="hbatch">
              <span className="hbatch__count">
                {t('slowlog.selected', { total: checkedRows.length })}
              </span>
              <button
                type="button"
                className="module__ghost"
                onClick={() => setCheckedIds([])}
                disabled={nothingChecked}
              >
                <X size={11} aria-hidden="true" />
                {t('slowlog.clearSelection')}
              </button>
              <button
                type="button"
                className="module__ghost"
                onClick={copyCommands}
                disabled={nothingChecked}
              >
                <Copy size={11} aria-hidden="true" />
                {t('slowlog.copyCommands')}
              </button>
              <FilterMenu
                label={t('slowlog.export')}
                current={t('slowlog.export')}
                icon={<Download size={11} />}
                triggerClassName="filter-btn--ghost"
                disabled={nothingChecked || exporting}
              >
                <MenuItem
                  selected={false}
                  icon={<FileSpreadsheet size={11} />}
                  onSelect={() => void exportEntries('xlsx')}
                >
                  {t('slowlog.exportExcel')}
                </MenuItem>
                <MenuItem
                  selected={false}
                  icon={<FileJson size={11} />}
                  onSelect={() => void exportEntries('json')}
                >
                  {t('slowlog.exportJson')}
                </MenuItem>
              </FilterMenu>
            </div>
          ) : null}
          <CollectionTable
            rows={paged}
            columns={columns}
            getRowId={rowId}
            selectedId={null}
            onSelect={toggleExpand}
            busy={loading}
            selection={selection}
            detail={detail}
            actions={rowActions}
            remoteSort={remoteSort}
          />
          <div className="hpager">
            <span className="hpager__count mono">
              {t('slowlog.range', { from: first, to: last, total: sorted.length })}
            </span>
            <label className="hpager__size">
              {t('slowlog.perPage')}
              <Select
                size="small"
                ariaLabel={t('slowlog.perPage')}
                value={pageSize}
                options={PAGE_SIZES.map((size) => ({ value: size, label: String(size) }))}
                popupMatchSelectWidth={false}
                onChange={(value) => {
                  setPageSize(Number(value));
                  setPageIndex(0);
                }}
              />
            </label>
            <PageJump
              page={page + 1}
              pageCount={pageCount}
              onPage={(next) => setPageIndex(next - 1)}
              info={t('slowlog.pageInfo', { page: page + 1, pages: pageCount })}
            />
            <IconButton
              label={t('value.firstPage')}
              disabled={page === 0}
              onClick={() => setPageIndex(0)}
            >
              <ChevronsLeft size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('slowlog.prevPage')}
              disabled={page === 0}
              onClick={() => setPageIndex(page - 1)}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('slowlog.nextPage')}
              disabled={page + 1 >= pageCount}
              onClick={() => setPageIndex(page + 1)}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('value.lastPage')}
              disabled={page + 1 >= pageCount}
              onClick={() => setPageIndex(pageCount - 1)}
            >
              <ChevronsRight size={14} aria-hidden="true" />
            </IconButton>
          </div>
        </div>
      )}
    </section>
  );
}

/** Opened row: the command in full, and the figures the columns scaled away. */
function SlowlogDetail({ entry }: { entry: SlowlogEntry }) {
  const { t } = useTranslation();
  return (
    <div className="hdetail">
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('slowlog.fieldCommand')}</span>
        <span className="hdetail__value mono">{slowlogCommand(entry)}</span>
        <IconButton
          className="ct__act"
          label={t('slowlog.copyCommand')}
          onClick={() => void copyToClipboard(slowlogCommand(entry))}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('slowlog.fieldArgs')}</span>
        <span className="hdetail__value mono">{entry.args.join(' · ')}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('slowlog.fieldDuration')}</span>
        <span className="hdetail__value mono">
          {`${(entry.durationUs / 1000).toFixed(3)} ms · ${entry.durationUs} µs`}
        </span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('slowlog.fieldTime')}</span>
        <span className="hdetail__value mono">{formatSlowlogTime(entry.timeUnix)}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('slowlog.fieldClient')}</span>
        <span className="hdetail__value mono">{slowlogClient(entry)}</span>
      </div>
    </div>
  );
}
