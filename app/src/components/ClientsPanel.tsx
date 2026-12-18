import {
  AlertTriangle,
  Copy,
  Download,
  FileJson,
  FileSpreadsheet,
  Inbox,
  ListChecks,
  Loader2,
  RotateCw,
  Search,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Input } from 'antd';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import {
  clientAge,
  clientIdValue,
  clientIdle,
  clientsJson,
  clientSeconds,
  clientSheetRows,
  filterClients,
} from '../lib/clients';
import { baseName, exportFileName } from '../lib/export';
import { api, toIpcError } from '../lib/ipc';
import type { ClientInfo, ConnectionProfile, IpcError } from '../lib/types';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { FilterMenu, MenuItem } from './FilterMenu';
import { RowConfirm, SUBJECT_SLOT } from './RowDeleteConfirm';
import { IconButton } from './ui';

interface ClientsPanelProps {
  profile: ConnectionProfile;
}

/** Row identity, fixed so the grid does not rebuild on every keystroke. */
const rowId = (row: ClientInfo) => row.id;

/**
 * The connections the server is holding right now, drawn inside the status
 * page's card rather than on a page of its own: a line of tools over a real grid,
 * where the columns can be dragged and sorted, a row opens to give up what its
 * cells cut short, and ticking rows is how a subset gets copied or written out.
 *
 * Two things this view has and the slow log has not. `age` and `idle` come back
 * as whole seconds, which is a figure to be read rather than scanned, so both are
 * spelled out — a clock up to a day, then days and hours — and sorted on the
 * number behind them. And a row can be
 * dropped: `CLIENT KILL` is destructive and per connection, so it stays a one-row
 * action that asks a question at the button it was pressed on, and the batch bar
 * is left with only copying and exporting.
 */
