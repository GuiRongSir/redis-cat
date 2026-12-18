import { Segmented, Input } from 'antd';
import {
  Download,
  FileJson,
  FileSpreadsheet,
  GitCompare,
  Loader2,
  PanelLeft,
  Plug,
  Search,
} from 'lucide-react';
import { lazy, Suspense, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  diffInfo,
  diffJson,
  diffSheetRows,
  filterSections,
  parseInfo,
  summarizeDiff,
  type ConfigDiffKind,
  type ConfigDiffRow,
  type DiffInstance,
} from '../lib/configDiff';
import { baseName, exportFileName } from '../lib/export';
import { formatProfileEndpoint } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import type { ConnectionProfile, ConnectionRuntime, IpcError } from '../lib/types';
import { useColumnResize } from '../lib/useColumnResize';
import {
  useConfigDiffStore,
  type DiffFailure,
  type DiffViewMode,
} from '../store/configDiff';
import { useConnectionStore } from '../store/connections';
import { useToastStore } from '../store/toast';
import { useUiStore } from '../store/ui';
import { FilterMenu, MenuItem } from './FilterMenu';
import { ModulePage } from './ModulePage';
import { Badge, Button, Select } from './ui';
import type { SelectOption } from './ui';

// Monaco is heavy — the editor core, its workers and the palettes it offers — and
// this page is opened for its table far more often than for its raw view, so the
// diff editor is fetched the first time that view is chosen.
const TextDiffEditor = lazy(() =>
  import('./TextDiffEditor').then((module) => ({ default: module.TextDiffEditor })),
);

/** What the raw view shows while the editor chunk is on its way: the frame it
 *  will fill, so the switch does not drop an empty page under the filters. */
function DiffLoading() {
  return (
    <div className="configdiff__pending">
      <Loader2 size={15} className="spin" aria-hidden="true" />
    </div>
  );
}

const KIND_FILTERS: (ConfigDiffKind | 'all')[] = ['all', 'changed', 'onlyLeft', 'onlyRight'];

/** How the comparison is read: sorted into a table, or as the two reports came. */
const VIEW_MODES: DiffViewMode[] = ['table', 'raw'];

/** The address a reader knows the instance by, as the profile stores it. */
function addressOf(profile: ConnectionProfile): string {
  return formatProfileEndpoint(profile);
}

/** The order the page teaches the flow in before two instances are live. */
const GUIDE_STEPS = ['open', 'choose', 'read'] as const;

/**
 * The pair the demo draws: a run of fields that agree with three that moved,
 * which is what a reader meets the moment two servers of different builds are
 * compared. The rows are named exactly as `INFO` names them, so the demo reads
 * as a slice of the real answer.
 */
const DEMO_FIELDS: { param: string; left: string; right: string; moved: boolean }[] = [
  { param: 'redis_version', left: '6.2.6', right: '6.2.6', moved: false },
  { param: 'redis_mode', left: 'standalone', right: 'standalone', moved: false },
  { param: 'arch_bits', left: '64', right: '64', moved: false },
  { param: 'process_id', left: '75563', right: '57783', moved: true },
  { param: 'tcp_port', left: '6390', right: '6379', moved: true },
  { param: 'connected_clients', left: '2', right: '1', moved: true },
  { param: 'maxclients', left: '10000', right: '10000', moved: false },
  { param: 'hz', left: '10', right: '10', moved: false },
];

/**
 * The same pair as the raw view draws it: a line that moved is tinted on the
 * side it moved to — red where it left, green where it landed. Twelve lines
 * against the table's eight keep both panels the same height, because a line of
 * text is shorter than a row of the grid.
 */
