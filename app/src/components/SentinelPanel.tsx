import { Loader2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, toIpcError } from '../lib/ipc';
import {
  canRequestFailover,
  formatDuration,
  sentinelHealth,
  sentinelIssues,
} from '../lib/sentinel';
import type { ConnectionProfile, IpcError, SentinelTopology } from '../lib/types';
import { useColumnResize } from '../lib/useColumnResize';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { Badge, Button } from './ui';

interface SentinelPanelProps {
  profile: ConnectionProfile;
}

/** A healthy set is the accent, a set with a problem is danger, an unwatched
 *  name is neither — nothing is wrong, there is simply nothing there. */
const HEALTH_TONE = { ok: 'accent', degraded: 'danger', unwatched: 'muted' } as const;

/** One row of the table: the master, a replica or a peer, told apart by role. */
interface NodeRow {
  key: string;
  role: 'master' | 'replica' | 'sentinel';
  address: string;
  flags: string[];
  runId: string;
  /** Only a peer ever carries one: the leader it voted for. */
  votedLeader: string | null;
}

function rowsOf(topology: SentinelTopology): NodeRow[] {
  const rows: NodeRow[] = [];
  const { master } = topology;
  if (master) {
    rows.push({
      key: `master:${master.address}`,
      role: 'master',
      address: master.address,
      flags: master.flags,
      runId: master.runId,
      votedLeader: null,
    });
  }
  for (const replica of topology.replicas) {
    rows.push({
      key: `replica:${replica.address}`,
      role: 'replica',
      address: replica.address,
      flags: replica.flags,
      runId: replica.runId,
      votedLeader: null,
    });
  }
  for (const peer of topology.sentinels) {
    rows.push({
      key: `sentinel:${peer.address}`,
      role: 'sentinel',
      address: peer.address,
      flags: peer.flags,
      runId: peer.runId,
      votedLeader: peer.votedLeader,
    });
  }
  return rows;
}

/**
 * One sentinel's account of the master it watches: which server clients are
 * being sent to, which replicas a failover could promote, and which peers would
 * have to vote. All of it is the sentinel's belief rather than the master's
 * state, which is why a demoted master or a replica that answers PONG while
 * copying nothing can be seen here and nowhere else.
 */
