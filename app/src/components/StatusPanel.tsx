import { Input, Tabs } from 'antd';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  RotateCw,
  Search,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { parseInfo } from '../lib/configDiff';
import { api, toIpcError } from '../lib/ipc';
import { formatBytes, formatUptime, PATH_MASK } from '../lib/format';
import type { ConnectionProfile, IpcError, MetricSample, ServerStatus } from '../lib/types';
import { useColumnResize } from '../lib/useColumnResize';
import { useViewRefresh, useWorkspaceStore } from '../store/workspace';
import { AnalysisPanel } from './AnalysisPanel';
import { ClientsPanel } from './ClientsPanel';
import { MaintenancePanel } from './MaintenancePanel';
import { MetricChart } from './MetricChart';
import { Badge, IconButton, Switch } from './ui';

interface StatusPanelProps {
  profile: ConnectionProfile;
}

/** Five readings of the same server: what it is doing, what it is set to, who
 *  is connected to it, where its keys and memory went, and the writes that
 *  reach its disk. The client list lives here rather than on a page of its own
 *  — it answers the same question the roll-up above it asks. */
type StatusTab = 'activity' | 'config' | 'clients' | 'analysis' | 'maintain';
const STATUS_TABS: StatusTab[] = ['activity', 'config', 'clients', 'analysis', 'maintain'];

/**
 * How often the charts are fed. A tile shows the last thirty seconds, so this is
 * roughly thirty readings inside the window; the backend ring keeps two minutes
 * of them, which is slack for a slow `INFO`. The poll waits for the one before
 * it, so a slow round trip stretches the gap rather than stacking requests up.
 */
const POLL_INTERVAL_MS = 1_000;

/**
 * What the cadence field takes: digits, at most three, and never below one —
 * a `0` lands as `1` the moment it is typed. A field emptied mid-edit is left
 * empty so the next digit has somewhere to land; the cadence reads that as one.
 */
function settleIntervalText(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 3);
  if (digits === '') {
    return '';
  }
  return String(Math.min(600, Math.max(1, Number(digits))));
}

/**
 * Server roll-up for one connection: identity badges plus the four headline
 * metrics, and the last thirty seconds of each as a chart. The roll-up is one
 * `INFO` round trip per refresh; the charts ask for one a second while this
 * page is open and stop asking the moment it is not.
 */