const DEMO_RAW: { left: string[]; right: string[]; moved: boolean[] } = {
  left: [
    '# Server',
    'redis_version:6.2.6',
    'redis_mode:standalone',
    'arch_bits:64',
    'process_id:75563',
    'tcp_port:6390',
    'maxclients:10000',
    'connected_clients:2',
    'hz:10',
    'io_threads_active:0',
    'configured_hz:10',
    'lru_clock:15503103',
  ],
  right: [
    '# Server',
    'redis_version:6.2.6',
    'redis_mode:standalone',
    'arch_bits:64',
    'process_id:57783',
    'tcp_port:6379',
    'maxclients:10000',
    'connected_clients:1',
    'hz:10',
    'io_threads_active:0',
    'configured_hz:10',
    'lru_clock:15503103',
  ],
  moved: [false, false, false, false, true, true, false, true, false, false, false, false],
};

/**
 * Which value cell carries the mark. A pair that disagrees is tinted on both
 * sides — either column could be the one to look at — while a parameter only one
 * instance has is tinted where it exists, the empty side staying bare.
 */
function cellTone(row: ConfigDiffRow, side: 'left' | 'right'): string {
  if (row.kind === 'changed') {
    return ' configdiff__cell--changed';
  }
  if (row.kind === 'onlyLeft' && side === 'left') {
    return ' configdiff__cell--only';
  }
  if (row.kind === 'onlyRight' && side === 'right') {
    return ' configdiff__cell--only';
  }
  return '';
}

/**
 * Where two live instances disagree about themselves.
 *
 * Both are asked for `INFO` — the whole report, every section — and compared
 * field by field, keeping the server's own grouping so a difference reads
 * inside the part of the report it belongs to. Nothing here is written back:
 * this is a reading of two servers, not an edit of either.
 *
 * The table lays both answers out field by field, under the section each field
 * belongs to, tinting the value cells that disagree and leaving an agreement
 * bare. The second view hands the same two answers to the editor unparsed, for the
 * questions a table cannot answer — which section one instance has and the
 * other does not, or what a field the app has never heard of says.
 */