export function SentinelPanel({ profile }: SentinelPanelProps) {
  const { t } = useTranslation();
  const [topology, setTopology] = useState<SentinelTopology | null>(null);
  const [error, setError] = useState<IpcError | null>(null);
  const [loading, setLoading] = useState(true);
  // The operation whose confirmation is showing, and the one in flight — a
  // failover is asked of the sentinel here, so it stays a deliberate step.
  const [armed, setArmed] = useState<'failover' | 'reset' | null>(null);
  const [busy, setBusy] = useState<'failover' | 'reset' | null>(null);
  const refreshNonce = useViewRefresh(profile.id, 'sentinel');
  const pushToast = useToastStore((state) => state.push);
  const resize = useColumnResize();

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setTopology(await api.sentinelTopology(profile.id));
      setError(null);
      // A fresh reading may describe a different set; a confirmation armed
      // against the old one is not allowed to stand.
      setArmed(null);
    } catch (cause) {
      setError(toIpcError(cause));
    } finally {
      setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshNonce]);

  async function failover() {
    setArmed(null);
    setBusy('failover');
    try {
      setTopology(await api.sentinelFailover(profile.id));
      setError(null);
      pushToast('success', t('sentinel.ops.failoverSent'));
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setBusy(null);
    }
  }

  async function reset() {
    const name = topology ? topology.masterName : '';
    setArmed(null);
    setBusy('reset');
    try {
      await api.sentinelReset(profile.id);
      pushToast('success', t('sentinel.ops.resetDone', { name }));
      await refresh();
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setBusy(null);
    }
  }

  const health = topology ? sentinelHealth(topology) : null;
  const issues = topology ? sentinelIssues(topology) : [];

  const head = (
    <header className="server-panel__head">
      <h1 className="server-panel__title">{t('sentinel.title')}</h1>
      {topology ? (
        <code className="sentinel-panel__name">{topology.masterName}</code>
      ) : null}
      {health ? <Badge tone={HEALTH_TONE[health]}>{t(`sentinel.health.${health}`)}</Badge> : null}
      <Button variant="ghost" small loading={loading} onClick={() => void refresh()}>
        {t('sentinel.refresh')}
      </Button>
    </header>
  );

  if (error) {
    return (
      <section className="server-panel" aria-label={t('sentinel.title')}>
        {head}
        <p className="server-panel__error">{error.message}</p>
      </section>
    );
  }

  if (!topology) {
    return (
      <section className="server-panel" aria-label={t('sentinel.title')}>
        {head}
        {loading ? (
          <p className="server-panel__loading">
            <Loader2 size={14} className="spin" aria-hidden="true" />
          </p>
        ) : null}
      </section>
    );
  }

  return (
    <section className="server-panel sentinel-panel" aria-label={t('sentinel.title')}>
      {head}

      {/* A name nobody watches has no quorum, timeouts or replicas to report,
          so the figures below are only drawn once there is a master. */}
      {topology.master ? (
        <dl className="status-panel__metrics panel-metrics">
          <div className="status-metric">
            <dt>{t('sentinel.quorum')}</dt>
            <dd>{topology.master.quorum.toLocaleString()}</dd>
          </div>
          <div className="status-metric">
            <dt>{t('sentinel.downAfter')}</dt>
            <dd>{formatDuration(topology.master.downAfterMs)}</dd>
          </div>
          <div className="status-metric">
            <dt>{t('sentinel.failoverTimeout')}</dt>
            <dd>{formatDuration(topology.master.failoverTimeoutMs)}</dd>
          </div>
          <div className="status-metric">
            <dt>{t('sentinel.parallelSyncs')}</dt>
            <dd>{topology.master.parallelSyncs.toLocaleString()}</dd>
          </div>
        </dl>
      ) : null}

      {issues.length > 0 ? (
        <ul className="panel-notices">
          {issues.map((issue) => (
            <li key={`${issue.kind}:${issue.address}`} className="panel-notice">
              <span className="panel-notice__label">{t(`sentinel.issue.${issue.kind}`)}</span>
              {issue.address ? <code>{issue.address}</code> : null}
              {issue.flags ? <code className="sentinel-node__flags">{issue.flags}</code> : null}
            </li>
          ))}
        </ul>
      ) : null}

      {topology.master ? (
        <div className="server-table-wrap">
          <table ref={resize} className="server-table">
            <thead>
              <tr>
                <th>{t('sentinel.colRole')}</th>
                <th>{t('sentinel.colAddress')}</th>
                <th>{t('sentinel.colFlags')}</th>
                <th>{t('sentinel.colRunId')}</th>
              </tr>
            </thead>
            <tbody>
              {rowsOf(topology).map((row) => (
                <tr key={row.key}>
                  <td>{t(`sentinel.role.${row.role}`)}</td>
                  <td className="server-table__address">
                    <code>{row.address}</code>
                  </td>
                  <td>
                    <div className="sentinel-node__cells">
                      <code className="sentinel-node__flags">{row.flags.join(', ') || '—'}</code>
                      {row.votedLeader ? (
                        <Badge tone="accent">{`${t('sentinel.voted')} ${row.votedLeader.slice(0, 8)}`}</Badge>
                      ) : null}
                    </div>
                  </td>
                  <td>
                    <code className="server-table__id" title={row.runId}>
                      {row.runId.slice(0, 8) || '—'}
                    </code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {/* Both commands act on the sentinel's own view of the watched name:
          a failover asks it to promote now, a reset makes it forget and
          rediscover. Neither is offered to a read-only connection. */}
      {!profile.readOnly && topology.master ? (
        <section className="sentinel-ops" aria-label={t('sentinel.ops.title')}>
          <h2 className="sentinel-ops__title">{t('sentinel.ops.title')}</h2>
          <div className="sentinel-ops__actions">
            {canRequestFailover(topology) ? (
              armed === 'failover' ? (
                <Button
                  variant="danger"
                  small
                  loading={busy === 'failover'}
                  onClick={() => void failover()}
                >
                  {t('sentinel.ops.confirmFailover')}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  small
                  disabled={busy !== null}
                  onClick={() => setArmed('failover')}
                >
                  {t('sentinel.ops.failover')}
                </Button>
              )
            ) : null}
            {armed === 'reset' ? (
              <Button
                variant="danger"
                small
                loading={busy === 'reset'}
                onClick={() => void reset()}
              >
                {t('sentinel.ops.confirmReset')}
              </Button>
            ) : (
              <Button
                variant="ghost"
                small
                disabled={busy !== null}
                onClick={() => setArmed('reset')}
              >
                {t('sentinel.ops.reset')}
              </Button>
            )}
          </div>
        </section>
      ) : null}
    </section>
  );
}
