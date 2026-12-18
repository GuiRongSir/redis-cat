import {
  AlertTriangle,
  Check,
  ChevronLeft,
  Clock,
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
  RotateCcw,
  RotateCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Input } from 'antd';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../../lib/clipboard';
import {
  baseName,
  exportFileName,
  historyJson,
  historySheetRows,
} from '../../lib/export';
import {
  formatShortTime,
  formatTimestamp,
  isFilterDirty,
  isFilterPending,
  kindLabelKey,
} from '../../lib/history';
import { api, toIpcError } from '../../lib/ipc';
import {
  HISTORY_PAGE_SIZES,
  type HistorySort,
  type OperationRecord,
  type OperationStatus,
} from '../../lib/types';
import { useConnectionStore } from '../../store/connections';
import { useHistoryStore } from '../../store/history';
import { useGroupStore } from '../../store/groups';
import { useToastStore } from '../../store/toast';
import { CollectionTable, type TableColumn } from '../CollectionTable';
import { FilterMenu, MenuItem } from '../FilterMenu';
import { HistoryFilter } from '../HistoryFilter';
import { IconButton, Select } from '../ui';
import { PageJump } from '../PageJump';
import { ModulePage } from '../ModulePage';

/** Row identity, fixed so the grid does not rebuild on every keystroke. */
const rowId = (row: OperationRecord) => row.id;

/**
 * Operation history as a real grid: filtering, sorting and paging all happen in
 * SQLite, so the page holds whatever it shows and nothing more. The head is a
 * form rather than a set of switches — nothing is re-queried until the search
 * button runs what the controls are set to. Rows tick once batch mode is on,
 * and opening one gives the full record.
 */
