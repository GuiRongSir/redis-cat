import { Copy } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import {
  formatCoordinate,
  formatDistance,
  formatScore,
  looksEncoded,
} from '../lib/geo';
import { api, toIpcError } from '../lib/ipc';
import type { ConnectionProfile, GeoRow, IpcError, ValuePage } from '../lib/types';
import { isValueFilterActive } from '../lib/valueFilter';
import { useValueStore } from '../store/value';
import { useToastStore } from '../store/toast';
import { CollectionBar } from './CollectionBar';
import { CollectionTable, type TableColumn } from './CollectionTable';
import { GeoAddDialog } from './GeoAddDialog';
import { RowDeleteAction } from './RowDeleteConfirm';
import { ValueFilterBar } from './ValueFilterBar';
import { IconButton, Select } from './ui';

/** The sorted-set window the positions are read from. */
type ZSetPage = Extract<ValuePage, { kind: 'zset' }>;

interface GeoEditorProps {
  profile: ConnectionProfile;
  /** Inspector entry the writes go through, so a GEOADD refreshes the page it came from. */
  entryId: string;
  db: number;
  /** Named `keyName` because `key` is taken by React on the element itself. */
  keyName: string;
  /**
   * A geo index is a sorted set, so the members on screen and the scores their
   * positions were encoded into come from the same window the value view shows.
   */
  page: ZSetPage;
  /** The view switch, handed to the same toolbar the value view uses. */
  lead: ReactNode;
  paging: boolean;
  onPage: (page: number) => void;
}

/** One grid row: the position the server decoded, plus the score it decoded it from. */
interface GeoViewRow {
  member: string;
  longitude: number | null;
  latitude: number | null;
  distanceM: number | null;
  score: number | null;
  /** False when the score is too small to be a geohash, so the position is an artefact. */
  encoded: boolean;
}

/**
 * The geo reading of a sorted set: every member on screen, placed.
 *
 * Redis keeps a geo index as an ordinary sorted set, so nothing above this panel
 * can tell one from a leaderboard — `TYPE` answers `zset` for both, and the
 * server will decode a score of 1 into a corner of the grid without blinking.
 * That is why the raw score travels with each row: a position is offered as a
 * reading of the score, never as a replacement for it.
 */
