import {
  FolderTree,
  Lock,
  Plug,
  PlugZap,
  PowerOff,
  Pencil,
  Trash2,
  Zap,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { defaultDb } from '../lib/cluster';
import {
  describeServer,
  formatLatency,
  formatProfileEndpoint,
  formatRelativeTime,
} from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import type { ConnectionProfile, IpcError, PingResult } from '../lib/types';
import { useConnectionStore } from '../store/connections';
import { useGroupStore } from '../store/groups';
import { useWorkspaceStore } from '../store/workspace';
import { ErrorBanner, SuccessBanner } from './Feedback';
import { Badge, Button } from './ui';

interface ConnectionDetailProps {
  profile: ConnectionProfile;
  onEdit: () => void;
  onDelete: () => void;
  /** Ends the session. The host asks for confirmation first, so every way of
   *  disconnecting reads as the same decision. */
  onDisconnect: () => void;
  /** Set when rendered inside a dialog: gives the title an id for aria. */
  titleId?: string;
  /** Called after an action that leaves this view for another sub-page (open /
   *  connect). Inline in the info sub-tab the view switch already suffices, so
   *  this is only a hook for hosts that need extra dismissal. */
  onNavigate?: () => void;
}

const MODE_KEYS = {
  standalone: 'detail.modeStandalone',
  cluster: 'detail.modeCluster',
  sentinel: 'detail.modeSentinel',
} as const;

export function ConnectionDetail({
  profile,
  onEdit,
  onDelete,
  onDisconnect,
  titleId,
  onNavigate,
}: ConnectionDetailProps) {
  const { t, i18n } = useTranslation();
  const runtime = useConnectionStore((state) => state.runtimes[profile.id]);
  const groups = useGroupStore((state) => state.groups);
  const connect = useConnectionStore((state) => state.connect);
  const clearConnectError = useConnectionStore((state) => state.clearConnectError);
  const connectFailure = useConnectionStore((state) => state.connectErrors[profile.id] ?? null);
  const openTab = useWorkspaceStore((state) => state.openTab);
  const openView = useWorkspaceStore((state) => state.openView);

  const [testing, setTesting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState<PingResult | null>(null);
  // A test runs beside the connection itself; a connect attempt leaves its
  // failure in the store so the sidebar's double-click can show it here too.
  const [testFailure, setTestFailure] = useState<IpcError | null>(null);
  const failure = connectFailure ?? testFailure;

  const connected = runtime?.status === 'connected';
  // A new connect attempt (or a live session) retires a test result that is
  // no longer the news.
  useEffect(() => {
    if (connected || connectFailure) {
      setTestFailure(null);
    }
  }, [connected, connectFailure]);
  // `profile.group` is the group's id, which is what the sidebar nests by — the
  // line above the name has to say the folder's title, not print its key. A
  // connection the sidebar files under 未分组 says so here too.
  const groupName = groups.find((group) => group.id === profile.group)?.name;

  async function testConnection() {
    setTesting(true);
    setTestFailure(null);
    setResult(null);
    clearConnectError(profile.id);
    try {
      setResult(await api.testConnection({ profile }));
    } catch (error) {
      setResult(null);
      setTestFailure(toIpcError(error));
    } finally {
      setTesting(false);
    }
  }

  async function handleConnect() {
    setConnecting(true);
    setTestFailure(null);
    setResult(null);
    clearConnectError(profile.id);
    try {
      await connect(profile.id);
      openTab(profile.id);
      // The session is live now, so land on its status page rather than staying
      // on the info sub-page the connect was launched from.
      openView(profile.id, 'status');
      onNavigate?.();
    } catch {
      // The store keeps the failure (and opens the password prompt for an auth
      // rejection); the banner below reads it back.
    } finally {
      setConnecting(false);
    }
  }

  const updated = formatRelativeTime(profile.updatedAt, i18n.language);
  const created = formatRelativeTime(profile.createdAt, i18n.language);
  // A cluster keeps everything in one keyspace and refuses `SELECT`, so the
  // database shown here is the one the connection actually lands on.
  const db = defaultDb(profile.mode, profile.db);

  return (
    <article className="detail">
      <header className="detail__head">
        <div className="detail__identity">
          <p className="eyebrow">{groupName?.trim() || t('connections.ungrouped')}</p>
          <h1 className="detail__title" id={titleId} data-tooltip-when-clipped="">
            {profile.name}
          </h1>
          <div className="detail__endpoint">
            <span
              className={connected ? 'status-dot status-dot--live' : 'status-dot'}
              aria-hidden="true"
            />
            <span className="mono">{formatProfileEndpoint(profile, db)}</span>
            <span className="detail__status">
              {connected
                ? t('detail.connected', {
                    latency: runtime?.latencyMs != null ? formatLatency(runtime.latencyMs) : '—',
                  })
                : t('detail.notConnected')}
            </span>
          </div>
        </div>

        <div className="detail__actions">
          {connected ? (
            <>
              <Button
                variant="primary"
                icon={<FolderTree size={14} />}
                onClick={() => {
                  openTab(profile.id);
                  openView(profile.id, 'keys');
                  onNavigate?.();
                }}
              >
                {t('detail.open')}
              </Button>
              <Button variant="secondary" icon={<PowerOff size={14} />} onClick={onDisconnect}>
                {t('detail.disconnect')}
              </Button>
            </>
          ) : (
            <>
              <Button
                variant="primary"
                icon={<Plug size={14} />}
                loading={connecting}
                onClick={() => void handleConnect()}
              >
                {connecting ? t('detail.connecting') : t('detail.connect')}
              </Button>
              <Button
                icon={<Zap size={14} />}
                loading={testing}
                onClick={() => void testConnection()}
              >
                {testing ? t('common.testing') : t('common.test')}
              </Button>
            </>
          )}
          <Button icon={<Pencil size={14} />} onClick={onEdit}>
            {t('common.edit')}
          </Button>
          <Button variant="danger" icon={<Trash2 size={14} />} onClick={onDelete}>
            {t('common.delete')}
          </Button>
        </div>
      </header>

      {failure ? <ErrorBanner error={failure} onRetry={() => void handleConnect()} /> : null}

      {result && !connected ? (
        <SuccessBanner
          title={t('detail.testSuccess', { latency: formatLatency(result.latencyMs) })}
          meta={describeServer(result)}
        />
      ) : null}

      <div className="detail__grid">
        <section className="card card--split">
          <header className="card__head">
            <h2 className="card__title">{t('detail.overview')}</h2>
            {profile.readOnly ? (
              <Badge tone="accent">
                <Lock size={10} aria-hidden="true" />
                {t('detail.readOnly')}
              </Badge>
            ) : null}
          </header>
          <div className="card__body">
            <dl className="facts">
              <Fact label={t('detail.endpoint')} value={formatProfileEndpoint(profile)} />
              <Fact label={t('detail.database')} value={String(db)} />
              <Fact label={t('detail.mode')} value={t(MODE_KEYS[profile.mode])} />
              {/* A sentinel endpoint is only half the address: the name is what
                  turns it into a master. */}
              {profile.mode === 'sentinel' ? (
                <Fact
                  label={t('detail.sentinelMaster')}
                  value={profile.sentinelMaster || t('common.none')}
                />
              ) : null}
              <Fact label={t('detail.username')} value={profile.username || t('common.none')} />
              <Fact
                label={t('detail.password')}
                value={
                  !profile.rememberPassword
                    ? t('detail.passwordNotRemembered')
                    : profile.hasPassword
                      ? t('detail.passwordStored')
                      : t('detail.passwordMissing')
                }
              />
              <Fact
                label={t('detail.tls')}
                value={profile.tls.enabled ? t('common.enabled') : t('common.disabled')}
              />
              <Fact
                label={t('detail.ssh')}
                value={
                  profile.ssh.enabled
                    ? `${profile.ssh.host}:${profile.ssh.port}`
                    : t('common.disabled')
                }
              />
              <Fact
                label={t('detail.defaultKeyPattern')}
                value={profile.defaultKeyPattern || '*'}
              />
              <Fact
                label={t('detail.keyDelimiter')}
                value={profile.keyDelimiter || ':'}
              />
              <Fact
                label={t('detail.timeout')}
                value={`${Math.round(profile.connectTimeoutMs / 1000)} s`}
              />
              <Fact
                label={t('detail.execTimeout')}
                value={
                  profile.execTimeoutMs > 0
                    ? `${Math.round(profile.execTimeoutMs / 1000)} s`
                    : t('detail.execTimeoutNone')
                }
              />
            </dl>
          </div>
        </section>

        <section className="card">
          <header className="card__head">
            <h2 className="card__title">{t('detail.session')}</h2>
            {connected ? (
              <Badge tone="accent">
                <PlugZap size={10} aria-hidden="true" />
                {t('detail.sessionLive')}
              </Badge>
            ) : (
              <Badge tone="muted">{t('detail.sessionIdle')}</Badge>
            )}
          </header>
          <div className="card__body">
            {connected && runtime ? (
              <dl className="facts">
                <Fact
                  label={t('detail.serverVersion')}
                  value={runtime.serverVersion ?? '—'}
                />
                <Fact label={t('detail.role')} value={runtime.role ?? '—'} />
                <Fact
                  label={t('detail.databases')}
                  value={String(runtime.databases)}
                />
                <Fact
                  label={t('detail.latency')}
                  value={
                    runtime.latencyMs != null ? formatLatency(runtime.latencyMs) : '—'
                  }
                />
                <Fact
                  label={t('detail.protocolMode')}
                  value={t(MODE_KEYS[runtime.mode])}
                />
              </dl>
            ) : null}
            <div className="card__meta">
              {updated ? <span>{t('detail.updated', { time: updated })}</span> : null}
              {created ? <span>{t('detail.created', { time: created })}</span> : null}
            </div>
          </div>
        </section>
      </div>
    </article>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}