export function HistoryPage() {
  const { t, i18n } = useTranslation();
  const profiles = useConnectionStore((state) => state.profiles);
  const groups = useGroupStore((state) => state.groups);
  const pushToast = useToastStore((state) => state.push);

  const rows = useHistoryStore((state) => state.rows);
  const total = useHistoryStore((state) => state.total);
  const loading = useHistoryStore((state) => state.loading);
  const error = useHistoryStore((state) => state.error);
  const filter = useHistoryStore((state) => state.filter);
  const applied = useHistoryStore((state) => state.applied);
  const pageIndex = useHistoryStore((state) => state.pageIndex);
  const pageSize = useHistoryStore((state) => state.pageSize);
  const sort = useHistoryStore((state) => state.sort);
  const checkedIds = useHistoryStore((state) => state.checkedIds);
  const patchFilter = useHistoryStore((state) => state.patchFilter);
  const applyFilter = useHistoryStore((state) => state.applyFilter);
  const resetFilter = useHistoryStore((state) => state.resetFilter);
  const reload = useHistoryStore((state) => state.reload);
  const setPageIndex = useHistoryStore((state) => state.setPageIndex);
  const setPageSize = useHistoryStore((state) => state.setPageSize);
  const setSort = useHistoryStore((state) => state.setSort);
  const setChecked = useHistoryStore((state) => state.setChecked);
  const remove = useHistoryStore((state) => state.remove);
  const clear = useHistoryStore((state) => state.clear);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'none' | 'clear' | 'batch'>('none');
  // Ticking is an opt-in: the checkbox column only exists while it is on.
  const [batchMode, setBatchMode] = useState(false);
  // One save panel at a time; a second click while one is open asks for nothing.
  const [exporting, setExporting] = useState(false);
  // So a repeated failure is only announced once, not on every render.
  const toldAbout = useRef<string | null>(null);

  useEffect(() => {
    void reload();
  }, [reload]);

  // A grid that still shows its stale page has no other way to say the query
  // behind it failed.
  useEffect(() => {
    if (error && error !== toldAbout.current) {
      pushToast('error', error);
    }
    toldAbout.current = error;
  }, [error, pushToast]);

  function toggleBatchMode() {
    if (batchMode) {
      setChecked([]);
    }
    setBatchMode(!batchMode);
  }

  // `dirty` is the controls holding a filter, `pending` is those controls
  // having outrun the grid. Only the second one is worth a button highlight.
  const dirty = useMemo(() => isFilterDirty(filter), [filter]);
  const appliedDirty = useMemo(() => isFilterDirty(applied), [applied]);
  const pending = useMemo(() => isFilterPending(filter, applied), [applied, filter]);
  const checkedRows = useMemo(
    () => rows.filter((row) => checkedIds.includes(row.id)),
    [checkedIds, rows],
  );

  // The grid rebuilds its cells whenever a column or a slot function changes
  // identity, so everything it is handed is pinned here.
  const toggleExpand = useCallback((id: string) => {
    setExpandedId((current) => (current === id ? null : id));
  }, []);

  const removeRows = useCallback(
    async (ids: string[]) => {
      setExpandedId((current) => (ids.includes(current ?? '') ? null : current));
      await remove(ids);
    },
    [remove],
  );

  const renderDetail = useCallback((row: OperationRecord) => <HistoryDetail row={row} />, []);

  // Opening a row is what a click on it already does, so the column is left with
  // the one thing a click cannot do: drop the record.
  const rowActions = useMemo(
    () => ({
      // Wide enough for the header word in either locale — "Actions" is the
      // longer of the two; the one button it holds stays flush with the edge.
      size: 66,
      render: (row: OperationRecord) => (
        <IconButton
          className="ct__act ct__act--danger"
          label={t('history.deleteRow')}
          onClick={() => void removeRows([row.id])}
        >
          <Trash2 size={12} aria-hidden="true" />
        </IconButton>
      ),
    }),
    [removeRows, t],
  );

  // The checkbox column is the whole point of batch mode, so it only exists in it.
  const selection = useMemo(
    () => (batchMode ? { checked: checkedIds, onChange: setChecked } : undefined),
    [batchMode, checkedIds, setChecked],
  );
  const detail = useMemo(() => ({ expandedId, render: renderDetail }), [expandedId, renderDetail]);

  const remoteSort = useMemo(
    () => ({
      id: sort?.id ?? null,
      desc: sort?.desc ?? false,
      onChange: (id: string | null, desc: boolean) => setSort(id as HistorySort | null, desc),
    }),
    [setSort, sort],
  );

  function copyKeys() {
    const keys = checkedRows.map((row) => row.key).filter((key): key is string => !!key);
    if (keys.length === 0) {
      pushToast('info', t('history.noKeys'));
      return;
    }
    void copyToClipboard(keys.join('\n'));
    pushToast('success', t('history.copiedKeys', { total: keys.length }));
  }

  /**
   * Write the ticked records out as a workbook or a document. Where they land is
   * the save panel's answer, never ours: the request carries a suggested name and
   * the content, and the path comes back from the system dialog. A panel the user
   * dismisses is not a failure, so it leaves without a word.
   */
  async function exportRows(format: 'json' | 'xlsx') {
    if (checkedRows.length === 0 || exporting) {
      return;
    }
    const labels = {
      header: [
        t('history.colKind'),
        t('history.colStatus'),
        t('history.colKey'),
        t('history.colDetail'),
        t('history.colConn'),
        t('history.colDb'),
        t('history.colTime'),
      ],
      kind: (kind: string) => t(`history.kind.${kindLabelKey(kind)}`),
      status: (status: OperationStatus) =>
        status === 'ok' ? t('history.statusOk') : t('history.statusError'),
    };
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx'),
              filterLabel: t('history.xlsxFilter'),
              sheetName: t('history.title'),
              headers: labels.header,
              rows: historySheetRows(checkedRows, labels),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json'),
              filterLabel: t('history.jsonFilter'),
              text: historyJson(checkedRows),
            });
      if (saved) {
        pushToast(
          'success',
          t('history.exported', { total: checkedRows.length, name: baseName(saved) }),
        );
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  const columns = useMemo<TableColumn<OperationRecord>[]>(
    () => [
      {
        id: 'kind',
        header: t('history.colKind'),
        size: 126,
        minSize: 96,
        sortValue: (row) => row.kind,
        render: (row) => (
          <span className="hkind">{t(`history.kind.${kindLabelKey(row.kind)}`)}</span>
        ),
      },
      {
        id: 'status',
        header: t('history.colStatus'),
        size: 66,
        minSize: 52,
        sortValue: (row) => row.status,
        // One pip carries what used to be a word and an icon: red or green is
        // the whole answer, and a log is scanned for it rather than read.
        render: (row) => {
          const label = row.status === 'ok' ? t('history.statusOk') : t('history.statusError');
          return (
            <span
              className={`hstat hstat--${row.status}`}
              role="img"
              aria-label={label}
              data-tooltip={label}
            />
          );
        },
      },
      {
        id: 'key',
        header: t('history.colKey'),
        minSize: 150,
        resizable: true,
        sortValue: (row) => row.key ?? '',
        render: (row) => <span className="htext mono">{row.key ?? '—'}</span>,
      },
      {
        id: 'detail',
        header: t('history.colDetail'),
        minSize: 140,
        resizable: true,
        render: (row) => <span className="htext htext--dim">{row.detail ?? ''}</span>,
      },
      {
        id: 'connName',
        header: t('history.colConn'),
        size: 158,
        minSize: 110,
        sortValue: (row) => row.connName,
        render: (row) => {
          const color = profiles.find((profile) => profile.id === row.connId)?.color ?? null;
          return (
            <span className="hconn">
              <span
                className="hconn__dot"
                style={{ '--conn-color': color } as CSSProperties}
                aria-hidden="true"
              />
              {row.connName}
            </span>
          );
        },
      },
      {
        id: 'db',
        header: t('history.colDb'),
        size: 62,
        minSize: 52,
        sortValue: (row) => row.db,
        render: (row) => `db${row.db}`,
      },
      {
        id: 'createdAt',
        header: t('history.colTime'),
        // Same rule as the Actions column above: width for whichever locale is
        // longer. `formatShortTime` asks Intl for 2-digit month/day/hour/minute
        // and second, and the English answer carries a meridiem the Chinese one
        // hasn't — `10/30 23:05:07` is 14 glyphs, `10/30, 11:05:07 PM` is 19.
        // Measured in the grid's own font the longer form needs about 160px, so
        // the column holds that and the AM/PM never gets lopped off.
        size: 172,
        minSize: 164,
        sortValue: (row) => row.createdAt,
        render: (row) => formatShortTime(row.createdAt, i18n.language),
      },
    ],
    [i18n.language, profiles, t],
  );

  const tools = (
    <>
      <HistoryFilter
        filter={filter}
        profiles={profiles}
        groups={groups}
        onApply={(next) => patchFilter(next)}
      />
      <label className="module__search">
        <Search size={13} aria-hidden="true" />
        <Input
          className="input"
          variant="borderless"
          type="text"
          value={filter.search}
          placeholder={t('history.search')}
          aria-label={t('history.search')}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => patchFilter({ search: event.target.value })}
          onKeyDown={(event) => {
            // Enter runs what the head is set to, Escape only empties the field.
            // Both take the key so the page does not close underneath.
            if (event.key === 'Enter') {
              event.preventDefault();
              applyFilter();
            } else if (event.key === 'Escape' && filter.search) {
              event.preventDefault();
              patchFilter({ search: '' });
            }
          }}
        />
        {filter.search ? (
          <button
            type="button"
            className="module__search-clear"
            aria-label={t('module.clearSearch')}
            data-tooltip={t('module.clearSearch')}
            onClick={() => patchFilter({ search: '' })}
          >
            <X size={11} aria-hidden="true" />
          </button>
        ) : null}
      </label>
      <button
        type="button"
        className={`tool-btn${batchMode ? ' tool-btn--on' : ''}`}
        aria-pressed={batchMode}
        aria-label={t(batchMode ? 'history.batchExit' : 'history.batch')}
        data-tooltip={t(batchMode ? 'history.batchExit' : 'history.batch')}
        onClick={toggleBatchMode}
      >
        <ListChecks size={12} aria-hidden="true" />
        <span className="tool-btn__label">
          {t(batchMode ? 'history.batchExit' : 'history.batch')}
        </span>
      </button>
      {/* Stands out only while the grid is behind the controls, which is the one
          time a click here does something. */}
      <button
        type="button"
        className={`tool-btn${pending ? ' tool-btn--go' : ''}`}
        aria-label={t('history.searchAction')}
        data-tooltip={t('history.searchAction')}
        onClick={applyFilter}
      >
        <Search size={12} aria-hidden="true" />
        <span className="tool-btn__label">{t('history.searchAction')}</span>
      </button>
      <button
        type="button"
        className="module__ghost filter-reset"
        aria-label={t('history.reset')}
        data-tooltip={t('history.reset')}
        onClick={resetFilter}
        disabled={!dirty}
      >
        <RotateCcw size={11} aria-hidden="true" />
        <span className="tool-btn__label">{t('history.reset')}</span>
      </button>
      {/* The query the grid already answered, asked again: operations pile up
          while the page is open. A bare glyph among the row's other glyphs, its
          name carried by the tooltip rather than by the width of a word. */}
      <IconButton label={t('history.refresh')} onClick={() => void reload()}>
        {loading ? (
          <Loader2 size={14} className="spin" aria-hidden="true" />
        ) : (
          <RotateCw size={14} aria-hidden="true" />
        )}
      </IconButton>
      {confirming === 'clear' ? (
        <span className="module__confirm">
          <button
            type="button"
            className="module__danger"
            onClick={() => {
              setConfirming('none');
              void clear();
            }}
          >
            <Check size={12} aria-hidden="true" />
            {t('history.clearConfirm')}
          </button>
          <button type="button" className="module__ghost" onClick={() => setConfirming('none')}>
            {t('common.cancel')}
          </button>
        </span>
      ) : (
        <IconButton
          label={applied.connId ? t('history.clearScoped') : t('history.clear')}
          onClick={() => setConfirming('clear')}
          disabled={total === 0}
        >
          <Trash2 size={14} aria-hidden="true" />
        </IconButton>
      )}
    </>
  );

  const first = total === 0 ? 0 : pageIndex * pageSize + 1;
  const last = Math.min(total, (pageIndex + 1) * pageSize);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  // Batch mode offers its bar before anything is ticked, so the reader can see
  // what the column is for; the actions wait for a row.
  const nothingChecked = checkedIds.length === 0;

  return (
    <ModulePage
      className="module--history"
      icon={<Clock size={14} aria-hidden="true" />}
      title={t('history.title')}
      tools={tools}
    >
      {loading && rows.length === 0 ? (
        <div className="module__state">
          <Loader2 size={15} className="spin" aria-hidden="true" />
          <span>{t('common.loading')}</span>
        </div>
      ) : error && rows.length === 0 ? (
        <div className="module__state module__state--error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{t('history.loadFailed')}</span>
          <button type="button" className="link-button" onClick={() => void reload()}>
            {t('common.retry')}
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">
            {appliedDirty ? t('history.noMatch') : t('history.empty.title')}
          </p>
          {appliedDirty ? null : <p className="module__empty-body">{t('history.empty.body')}</p>}
        </div>
      ) : (
        <div className="hgrid">
          {batchMode ? (
            <div className="hbatch">
              <span className="hbatch__count">
                {t('history.selected', { total: checkedIds.length })}
              </span>
              <button
                type="button"
                className="module__ghost"
                onClick={() => setChecked([])}
                disabled={nothingChecked}
              >
                <X size={11} aria-hidden="true" />
                {t('history.clearSelection')}
              </button>
              <button
                type="button"
                className="module__ghost"
                onClick={copyKeys}
                disabled={nothingChecked}
              >
                <Copy size={11} aria-hidden="true" />
                {t('history.copyKeys')}
              </button>
              {/* One action asking for two things in turn: the ticked records and
                  the shape they should come out in. */}
              <FilterMenu
                label={t('history.export')}
                current={t('history.export')}
                icon={<Download size={11} />}
                triggerClassName="filter-btn--ghost"
                disabled={nothingChecked || exporting}
              >
                <MenuItem
                  selected={false}
                  icon={<FileSpreadsheet size={11} />}
                  onSelect={() => void exportRows('xlsx')}
                >
                  {t('history.exportExcel')}
                </MenuItem>
                <MenuItem
                  selected={false}
                  icon={<FileJson size={11} />}
                  onSelect={() => void exportRows('json')}
                >
                  {t('history.exportJson')}
                </MenuItem>
              </FilterMenu>
              {confirming === 'batch' ? (
                <span className="module__confirm">
                  <button
                    type="button"
                    className="module__danger"
                    onClick={() => {
                      setConfirming('none');
                      void removeRows(checkedIds);
                    }}
                  >
                    <Check size={12} aria-hidden="true" />
                    {t('history.deleteConfirm', { total: checkedIds.length })}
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
                  {t('history.deleteSelected')}
                </button>
              )}
            </div>
          ) : null}
          <CollectionTable
            rows={rows}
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
              {t('history.range', { from: first, to: last, total })}
            </span>
            {loading ? (
              <Loader2 size={13} className="spin" aria-hidden="true" />
            ) : null}
            {/* A three-digit page size needs more than the caption's width: the
                trigger is widened in CSS, and the menu is measured by its own
                options so "200" never comes out as an ellipsis. */}
            <label className="hpager__size">
              {t('history.perPage')}
              <Select
                size="small"
                ariaLabel={t('history.perPage')}
                value={pageSize}
                options={HISTORY_PAGE_SIZES.map((size) => ({ value: size, label: String(size) }))}
                popupMatchSelectWidth={false}
                onChange={(value) => setPageSize(Number(value))}
              />
            </label>
            <PageJump
              page={pageIndex + 1}
              pageCount={pageCount}
              onPage={(next) => setPageIndex(next - 1)}
              info={t('history.pageInfo', { page: pageIndex + 1, pages: pageCount })}
              disabled={loading}
            />
            <IconButton
              label={t('value.firstPage')}
              disabled={pageIndex === 0 || loading}
              onClick={() => setPageIndex(0)}
            >
              <ChevronsLeft size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('history.prevPage')}
              disabled={pageIndex === 0 || loading}
              onClick={() => setPageIndex(pageIndex - 1)}
            >
              <ChevronLeft size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('history.nextPage')}
              disabled={pageIndex + 1 >= pageCount || loading}
              onClick={() => setPageIndex(pageIndex + 1)}
            >
              <ChevronRight size={14} aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('value.lastPage')}
              disabled={pageIndex + 1 >= pageCount || loading}
              onClick={() => setPageIndex(pageCount - 1)}
            >
              <ChevronsRight size={14} aria-hidden="true" />
            </IconButton>
          </div>
        </div>
      )}
    </ModulePage>
  );
}

/** Opened row: the fields a truncated column could not show in full. */
function HistoryDetail({ row }: { row: OperationRecord }) {
  const { t, i18n } = useTranslation();
  return (
    <div className="hdetail">
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('history.fieldKey')}</span>
        <span className="hdetail__value mono">{row.key ?? '—'}</span>
        {row.key ? (
          <IconButton
            className="ct__act"
            label={t('history.copyKey')}
            onClick={() => void copyToClipboard(row.key ?? '')}
          >
            <Copy size={12} aria-hidden="true" />
          </IconButton>
        ) : null}
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('history.fieldDetail')}</span>
        <span className="hdetail__value mono">{row.detail ?? '—'}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('history.fieldConn')}</span>
        <span className="hdetail__value">{`${row.connName} · db${row.db}`}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('history.fieldTime')}</span>
        <span className="hdetail__value mono">{formatTimestamp(row.createdAt, i18n.language)}</span>
      </div>
    </div>
  );
}