export function StatusPanel({ profile }: StatusPanelProps) {
  const { t } = useTranslation();
  // Two of the readings below lead to the page that explains them. The page is
  // opened rather than switched to: a jump from here puts it on the strip, the
  // way choosing it from the strip's own menu would.
  const openView = useWorkspaceStore((state) => state.openView);
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [error, setError] = useState<IpcError | null>(null);
  const [loading, setLoading] = useState(true);
  const [history, setHistory] = useState<MetricSample[]>([]);
  const [chartError, setChartError] = useState<string | null>(null);
  const [tab, setTab] = useState<StatusTab>('activity');
  const [configText, setConfigText] = useState<string | null>(null);
  const resize = useColumnResize();
  const [configError, setConfigError] = useState<IpcError | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  // Which section the rail is showing, and the field filter over it.
  const [activeName, setActiveName] = useState<string | null>(null);
  const [configSearch, setConfigSearch] = useState('');
  // The binary and the config file name a machine and a home directory, so the
  // row for them opens masked, like the snapshot path on the maintenance page.
  const [pathsRevealed, setPathsRevealed] = useState(false);
  // The active sub-tab's ↻ bumps this counter; reload on any change.
  const refreshNonce = useViewRefresh(profile.id, 'status');
  const requestRefresh = useWorkspaceStore((state) => state.requestRefresh);

  // Auto-refresh: the reload glyph and its hover panel are the ones the key
  // inspector wears, moved up to the roll-up's head line. Armed, the page
  // re-reads what it is showing on the chosen cadence — the roll-up, the report
  // behind the tab, the client list — by moving the same ticket its ↻ moves, so
  // nothing remounts and every draft on screen stays where it was.
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [intervalText, setIntervalText] = useState('5');
  const [refreshPanelOpen, setRefreshPanelOpen] = useState(false);
  // Bumped by a click on the glyph, so that click refreshes now and restarts the
  // cadence from that moment instead of landing a second read right after it.
  const [reloadPulse, setReloadPulse] = useState(0);
  // One second is the floor: the field refuses a count below it, and a count
  // that slips through as blank is read as one rather than as a stop.
  const intervalSec = Math.min(600, Math.max(1, Number(intervalText) || 1));

  // Maintenance is the one tab that writes, so a read-only connection is not
  // offered it; a tab left selected by a connection that had it falls back.
  const tabs = profile.readOnly ? STATUS_TABS.filter((v) => v !== 'maintain') : STATUS_TABS;
  const current: StatusTab = tabs.includes(tab) ? tab : 'activity';

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await api.serverInfo(profile.id));
      setError(null);
    } catch (cause) {
      setError(toIpcError(cause));
    } finally {
      setLoading(false);
    }
  }, [profile.id]);

  // Re-read whenever the sub-tab's ↻ bumps, or on mount / profile change.
  useEffect(() => {
    void refresh();
  }, [refresh, refreshNonce]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const readings = await api.metricsSample(profile.id);
        if (stopped) {
          return;
        }
        setHistory(readings);
        setChartError(null);
      } catch (cause) {
        if (!stopped) {
          setChartError(toIpcError(cause).message);
        }
      }
      if (!stopped) {
        timer = setTimeout(poll, POLL_INTERVAL_MS);
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [profile.id]);

  const loadConfig = useCallback(async () => {
    setConfigLoading(true);
    try {
      setConfigText(await api.infoText(profile.id));
      setConfigError(null);
    } catch (cause) {
      setConfigError(toIpcError(cause));
    } finally {
      setConfigLoading(false);
    }
  }, [profile.id]);

  // The configuration is read only once its tab is in front: it is a verbatim
  // report of hundreds of lines, and a page being watched for its charts never
  // needs it. The sub-tab's ↻ re-reads it like everything else on the page.
  useEffect(() => {
    if (current === 'config') {
      void loadConfig();
    }
  }, [current, loadConfig, refreshNonce]);

  // A different connection is a different report: neither the chosen section nor
  // a filter typed for the last one may survive the switch.
  useEffect(() => {
    setActiveName(null);
    setConfigSearch('');
    setPathsRevealed(false);
  }, [profile.id]);

  const sections = useMemo(() => (configText ? parseInfo(configText) : []), [configText]);

  // The rail keeps whichever section was picked; a re-read that no longer
  // carries it (another server, a shorter report) falls back to the first one.
  const activeSection =
    sections.find((section) => section.name === activeName) ?? sections[0] ?? null;

  const activeFields = useMemo(() => {
    if (!activeSection) {
      return [];
    }
    const needle = configSearch.trim().toLowerCase();
    if (!needle) {
      return activeSection.fields;
    }
    return activeSection.fields.filter(
      (field) =>
        field.param.toLowerCase().includes(needle) || field.value.toLowerCase().includes(needle),
    );
  }, [activeSection, configSearch]);

  // Where the server keeps its binary and its configuration file. Both are
  // printed in the report's Server section, but they are the two lines a reader
  // opens this tab for — and the report scrolls, so they would otherwise be
  // found at its foot, if at all.
  const serverPaths = useMemo(() => {
    const server = sections.find((section) => section.name.toLowerCase() === 'server');
    const read = (param: string) =>
      server?.fields.find((field) => field.param === param)?.value ?? '';
    return { executable: read('executable'), configFile: read('config_file') };
  }, [sections]);

  // A different server is a different report: a watch armed for the last one
  // would keep polling a page that is no longer what the header describes.
  useEffect(() => {
    setAutoRefresh(false);
    setRefreshPanelOpen(false);
    // The next server's paths are its own: they open masked again.
    setPathsRevealed(false);
  }, [profile.id]);

  // Armed, the page refreshes itself on the chosen cadence. The ticket is the
  // one the sub-page bar's ↻ moves, so every reader on the page — including the
  // client list — takes its turn without being remounted.
  useEffect(() => {
    if (!autoRefresh) {
      return;
    }
    const timer = window.setInterval(() => {
      requestRefresh(profile.id, 'status');
    }, intervalSec * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, intervalSec, reloadPulse, profile.id, requestRefresh]);

  const uptime = status
    ? formatUptime(status.uptimeSeconds, {
        d: t('status.unitDays'),
        h: t('status.unitHours'),
        m: t('status.unitMinutes'),
      })
    : '—';

  /** The glyph's own click: read now, then restart the cadence from here. */
  function refreshNow() {
    requestRefresh(profile.id, 'status');
    setReloadPulse((current) => current + 1);
  }

  /** The stepper: one second up, one second down, never past the floor. */
  function stepInterval(delta: number) {
    setIntervalText(String(Math.min(600, Math.max(1, intervalSec + delta))));
  }

  const filling = current !== 'activity';

  return (
    <section
      className={filling ? 'status-panel status-panel--filling' : 'status-panel'}
      aria-label={t('status.title')}
    >
      {error ? (
        <p className="status-panel__error">{error.message}</p>
      ) : (
        <div className="status-panel__body">
          {/* Two cards: the server as a whole, then what the switch below is
              showing. The roll-up stays in the upper card, so it reads the same
              whichever view is selected. */}
          <div className="status-panel__card status-panel__card--summary">
            <header className="status-panel__head">
              <h1 className="status-panel__name" data-tooltip-when-clipped="">
                {profile.name}
              </h1>
              {status?.redisVersion ? <Badge>{`v${status.redisVersion}`}</Badge> : null}
              {status?.mode ? <Badge>{status.mode}</Badge> : null}
              {status?.role ? <Badge>{status.role}</Badge> : null}
              <div
                className="status-refresh value-refresh"
                onMouseEnter={() => setRefreshPanelOpen(true)}
                onMouseLeave={() => setRefreshPanelOpen(false)}
              >
                <button
                  type="button"
                  className={`icon-button value-refresh__btn${
                    autoRefresh ? ' value-refresh__btn--on' : ''
                  }`}
                  aria-label={t('status.refresh')}
                  aria-pressed={autoRefresh}
                  onClick={refreshNow}
                >
                  <RotateCw size={14} className={autoRefresh ? 'spin' : undefined} />
                </button>
                {refreshPanelOpen ? (
                  <div
                    className="value-refresh__panel"
                    role="group"
                    aria-label={t('status.autoRefresh')}
                  >
                    <div className="value-refresh__row">
                      <span className="value-refresh__label">{t('status.autoRefresh')}</span>
                      <Switch
                        checked={autoRefresh}
                        label={t('status.autoRefresh')}
                        onChange={setAutoRefresh}
                      />
                    </div>
                    <div className="value-refresh__row">
                      <span className="value-refresh__label">{t('status.refreshInterval')}</span>
                      <span className="status-refresh__interval">
                        <Input
                          className="input mono status-refresh__count"
                          type="text"
                          inputMode="numeric"
                          value={intervalText}
                          aria-label={t('status.refreshInterval')}
                          onChange={(event) =>
                            setIntervalText(settleIntervalText(event.target.value))
                          }
                          onBlur={() => setIntervalText(String(intervalSec))}
                          onKeyDown={(event) => {
                            if (event.key === 'ArrowUp') {
                              event.preventDefault();
                              stepInterval(1);
                            } else if (event.key === 'ArrowDown') {
                              event.preventDefault();
                              stepInterval(-1);
                            }
                          }}
                        />
                        <span className="status-refresh__unit">
                          {t('status.intervalSeconds')}
                        </span>
                        <span className="status-refresh__step">
                          <button
                            type="button"
                            aria-label={t('status.intervalUp')}
                            onClick={() => stepInterval(1)}
                          >
                            <ChevronUp size={10} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            aria-label={t('status.intervalDown')}
                            onClick={() => stepInterval(-1)}
                          >
                            <ChevronDown size={10} aria-hidden="true" />
                          </button>
                        </span>
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>
            </header>

            <dl className="status-panel__metrics">
              <div className="status-metric">
                <dt>{t('status.uptime')}</dt>
                <dd>{uptime}</dd>
              </div>
              <div className="status-metric">
                <dt>{t('status.clients')}</dt>
                <dd>
                  {status ? status.connectedClients.toLocaleString() : '—'}
                  <button
                    type="button"
                    className="status-metric__jump"
                    aria-label={t('status.jumpClients')}
                    data-tooltip={t('status.jumpClients')}
                    onClick={() => setTab('clients')}
                  >
                    <ArrowDownRight size={25} aria-hidden="true" />
                  </button>
                </dd>
              </div>
              <div className="status-metric">
                <dt>{t('status.totalKeys')}</dt>
                <dd>
                  {status ? status.keys.toLocaleString() : '—'}
                  <button
                    type="button"
                    className="status-metric__jump"
                    aria-label={t('status.jumpKeys')}
                    data-tooltip={t('status.jumpKeys')}
                    onClick={() => openView(profile.id, 'keys')}
                  >
                    <ArrowUpRight size={25} aria-hidden="true" />
                  </button>
                </dd>
              </div>
              <div className="status-metric">
                <dt>{t('status.memory')}</dt>
                <dd>{status ? formatBytes(status.usedMemoryBytes) : '—'}</dd>
              </div>
            </dl>
          </div>

          <div className="status-panel__card status-panel__card--view">
            <div className="status-panel__tabs">
              <nav className="status-panel__views" aria-label={t('status.tabs')}>
                <Tabs
                  activeKey={current}
                  onChange={(key) => setTab(key as StatusTab)}
                  items={tabs.map((value) => ({
                    key: value,
                    label: t(`status.tab.${value}`),
                  }))}
                />
              </nav>
              {current === 'config' ? (
                <div className="config-search">
                  <Search size={13} aria-hidden="true" />
                  <Input
                    className="input"
                    variant="borderless"
                    type="text"
                    value={configSearch}
                    placeholder={t('status.configSearch')}
                    aria-label={t('status.configSearch')}
                    onChange={(event) => setConfigSearch(event.target.value)}
                  />
                </div>
              ) : null}
            </div>

            {/* The switch only chooses; the page it selects is drawn below by the
                card itself. */}
            <div className="status-panel__sheet">
              {current === 'activity' ? (
                <>
                  {loading && !status ? (
                    <p className="status-panel__loading">
                      <Loader2 size={14} className="spin" aria-hidden="true" />
                    </p>
                  ) : chartError ? (
                    <p className="metric-charts__error">{chartError}</p>
                  ) : history.length > 0 ? (
                    <section className="metric-charts" aria-label={t('metrics.title')}>
                      <MetricChart title={t('metrics.ops')} kind="ops" samples={history} />
                      <MetricChart title={t('metrics.memory')} kind="memory" samples={history} />
                      <MetricChart
                        title={t('metrics.hitRate')}
                        kind="hitRate"
                        samples={history}
                        ceiling={100}
                      />
                      <MetricChart
                        title={t('metrics.net')}
                        kind="netIn"
                        samples={history}
                        pair={{ kind: 'netOut', labels: [t('metrics.netIn'), t('metrics.netOut')] }}
                      />
                    </section>
                  ) : null}
                </>
              ) : current === 'clients' ? (
                <ClientsPanel profile={profile} />
              ) : current === 'analysis' ? (
                <AnalysisPanel profile={profile} />
              ) : current === 'maintain' ? (
                <MaintenancePanel profile={profile} />
              ) : configError ? (
                <p className="status-panel__error">{configError.message}</p>
              ) : configLoading && !configText ? (
                <p className="status-panel__loading">
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                </p>
              ) : sections.length === 0 ? (
                <p className="status-panel__empty">{t('status.configEmpty')}</p>
              ) : (
                <div className="status-config">
                  {/* The two lines the report itself is read for, taken out of
                      its Server section and put above it — masked until the eye
                      is pressed, since a path names a machine and a home
                      directory. */}
                  {serverPaths.executable || serverPaths.configFile ? (
                    <div className="status-config__paths">
                      {serverPaths.executable ? (
                        <span className="status-config__path">
                          <span className="status-config__path-label">
                            {t('status.configExecutable')}
                          </span>
                          <span
                            className={`status-config__path-value mono${
                              pathsRevealed ? '' : ' status-config__path-value--masked'
                            }`}
                            title={pathsRevealed ? serverPaths.executable : undefined}
                          >
                            {pathsRevealed ? serverPaths.executable : PATH_MASK}
                          </span>
                          {/* The copy takes the path itself, not the dots: a
                              masked row is still a path to hand on. */}
                          <IconButton
                            className="status-config__path-copy"
                            label={t('status.configPathCopy')}
                            onClick={() => void copyToClipboard(serverPaths.executable)}
                          >
                            <Copy size={12} aria-hidden="true" />
                          </IconButton>
                        </span>
                      ) : null}
                      {serverPaths.configFile ? (
                        <span className="status-config__path">
                          <span className="status-config__path-label">
                            {t('status.configFile')}
                          </span>
                          <span
                            className={`status-config__path-value mono${
                              pathsRevealed ? '' : ' status-config__path-value--masked'
                            }`}
                            title={pathsRevealed ? serverPaths.configFile : undefined}
                          >
                            {pathsRevealed ? serverPaths.configFile : PATH_MASK}
                          </span>
                          <IconButton
                            className="status-config__path-copy"
                            label={t('status.configPathCopy')}
                            onClick={() => void copyToClipboard(serverPaths.configFile)}
                          >
                            <Copy size={12} aria-hidden="true" />
                          </IconButton>
                        </span>
                      ) : null}
                      <IconButton
                        className="status-config__path-act"
                        label={
                          pathsRevealed ? t('status.configPathsHide') : t('status.configPathsShow')
                        }
                        aria-pressed={pathsRevealed}
                        onClick={() => setPathsRevealed((value) => !value)}
                      >
                        {pathsRevealed ? (
                          <Eye size={13} aria-hidden="true" />
                        ) : (
                          <EyeOff size={13} aria-hidden="true" />
                        )}
                      </IconButton>
                    </div>
                  ) : null}

                  <div className="status-config__groups">
                    {sections.map((section) => (
                      <button
                        key={section.name}
                        type="button"
                        className="status-config__group"
                        aria-pressed={section.name === activeSection?.name}
                        onClick={() => setActiveName(section.name)}
                      >
                        <span className="status-config__group-name">{section.name}</span>
                        <span className="status-config__group-count mono">
                          {section.fields.length}
                        </span>
                      </button>
                    ))}
                  </div>

                  {activeFields.length === 0 ? (
                    <div className="ct status-config__body">
                      <p className="status-panel__empty">{t('status.configNoMatch')}</p>
                    </div>
                  ) : (
                    /* The report borrows the grid the slow log draws — the same
                       pinned head, hairlines and alternating wash — without the
                       sorting: parameters arrive in the order the server wrote
                       them and keep it. */
                    <div className="ct status-config__body">
                      <table ref={resize} className="ct__table mono">
                        <colgroup>
                          <col style={{ width: '32%' }} />
                          <col />
                        </colgroup>
                        <thead>
                          <tr>
                            <th className="ct__th">
                              <span className="ct__label">{t('status.configParam')}</span>
                            </th>
                            <th className="ct__th">
                              <span className="ct__label">{t('status.configValue')}</span>
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeFields.map((field, index) => (
                            <tr
                              key={field.param}
                              className={`ct__row${index % 2 === 1 ? ' ct__row--alt' : ''}`}
                            >
                              <td className="ct__td config-param">{field.param}</td>
                              <td className="ct__td">{field.value}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