export function ConfigDiffPanel() {
  const resize = useColumnResize();
  const { t } = useTranslation();
  const profiles = useConnectionStore((state) => state.profiles);
  const runtimes = useConnectionStore((state) => state.runtimes);
  const connect = useConnectionStore((state) => state.connect);
  const pushToast = useToastStore((state) => state.push);
  /** The side whose session is being opened from the failure list. */
  const [connecting, setConnecting] = useState<string | null>(null);
  /** A file is on its way: the trigger steps back until the panel answers. */
  const [exporting, setExporting] = useState(false);

  const live = useMemo(
    () =>
      profiles
        .map((profile) => ({ profile, runtime: runtimes[profile.id] ?? null }))
        .filter((entry): entry is { profile: ConnectionProfile; runtime: ConnectionRuntime } =>
          Boolean(entry.runtime && entry.runtime.status === 'connected'),
        ),
    [profiles, runtimes],
  );

  // The pair, the reports, the filters and the view live in the store: this page
  // is unmounted whenever another module takes the main area, and a visit to
  // the connections list must not cost the reader the comparison they made.
  const {
    left,
    right,
    sides,
    loading,
    failures,
    search,
    kind,
    mode,
    setLeft,
    setRight,
    begin,
    settle,
    endLoading,
    setSearch,
    setKind,
    setMode,
  } = useConfigDiffStore();
  const setActivePanel = useUiStore((state) => state.setActivePanel);

  const connectionOptions: SelectOption[] = live.map((entry) => ({
    value: entry.profile.id,
    label: entry.profile.name,
  }));
  const nameOf = (id: string) => live.find((entry) => entry.profile.id === id)?.profile.name ?? '';
  const bothChosen = left !== '' && right !== '' && left !== right;

  /** Names the instances among a pair of settled calls that failed, and the
   *  address each of them answers at — a name alone can repeat across profiles. */
  function failuresOf(
    results: PromiseSettledResult<unknown>[],
    stage: DiffFailure['stage'],
  ): DiffFailure[] {
    const failed: DiffFailure[] = [];
    for (const [index, id] of [left, right].entries()) {
      const result = results[index]!;
      if (result.status !== 'rejected') {
        continue;
      }
      const profile = profiles.find((entry) => entry.id === id);
      failed.push({
        connectionId: id,
        side: index === 0 ? 'left' : 'right',
        name: profile?.name ?? '',
        address: profile ? addressOf(profile) : '',
        error: toIpcError(result.reason),
        stage,
      });
    }
    return failed;
  }

  /** The cause, said in the reader's language when it is one the client can
   *  tell apart; anything else keeps the server's own words. */
  function reasonOf(error: IpcError): string {
    switch (error.code) {
      case 'timeout':
        return t('configDiff.reason.timeout');
      case 'connectionRefused':
        return t('configDiff.reason.refused');
      case 'dnsFailed':
        return t('configDiff.reason.dns');
      case 'authFailed':
        return t('configDiff.reason.auth');
      case 'tlsError':
        return t('configDiff.reason.tls');
      case 'sshError':
        return t('configDiff.reason.ssh');
      default:
        return error.message;
    }
  }

  /** Open the failed side's session on the reader's press, then run the
   *  comparison they asked for. Nothing reconnects behind their back. */
  async function connectSide(failure: DiffFailure) {
    if (connecting) {
      return;
    }
    setConnecting(failure.connectionId);
    try {
      await connect(failure.connectionId);
    } catch (error) {
      pushToast(
        'error',
        t('configDiff.connectFailed', {
          side: failure.name || t(`configDiff.${failure.side}`),
          message: toIpcError(error).message,
        }),
      );
      return;
    } finally {
      setConnecting(null);
    }
    await onCompare();
  }

  async function onCompare() {
    if (!bothChosen) {
      return;
    }
    begin();
    try {
      // One round trip per side before the whole report is asked for. A session
      // the server dropped answers `PING` in a millisecond and `INFO` with a
      // timeout, so this is what turns "nothing happens" into "instance A is
      // gone" — and nothing is reconnected behind the reader's back.
      const probes = await Promise.allSettled([api.ping(left), api.ping(right)]);
      const unreachable = failuresOf(probes, 'probe');
      if (unreachable.length > 0) {
        settle(null, unreachable);
        return;
      }

      const reports = await Promise.allSettled([api.infoText(left), api.infoText(right)]);
      if (reports[0].status === 'fulfilled' && reports[1].status === 'fulfilled') {
        settle({ left: reports[0].value, right: reports[1].value }, []);
      } else {
        settle(null, failuresOf(reports, 'read'));
      }
    } finally {
      endLoading();
    }
  }

  const sections = useMemo(
    () => (sides ? diffInfo(parseInfo(sides.left), parseInfo(sides.right)) : null),
    [sides],
  );
  const summary = useMemo(
    () => (sections ? summarizeDiff(sections.flatMap((section) => section.rows)) : null),
    [sections],
  );
  const groups = useMemo(
    () =>
      sections
        ? filterSections(sections, kind, search).map((group) => ({
            ...group,
            differing: summarizeDiff(group.rows).differing,
          }))
        : [],
    [sections, kind, search],
  );

  const meta = summary ? (
    <span className="configdiff__meta mono">
      {t('configDiff.diffCount', { n: summary.differing.toLocaleString() })}
    </span>
  ) : null;

  /** The pair as a file names it: the name a reader picked, and the address it
   *  answers at — one name can be reused across profiles. */
  function instanceOf(id: string): DiffInstance {
    const profile = profiles.find((entry) => entry.id === id);
    return { name: profile?.name ?? '', address: profile ? addressOf(profile) : '' };
  }

  /**
   * Write out what the table is showing: the rows the filters left, in the
   * sections and the order the server printed them. The page leads with the
   * differences, so the file follows the filters rather than the whole report —
   * a reader exporting `only A` wants exactly those rows.
   */
  async function exportDiff(format: 'json' | 'xlsx') {
    const total = groups.reduce((count, group) => count + group.rows.length, 0);
    if (total === 0 || exporting) {
      return;
    }
    setExporting(true);
    try {
      const saved =
        format === 'xlsx'
          ? await api.exportXlsx({
              defaultName: exportFileName(Date.now(), 'xlsx', 'config-diff'),
              filterLabel: t('configDiff.xlsxFilter'),
              sheetName: t('configDiff.title'),
              headers: [
                t('configDiff.colSection'),
                t('configDiff.colParam'),
                t('configDiff.colKind'),
                instanceOf(left).name || t('configDiff.left'),
                instanceOf(right).name || t('configDiff.right'),
              ],
              rows: diffSheetRows(groups, (kind) => t(`configDiff.kind.${kind}`)),
            })
          : await api.exportJson({
              defaultName: exportFileName(Date.now(), 'json', 'config-diff'),
              filterLabel: t('configDiff.jsonFilter'),
              text: diffJson(groups, instanceOf(left), instanceOf(right)),
            });
      if (saved) {
        pushToast('success', t('configDiff.exported', { total, name: baseName(saved) }));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setExporting(false);
    }
  }

  return (
    <ModulePage
      icon={<GitCompare size={15} aria-hidden="true" />}
      title={t('configDiff.title')}
      meta={meta}
      className="configdiff"
    >
      {live.length < 2 ? (
        <div className="configdiff__body configdiff__body--guide">
          {/* Nothing to compare yet, so the page says what it is for: the three
              steps in order, then the two views drawn with the app's own marks
              (the same tinted cells, the same monospace), so the reader meets
              the comparison before making one. */}
          <div className="configdiff__lead-row">
            <h2 className="configdiff__lead">{t('configDiff.guideLead')}</h2>
            <div className="configdiff__lead-side">
              <span className="configdiff__progress mono">
                {t('configDiff.guideConnected', { n: live.length })}
              </span>
              <Button
                variant="primary"
                small
                icon={<PanelLeft size={13} aria-hidden="true" />}
                onClick={() => setActivePanel('connections')}
              >
                {t('configDiff.openList')}
              </Button>
            </div>
          </div>

          <ol className="configdiff__steps">
            {GUIDE_STEPS.map((step, index) => (
              <li key={step} className="configdiff__step">
                <span className="configdiff__step-no mono" aria-hidden="true">
                  {`0${index + 1}`}
                </span>
                <h3 className="configdiff__step-title">{t(`configDiff.guide.${step}.title`)}</h3>
                <p className="configdiff__step-body">{t(`configDiff.guide.${step}.body`)}</p>
              </li>
            ))}
          </ol>

          <section className="configdiff__demos" aria-label={t('configDiff.guideDemo')}>
            <figure className="configdiff__demo">
              <figcaption>{t('configDiff.mode.table')}</figcaption>
              <div className="configdiff__mock configdiff__mock--table">
                <div className="configdiff__mock-head">
                  <span>{t('configDiff.colParam')}</span>
                  <span>{t('configDiff.left')}</span>
                  <span>{t('configDiff.right')}</span>
                </div>
                <div className="configdiff__mock-group mono">
                  <span>SERVER</span>
                  <span>
                    {`${DEMO_FIELDS.filter((field) => field.moved).length} / ${DEMO_FIELDS.length}`}
                  </span>
                </div>
                {DEMO_FIELDS.map((field) => (
                  <div key={field.param} className="configdiff__mock-row">
                    <span className="configdiff__mock-param">
                      <span className="configdiff__mock-name">{field.param}</span>
                      {field.moved ? <Badge>{t('configDiff.kind.changed')}</Badge> : null}
                    </span>
                    <span
                      className={`mono configdiff__mock-value${
                        field.moved ? ' configdiff__mock-value--moved' : ''
                      }`}
                    >
                      {field.left}
                    </span>
                    <span
                      className={`mono configdiff__mock-value${
                        field.moved ? ' configdiff__mock-value--moved' : ''
                      }`}
                    >
                      {field.right}
                    </span>
                  </div>
                ))}
              </div>
            </figure>

            <figure className="configdiff__demo">
              <figcaption>{t('configDiff.mode.raw')}</figcaption>
              <div className="configdiff__mock configdiff__mock--raw">
                {(['left', 'right'] as const).map((side) => (
                  <div key={side} className="configdiff__mock-pane">
                    <div className="configdiff__mock-pane-head mono">
                      {t(side === 'left' ? 'configDiff.left' : 'configDiff.right')}
                    </div>
                    {DEMO_RAW[side].map((line, index) => (
                      <div
                        key={`${side}-${line}`}
                        className={`configdiff__mock-line mono${
                          DEMO_RAW.moved[index]
                            ? ` configdiff__mock-line--${side === 'left' ? 'left' : 'right'}`
                            : ''
                        }`}
                      >
                        <span className="configdiff__mock-ln">{5 + index}</span>
                        <span>{line}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </figure>
          </section>
        </div>
      ) : (
        <div className="configdiff__body">
          <div className="configdiff__bar">
            <div className="configdiff__end">
              <span className="configdiff__end-label">{t('configDiff.left')}</span>
              <Select
                ariaLabel={t('configDiff.left')}
                value={left || undefined}
                placeholder={t('configDiff.choose')}
                options={connectionOptions}
                onChange={(value) => setLeft(String(value))}
              />
            </div>
            <GitCompare className="configdiff__swap" size={16} aria-hidden="true" />
            <div className="configdiff__end">
              <span className="configdiff__end-label">{t('configDiff.right')}</span>
              <Select
                ariaLabel={t('configDiff.right')}
                value={right || undefined}
                placeholder={t('configDiff.choose')}
                options={connectionOptions}
                onChange={(value) => setRight(String(value))}
              />
            </div>
            <Button
              variant="primary"
              icon={
                loading ? (
                  <Loader2 size={13} className="spin" aria-hidden="true" />
                ) : (
                  <Search size={13} aria-hidden="true" />
                )
              }
              disabled={!bothChosen || loading}
              onClick={() => void onCompare()}
            >
              {t('configDiff.compare')}
            </Button>
          </div>

          {failures.length > 0 ? (
            <ul className="configdiff__failures">
              {failures.map((failure) => (
                <li
                  className="configdiff__failure"
                  key={`${failure.connectionId}-${failure.stage}`}
                >
                  <div className="configdiff__failure-head">
                    <span className="configdiff__failure-side">
                      {t(`configDiff.${failure.side}`)}
                    </span>
                    <span className="configdiff__failure-name">
                      {failure.name || t(`configDiff.${failure.side}`)}
                    </span>
                    {failure.address ? (
                      <span className="configdiff__failure-addr mono">{failure.address}</span>
                    ) : null}
                  </div>
                  <div className="configdiff__failure-row">
                    <span className="configdiff__failure-why">{reasonOf(failure.error)}</span>
                    {failure.stage === 'probe' ? (
                      <>
                        <Button
                          small
                          variant="secondary"
                          disabled={connecting !== null}
                          icon={
                            connecting === failure.connectionId ? (
                              <Loader2 size={12} className="spin" aria-hidden="true" />
                            ) : (
                              <Plug size={12} aria-hidden="true" />
                            )
                          }
                          onClick={() => void connectSide(failure)}
                        >
                          {t('configDiff.connectSide')}
                        </Button>
                        <span className="configdiff__failure-next">
                          {t('configDiff.connectThen')}
                        </span>
                      </>
                    ) : (
                      <Button
                        small
                        variant="secondary"
                        disabled={loading}
                        onClick={() => void onCompare()}
                      >
                        {t('common.retry')}
                      </Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          {sections && summary ? (
            <>
              <div className="configdiff__tools">
                <Segmented
                  aria-label={t('configDiff.view')}
                  value={mode}
                  options={VIEW_MODES.map((value) => ({
                    value,
                    label: t(`configDiff.mode.${value}`),
                  }))}
                  onChange={(value) => setMode(value as DiffViewMode)}
                />
                {mode === 'table' ? (
                  <>
                    <div className="config-search">
                      <Search size={13} aria-hidden="true" />
                      <Input
                        className="input"
                        variant="borderless"
                        type="text"
                        value={search}
                        placeholder={t('configDiff.search')}
                        aria-label={t('configDiff.search')}
                        onChange={(event) => setSearch(event.target.value)}
                      />
                    </div>
                    <Segmented
                      value={kind}
                      options={KIND_FILTERS.map((value) => ({
                        value,
                        label: t(`configDiff.kind.${value}`),
                      }))}
                      onChange={(value) => setKind(value as ConfigDiffKind | 'all')}
                    />
                    <FilterMenu
                      label={t('configDiff.export')}
                      current={t('configDiff.export')}
                      icon={<Download size={11} />}
                      triggerClassName="filter-btn--ghost"
                      disabled={groups.length === 0 || exporting}
                    >
                      <MenuItem
                        selected={false}
                        icon={<FileSpreadsheet size={11} />}
                        onSelect={() => void exportDiff('xlsx')}
                      >
                        {t('configDiff.exportExcel')}
                      </MenuItem>
                      <MenuItem
                        selected={false}
                        icon={<FileJson size={11} />}
                        onSelect={() => void exportDiff('json')}
                      >
                        {t('configDiff.exportJson')}
                      </MenuItem>
                    </FilterMenu>
                  </>
                ) : null}
              </div>

              {mode === 'raw' && sides ? (
                sides.left === sides.right ? (
                  <p className="configdiff__empty">{t('configDiff.identical')}</p>
                ) : (
                  <Suspense fallback={<DiffLoading />}>
                    <TextDiffEditor
                      original={sides.left}
                      modified={sides.right}
                      ariaLabel={`${nameOf(left)} / ${nameOf(right)}`}
                    />
                  </Suspense>
                )
              ) : summary.total === 0 ? (
                <p className="configdiff__empty">{t('configDiff.identical')}</p>
              ) : groups.length === 0 ? (
                <p className="configdiff__empty">{t('configDiff.noMatch')}</p>
              ) : (
                <div className="server-table-wrap">
                  <table ref={resize} className="server-table configdiff__table">
                    <thead>
                      <tr>
                        <th>{t('configDiff.colParam')}</th>
                        <th data-tooltip-when-clipped="">{nameOf(left)}</th>
                        <th data-tooltip-when-clipped="">{nameOf(right)}</th>
                      </tr>
                    </thead>
                    {groups.map((group) => (
                      <tbody key={group.name}>
                        <tr className="configdiff__group">
                          <th scope="colgroup" colSpan={3}>
                            <span className="configdiff__group-name">{group.name}</span>
                            {/* Different fields first, then every field the filter kept:
                                the two figures tell a reader whether the section moved. */}
                            <span className="configdiff__group-count mono">
                              {group.differing} / {group.rows.length}
                            </span>
                          </th>
                        </tr>
                        {group.rows.map((row) => (
                          <tr key={row.param}>
                            <td className="mono config-param">
                              {row.param}{' '}
                              {row.kind !== 'same' ? (
                                <Badge tone={row.kind === 'changed' ? 'accent' : 'muted'}>
                                  {t(`configDiff.kind.${row.kind}`)}
                                </Badge>
                              ) : null}
                            </td>
                            <td className={`mono configdiff__value${cellTone(row, 'left')}`}>
                              {row.left ?? <span className="configdiff__absent">—</span>}
                            </td>
                            <td className={`mono configdiff__value${cellTone(row, 'right')}`}>
                              {row.right ?? <span className="configdiff__absent">—</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    ))}
                  </table>
                </div>
              )}
            </>
          ) : null}
        </div>
      )}
    </ModulePage>
  );
}