export function ClientsPanel({ profile }: ClientsPanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const readOnly = profile.readOnly;
  const id = profile.id;

  const [clients, setClients] = useState<ClientInfo[] | null>(null);
  const [error, setError] = useState<IpcError | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const [batchMode, setBatchMode] = useState(false);
  // The row whose kill button was pressed, and where that button sits: the
  // question hangs off it until the reader answers.
  const [confirming, setConfirming] = useState<{ client: ClientInfo; anchor: DOMRect } | null>(
    null,
  );
  const [exporting, setExporting] = useState(false);
  // The status page's own ↻ re-reads this list along with everything else on the
  // page, since the two are now one card.
  const refreshNonce = useViewRefresh(id, 'status');

  // A duration past a day is written as a day count plus the clock, and the day
  // unit has to come from the interface the way the status page takes it for the
  // server's own uptime.
  const dayLabel = t('clients.unitDays');

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setClients(await api.clientsList(id));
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

  // Any refresh re-reads the list; drop the question so it never targets a stale id.
  useEffect(() => {
    setConfirming(null);
  }, [refreshNonce]);

  const visible = useMemo(
    () => (clients ? filterClients(clients, query) : []),
    [clients, query],
  );
  // Counted from what is on screen rather than from the ticked ids: a connection
  // can go away between two refreshes, and a bar that says six are selected above
  // five rows would be asking the reader to find the missing one.
  const checkedRows = useMemo(
    () => visible.filter((client) => checkedIds.includes(client.id)),
    [checkedIds, visible],
  );
  const nothingChecked = checkedRows.length === 0;

  const toggleExpand = useCallback((rowId: string) => {
    setExpandedId((current) => (current === rowId ? null : rowId));
  }, []);

  const renderDetail = useCallback((row: ClientInfo) => <ClientDetail client={row} />, []);

  async function handleKill(client: ClientInfo) {
    // The row leaves the list before the server is asked, so a click on the
    // confirming button reads as the disconnect it promised; a kill the server
    // refused puts the row back through the reload below.
    setClients((current) => current?.filter((row) => row.id !== client.id) ?? null);
    setCheckedIds((current) => current.filter((checked) => checked !== client.id));
    setExpandedId((current) => (current === client.id ? null : current));
    try {
      await api.clientKill(id, client.id);
      pushToast('success', t('clients.killDone'));
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      // Read the list back either way: when the target is this app's own
      // connection, `CLIENT KILL` closes the socket its answer would have come
      // down, so a failed call can still mean the server dropped it.
      await refresh();
    }
  }

  // The one thing a click on the row cannot do. Read-only mode leaves the column
  // out entirely rather than showing a button that would refuse to work.
  const rowActions = useMemo(
    () =>
      readOnly
        ? undefined
        : {
            size: 66,
            render: (row: ClientInfo) => (
              <IconButton
                className="ct__act ct__act--danger"
                label={t('clients.kill')}
                onClick={(event) =>
                  setConfirming({
                    client: row,
                    anchor: event.currentTarget.getBoundingClientRect(),
                  })
                }
              >
                <X size={12} aria-hidden="true" />
              </IconButton>
            ),
          },
    [readOnly, t],
  );

  const selection = useMemo(
    () => (batchMode ? { checked: checkedIds, onChange: setCheckedIds } : undefined),
    [batchMode, checkedIds],
  );
  const detail = useMemo(() => ({ expandedId, render: renderDetail }), [expandedId, renderDetail]);

  // Every column sorts on what the server reported, so the grid sorts in place:
  // there is no query behind it to ask, and the two clocks sort on their seconds.
  const columns = useMemo<TableColumn<ClientInfo>[]>(
    () => [
      {
        id: 'id',
        header: 'id',
        size: 76,
        minSize: 60,
        resizable: true,
        sortValue: (row) => clientIdValue(row),
        render: (row) => <span className="mono">{row.id}</span>,
      },
      {
        id: 'addr',
        header: t('clients.colAddress'),
        size: 180,
        minSize: 120,
        resizable: true,
        sortValue: (row) => row.addr,
        render: (row) => <span className="mono">{row.addr}</span>,
      },
      {
        id: 'db',
        header: 'db',
        size: 54,
        minSize: 44,
        resizable: true,
        sortValue: (row) => clientSeconds(row.db),
        render: (row) => <span className="mono">{row.db}</span>,
      },
      {
        id: 'age',
        header: t('clients.colAge'),
        size: 124,
        minSize: 108,
        resizable: true,
        sortValue: (row) => clientSeconds(row.age),
        render: (row) => <span className="mono">{clientAge(row, dayLabel)}</span>,
      },
      {
        id: 'idle',
        header: t('clients.colIdle'),
        size: 124,
        minSize: 108,
        resizable: true,
        sortValue: (row) => clientSeconds(row.idle),
        render: (row) => <span className="hduration mono">{clientIdle(row, dayLabel)}</span>,
      },
      {
        id: 'cmd',
        header: t('clients.colCommand'),
        minSize: 132,
        resizable: true,
        sortValue: (row) => row.cmd,
        render: (row) => <span className="htext mono">{row.cmd || '—'}</span>,
      },
    ],
    [t, dayLabel],
  );

  function copyAddresses() {
    if (nothingChecked) {
      return;
    }
    void copyToClipboard(checkedRows.map((client) => client.addr).join('\n'));
    pushToast('success', t('clients.copiedAddrs', { total: checkedRows.length }));
  }

  function toggleBatchMode() {
    if (batchMode) {
      setCheckedIds([]);
    }
    setBatchMode(!batchMode);
  }

  /**
   * Write out what the reader was looking at — the ticked rows when any are
   * ticked, the filtered view otherwise. A client list is a snapshot of a moving
   * server, so the file names the moment it was taken rather than pretending to
   * describe what is connected now.
   */
  async function exportClients(format: 'json' | 'xlsx') {
    const rows = batchMode && !nothingChecked ? checkedRows : visible;
    if (rows.length === 0 || exporting) {
      return;
    }
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'clients', profile.name),
              filterLabel: t('clients.xlsxFilter'),
              sheetName: t('clients.feed'),
              headers: [
                'id',
                t('clients.colAddress'),
                'db',
                t('clients.colAge'),
                t('clients.colIdle'),
                t('clients.colCommand'),
              ],
              rows: clientSheetRows(rows, dayLabel),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json', 'clients', profile.name),
              filterLabel: t('clients.jsonFilter'),
              text: clientsJson(rows, dayLabel),
            });
      if (saved) {
        pushToast('success', t('clients.exported', { total: rows.length, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <section className="clients" aria-label={t('clients.title')}>
      <div className="cl-rail">
        <label className="module__search">
          <Search size={13} aria-hidden="true" />
          <Input
            className="input"
            variant="borderless"
            type="text"
            value={query}
            placeholder={t('clients.search')}
            aria-label={t('clients.search')}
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
          aria-label={t(batchMode ? 'clients.batchExit' : 'clients.batch')}
          data-tooltip={t(batchMode ? 'clients.batchExit' : 'clients.batch')}
          onClick={toggleBatchMode}
        >
          <ListChecks size={12} aria-hidden="true" />
          <span className="tool-btn__label">
            {t(batchMode ? 'clients.batchExit' : 'clients.batch')}
          </span>
        </button>
        <span className="cl-rail__count mono">
          {t('clients.count', { total: clients?.length ?? 0 })}
          {query && clients ? ` · ${t('clients.shown', { total: visible.length })}` : ''}
        </span>
        <FilterMenu
          label={t('clients.export')}
          current={t('clients.export')}
          icon={<Download size={11} />}
          triggerClassName="filter-btn--ghost"
          disabled={visible.length === 0 || exporting}
        >
          <MenuItem
            selected={false}
            icon={<FileSpreadsheet size={11} />}
            onSelect={() => void exportClients('xlsx')}
          >
            {t('clients.exportExcel')}
          </MenuItem>
          <MenuItem
            selected={false}
            icon={<FileJson size={11} />}
            onSelect={() => void exportClients('json')}
          >
            {t('clients.exportJson')}
          </MenuItem>
        </FilterMenu>
        <IconButton label={t('clients.refresh')} onClick={() => void refresh()} disabled={loading}>
          {loading ? (
            <Loader2 size={14} className="spin" aria-hidden="true" />
          ) : (
            <RotateCw size={14} aria-hidden="true" />
          )}
        </IconButton>
      </div>

      {/* A reload that failed with rows still held is one line above the grid, not
          a grid swallowed whole: those rows were true of the server a moment ago,
          and which client is still connected is exactly what the reader came to
          check. */}
      {error && clients ? <p className="cl-note cl-note--error">{error.message}</p> : null}

      {loading && !clients ? (
        <div className="module__state">
          <Loader2 size={15} className="spin" aria-hidden="true" />
          <span>{t('common.loading')}</span>
        </div>
      ) : error && !clients ? (
        <div className="module__state module__state--error" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{t('clients.loadFailed')}</span>
          <button type="button" className="link-button" onClick={() => void refresh()}>
            {t('common.retry')}
          </button>
        </div>
      ) : !clients || clients.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">{t('clients.empty')}</p>
        </div>
      ) : visible.length === 0 ? (
        <div className="module__empty">
          <Inbox size={22} aria-hidden="true" />
          <p className="module__empty-title">{t('clients.noMatch')}</p>
        </div>
      ) : (
        <div className="hgrid">
          {batchMode ? (
            <div className="hbatch">
              <span className="hbatch__count">
                {t('clients.selected', { total: checkedRows.length })}
              </span>
              <button
                type="button"
                className="module__ghost"
                onClick={() => setCheckedIds([])}
                disabled={nothingChecked}
              >
                <X size={11} aria-hidden="true" />
                {t('clients.clearSelection')}
              </button>
              <button
                type="button"
                className="module__ghost"
                onClick={copyAddresses}
                disabled={nothingChecked}
              >
                <Copy size={11} aria-hidden="true" />
                {t('clients.copyAddrs')}
              </button>
              <FilterMenu
                label={t('clients.export')}
                current={t('clients.export')}
                icon={<Download size={11} />}
                triggerClassName="filter-btn--ghost"
                disabled={nothingChecked || exporting}
              >
                <MenuItem
                  selected={false}
                  icon={<FileSpreadsheet size={11} />}
                  onSelect={() => void exportClients('xlsx')}
                >
                  {t('clients.exportExcel')}
                </MenuItem>
                <MenuItem
                  selected={false}
                  icon={<FileJson size={11} />}
                  onSelect={() => void exportClients('json')}
                >
                  {t('clients.exportJson')}
                </MenuItem>
              </FilterMenu>
            </div>
          ) : null}
          <CollectionTable
            rows={visible}
            columns={columns}
            getRowId={rowId}
            selectedId={null}
            onSelect={toggleExpand}
            busy={loading}
            selection={selection}
            detail={detail}
            actions={rowActions}
          />
        </div>
      )}

      {confirming ? (
        <RowConfirm
          anchor={confirming.anchor}
          label={t('clients.kill')}
          subject={confirming.client.addr}
          question={t('clients.killQuestion', { subject: SUBJECT_SLOT })}
          confirmLabel={t('clients.killConfirm')}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const target = confirming.client;
            setConfirming(null);
            void handleKill(target);
          }}
        />
      ) : null}
    </section>
  );
}