export function GeoEditor({ profile, entryId, db, keyName, page, lead, paging, onPage }: GeoEditorProps) {
  const { t } = useTranslation();
  const readOnly = profile.readOnly;
  const pushToast = useToastStore((state) => state.push);
  const [reference, setReference] = useState<string | null>(null);
  // The position grid reads the same window the ranking does, so it is filtered
  // the same way: the key's members and scores are narrowed on the server, and
  // the coordinates are then decoded from what is left. Latitude and longitude
  // are read off each score, so there is nothing above them to filter.
  const loadFiltered = useValueStore((state) => state.loadFiltered);
  const appliedFilter = useValueStore((state) => state.entries[entryId]?.filter ?? null);
  const envelope = useValueStore((state) => state.entries[entryId]?.envelope ?? null);
  const filtering = isValueFilterActive(appliedFilter);

  const members = useMemo(() => page.items.map((entry) => entry.member), [page.items]);
  const [rows, setRows] = useState<GeoRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<IpcError | null>(null);

  // Requests are numbered so a reply to a page nobody is looking at any more
  // cannot land on top of the one that answered.
  const ticket = useRef(0);
  const load = useCallback(async () => {
    if (members.length === 0) {
      ticket.current += 1;
      setRows([]);
      setError(null);
      setLoading(false);
      return;
    }
    const request = ticket.current + 1;
    ticket.current = request;
    setLoading(true);
    try {
      const fetched = await api.geoRows(profile.id, db, keyName, members, reference ?? undefined);
      if (ticket.current !== request) {
        return;
      }
      setRows(fetched);
      setError(null);
    } catch (cause) {
      if (ticket.current !== request) {
        return;
      }
      setError(toIpcError(cause));
    } finally {
      if (ticket.current === request) {
        setLoading(false);
      }
    }
  }, [db, keyName, members, profile.id, reference]);

  useEffect(() => {
    void load();
  }, [load]);

  const grid = useMemo<GeoViewRow[]>(() => {
    const known = new Map(page.items.map((entry) => [entry.member, entry.score]));
    return (rows ?? []).map((row) => {
      const score = known.get(row.member) ?? null;
      return {
        member: row.member,
        longitude: row.longitude,
        latitude: row.latitude,
        distanceM: row.distanceM,
        score,
        encoded: looksEncoded(score),
      };
    });
  }, [page.items, rows]);

  // A reference chosen on another page is still a member the server can measure
  // from, so it stays offered even when the window no longer shows it.
  const referenceOptions = useMemo(() => {
    const names = members.slice();
    if (reference && !names.includes(reference)) {
      names.unshift(reference);
    }
    return [
      { value: '', label: t('geo.noReference') },
      ...names.map((name) => ({ value: name, label: name })),
    ];
  }, [members, reference, t]);

  const columns = useMemo<TableColumn<GeoViewRow>[]>(
    () => [
      {
        id: 'member',
        header: t('geo.colMember'),
        size: 180,
        minSize: 96,
        sortValue: (row) => row.member,
        render: (row) => <span title={row.member}>{row.member}</span>,
      },
      {
        id: 'lon',
        header: t('geo.colLongitude'),
        size: 116,
        minSize: 84,
        sortValue: (row) => row.longitude ?? 0,
        render: (row) => (
          <span className={row.encoded ? undefined : 'geo__doubt'}>
            {formatCoordinate(row.longitude)}
          </span>
        ),
      },
      {
        id: 'lat',
        header: t('geo.colLatitude'),
        size: 116,
        minSize: 84,
        sortValue: (row) => row.latitude ?? 0,
        render: (row) => (
          <span className={row.encoded ? undefined : 'geo__doubt'}>
            {formatCoordinate(row.latitude)}
          </span>
        ),
      },
      {
        id: 'distance',
        header: t('geo.colDistance'),
        size: 96,
        minSize: 72,
        sortValue: (row) => row.distanceM ?? 0,
        render: (row) => formatDistance(row.distanceM),
      },
      {
        id: 'score',
        header: t('geo.colScore'),
        sortValue: (row) => row.score ?? 0,
        // The one column with no width of its own: a geohash runs to seventeen
        // digits and is the reason this grid keeps the score at all.
        render: (row) => (
          <span data-tooltip={row.encoded ? undefined : t('geo.doubt')}>
            {formatScore(row.score)}
          </span>
        ),
      },
    ],
    [t],
  );

  const removeRow = useCallback(
    (row: GeoViewRow) => {
      void useValueStore.getState().write(entryId, { kind: 'zsetRemove', key: keyName, member: row.member });
    },
    [entryId, keyName],
  );

  const rowActions = useMemo(
    () => ({
      size: readOnly ? 34 : 62,
      render: (row: GeoViewRow) => (
        <>
          <IconButton
            className="ct__act"
            label={t('value.copyValue')}
            onClick={() => void copyToClipboard(`${row.longitude ?? ''},${row.latitude ?? ''}`)}
          >
            <Copy size={12} aria-hidden="true" />
          </IconButton>
          {!readOnly ? (
            <RowDeleteAction
              subject={row.member}
              label={t('value.deleteRow')}
              onConfirm={() => removeRow(row)}
            />
          ) : null}
        </>
      ),
    }),
    [readOnly, removeRow, t],
  );

  // Adding a position lives in a dialog, like the other collection editors.
  const [addOpen, setAddOpen] = useState(false);
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);

  function addPosition(position: {
    member: string;
    longitude: number;
    latitude: number;
    nx: boolean;
    reload: boolean;
  }) {
    void useValueStore
      .getState()
      .write(
        entryId,
        {
          kind: 'geoAdd',
          key: keyName,
          member: position.member,
          longitude: position.longitude,
          latitude: position.latitude,
          nx: position.nx,
        },
        { reload: position.reload },
      )
      .then((ok) => {
        if (!ok) {
          return;
        }
        setAddOpen(false);
        pushToast('success', t('geo.added', { member: position.member }));
      });
  }

  const pageSize = Math.max(1, page.end - page.start + 1);
  const totalPages = Math.max(1, Math.ceil(page.total / pageSize));
  const currentPage = Math.floor(page.start / pageSize) + 1;

  return (
    <div className="geo collection--framed">
      <CollectionBar
        lead={
          <>
            {lead}
            <span className="geo__ref">
              <Select
                size="small"
                value={reference ?? ''}
                options={referenceOptions}
                ariaLabel={t('geo.reference')}
                onChange={(next) => setReference(next === '' ? null : String(next))}
              />
            </span>
          </>
        }
        filter={
          <ValueFilterBar
            kind="zset"
            filter={appliedFilter}
            total={envelope?.meta.length ?? page.total}
            historyScope={`${entryId}|zset`}
            onApply={(next) => void loadFiltered(entryId, next)}
          />
        }
        matched={filtering ? envelope?.matched ?? page.total : null}
        total={page.total}
        allTotal={envelope?.meta.length ?? page.total}
        readOnly={readOnly}
        onInsert={readOnly ? undefined : () => setAddOpen(true)}
        paging={paging}
        page={currentPage}
        pageCount={totalPages}
        onPage={onPage}
      />

      {error ? <p className="value-panel__error">{error.message}</p> : null}

      <CollectionTable
        rows={grid}
        columns={columns}
        getRowId={(row) => row.member}
        selectedId={null}
        onSelect={() => undefined}
        busy={loading || paging}
        actions={rowActions}
      />

      {!readOnly ? (
        <GeoAddDialog
          open={addOpen}
          keyName={keyName}
          busy={saving}
          onCancel={() => setAddOpen(false)}
          onSave={addPosition}
        />
      ) : null}
    </div>
  );
}