/** Opened row: the fields the grid has no column for, and the seconds behind the durations. */
function ClientDetail({ client }: { client: ClientInfo }) {
  const { t } = useTranslation();
  const dayLabel = t('clients.unitDays');
  return (
    <div className="hdetail">
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('clients.colAddress')}</span>
        <span className="hdetail__value mono">{client.addr}</span>
        <IconButton
          className="ct__act"
          label={t('clients.copyAddr')}
          onClick={() => void copyToClipboard(client.addr)}
        >
          <Copy size={12} aria-hidden="true" />
        </IconButton>
      </div>
      <div className="hdetail__field hdetail__field--wide">
        <span className="hdetail__label">{t('clients.colCommand')}</span>
        <span className="hdetail__value mono">{client.cmd || '—'}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('clients.colName')}</span>
        <span className="hdetail__value mono">{client.name || '—'}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('clients.fieldFlags')}</span>
        <span className="hdetail__value mono">{client.flags || '—'}</span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('clients.colAge')}</span>
        <span className="hdetail__value mono">
          {`${clientAge(client, dayLabel)} · ${clientSeconds(client.age)} s`}
        </span>
      </div>
      <div className="hdetail__field">
        <span className="hdetail__label">{t('clients.colIdle')}</span>
        <span className="hdetail__value mono">
          {`${clientIdle(client, dayLabel)} · ${clientSeconds(client.idle)} s`}
        </span>
      </div>
    </div>
  );
}
