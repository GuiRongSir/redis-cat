import { Loader2, Search } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import {
  TOTAL_SLOTS,
  canFailover,
  formatSlots,
  masters,
  slotCount,
  unownedRanges,
} from '../lib/cluster';
import { api, toIpcError } from '../lib/ipc';
import type {
  ClusterTopology,
  ConnectionProfile,
  IpcError,
  KeySlotInfo,
} from '../lib/types';
import { useColumnResize } from '../lib/useColumnResize';
import { useToastStore } from '../store/toast';
import { useViewRefresh } from '../store/workspace';
import { ClusterOps } from './ClusterOps';
import { Badge, Button } from './ui';

interface ClusterPanelProps {
  profile: ConnectionProfile;
}

/**
 * Cluster topology for one connection, read from the server: `CLUSTER INFO` for
 * the state counters and `CLUSTER NODES` for every member and the slots it
 * owns. The node list is what the keyspace scan fans out over, so a master with
 * no slots, a failing master or a slot nobody owns has to be visible here rather
 * than smoothed over. The lookup asks the server where a key goes.
 */
export function ClusterPanel({ profile }: ClusterPanelProps) {
  const { t } = useTranslation();
  const [topology, setTopology] = useState<ClusterTopology | null>(null);
  const [error, setError] = useState<IpcError | null>(null);
  const [loading, setLoading] = useState(true);
  const [key, setKey] = useState('');
  const [slot, setSlot] = useState<KeySlotInfo | null>(null);
  const [slotError, setSlotError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);
  // Replica whose failover button is armed, awaiting the confirming second
  // click, and the one whose handshake is in flight.
  const [armed, setArmed] = useState<string | null>(null);
  const [promoting, setPromoting] = useState<string | null>(null);
  const refreshNonce = useViewRefresh(profile.id, 'cluster');
  const pushToast = useToastStore((state) => state.push);
  const resize = useColumnResize();
  const readOnly = profile.readOnly;

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setTopology(await api.clusterTopology(profile.id));
      setError(null);
    } catch (cause) {
      setError(toIpcError(cause));
    } finally {
      setLoading(false);
    }
  }, [profile.id]);

  useEffect(() => {
    void refresh();
  }, [refresh, refreshNonce]);

  // A re-read may describe a different cluster; a slot answer about the old one
  // is not allowed to stay on screen.
  useEffect(() => {
    setSlot(null);
    setSlotError(null);
    setArmed(null);
  }, [refreshNonce, profile.id]);

  async function failover(address: string) {
    setArmed(null);
    setPromoting(address);
    try {
      await api.clusterFailover(profile.id, address, false);
      pushToast('success', t('cluster.ops.failoverSent', { address }));
      await refresh();
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setPromoting(null);
    }
  }

  async function lookup(event: FormEvent) {
    event.preventDefault();
    const asked = key.trim();
    if (asked === '') {
      return;
    }
    setProbing(true);
    try {
      setSlot(await api.clusterKeySlot(profile.id, asked));
      setSlotError(null);
    } catch (cause) {
      setSlot(null);
      setSlotError(toIpcError(cause).message);
    } finally {
      setProbing(false);
    }
  }

  const head = (
    <header className="server-panel__head">
      <h1 className="server-panel__title">{t('cluster.title')}</h1>
      {topology ? (
        <Badge tone={topology.state === 'ok' ? 'accent' : 'danger'}>{topology.state}</Badge>
      ) : null}
      <Button variant="ghost" small loading={loading} onClick={() => void refresh()}>
        {t('cluster.refresh')}
      </Button>
    </header>
  );

  if (error) {
    return (
      <section className="server-panel" aria-label={t('cluster.title')}>
        {head}
        <p className="server-panel__error">{error.message}</p>
      </section>
    );
  }

  if (!topology) {
    return (
      <section className="server-panel" aria-label={t('cluster.title')}>
        {head}
        {loading ? (
          <p className="server-panel__loading">
            <Loader2 size={14} className="spin" aria-hidden="true" />
          </p>
        ) : null}
      </section>
    );
  }

  const holders = masters(topology);
  const gaps = unownedRanges(topology);
  const failing = topology.nodes.filter((node) => node.failing);
  // Masters first, then replicas: the nodes holding data are the ones worth
  // reading, and each group is stable by address.
  const ordered = [...topology.nodes].sort((left, right) => {
    if (left.role !== right.role) {
      return left.role === 'master' ? -1 : 1;
    }
    return left.address.localeCompare(right.address);
  });

  return (
    <section className="server-panel" aria-label={t('cluster.title')}>
      {head}

      <dl className="status-panel__metrics panel-metrics">
        <div className="status-metric">
          <dt>{t('cluster.masters')}</dt>
          <dd>{holders.length.toLocaleString()}</dd>
        </div>
        <div className="status-metric">
          <dt>{t('cluster.replicas')}</dt>
          <dd>{topology.knownReplicas.toLocaleString()}</dd>
        </div>
        <div className="status-metric">
          <dt>{t('cluster.slots')}</dt>
          <dd>
            {topology.slotsAssigned.toLocaleString()}
            <span className="cluster-metric__note">{` / ${TOTAL_SLOTS.toLocaleString()}`}</span>
          </dd>
        </div>
        <div className="status-metric">
          <dt>{t('cluster.epoch')}</dt>
          <dd>{topology.currentEpoch.toLocaleString()}</dd>
        </div>
      </dl>

      {gaps.length > 0 || failing.length > 0 || topology.slotsFail > 0 ? (
        <ul className="panel-notices">
          {gaps.length > 0 ? (
            <li className="panel-notice">
              <span className="panel-notice__label">{t('cluster.unowned')}</span>
              <span className="mono">{formatSlots(gaps)}</span>
            </li>
          ) : null}
          {topology.slotsFail > 0 ? (
            <li className="panel-notice">
              <span className="panel-notice__label">{t('cluster.failedSlots')}</span>
              <span className="mono">{topology.slotsFail.toLocaleString()}</span>
            </li>
          ) : null}
          {failing.map((node) => (
            <li key={node.nodeId} className="panel-notice">
              <span className="panel-notice__label">{t('cluster.failingNode')}</span>
              <code>{node.address}</code>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="server-table-wrap">
        <table ref={resize} className="server-table">
          <thead>
            <tr>
              <th>{t('cluster.colAddress')}</th>
              <th>{t('cluster.colRole')}</th>
              <th>{t('cluster.colSlots')}</th>
              <th className="server-table__num">{t('cluster.colSlotCount')}</th>
              <th>{t('cluster.colFlags')}</th>
              {readOnly ? null : <th>{t('cluster.colActions')}</th>}
            </tr>
          </thead>
          <tbody>
            {ordered.map((node) => (
              <tr key={node.nodeId}>
                <td className="server-table__address">
                  <code>{node.address}</code>
                </td>
                <td>{t(`cluster.role.${node.role}`)}</td>
                <td className="mono">{formatSlots(node.slotRanges)}</td>
                <td className="server-table__num mono">
                  {node.role === 'replica' ? '—' : slotCount(node.slotRanges).toLocaleString()}
                </td>
                <td>
                  <div className="cluster-node__flags">
                    {node.myself ? <Badge tone="muted">{t('cluster.myself')}</Badge> : null}
                    {node.failing ? (
                      <Badge tone="danger">{t('cluster.failing')}</Badge>
                    ) : null}
                    {!node.failing && !node.linkConnected ? (
                      <Badge tone="muted">{t('cluster.linkDown')}</Badge>
                    ) : null}
                    <code className="server-table__id" title={node.nodeId}>
                      {node.nodeId.slice(0, 8)}
                    </code>
                  </div>
                </td>
                {readOnly ? null : (
                  <td>
                    {canFailover(node) ? (
                      armed === node.address ? (
                        <Button
                          variant="danger"
                          small
                          loading={promoting === node.address}
                          onClick={() => void failover(node.address)}
                        >
                          {t('cluster.ops.failoverConfirm')}
                        </Button>
                      ) : (
                        <Button variant="ghost" small onClick={() => setArmed(node.address)}>
                          {t('cluster.ops.failover')}
                        </Button>
                      )
                    ) : null}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section className="cluster-slot" aria-label={t('cluster.slotTitle')}>
        <h2 className="cluster-slot__title">{t('cluster.slotTitle')}</h2>
        <form className="cluster-slot__form" onSubmit={(event) => void lookup(event)}>
          <input
            className="input cluster-slot__input mono"
            value={key}
            placeholder={t('cluster.slotPlaceholder')}
            aria-label={t('cluster.slotPlaceholder')}
            spellCheck={false}
            onChange={(event) => setKey(event.target.value)}
          />
          <Button
            variant="primary"
            small
            icon={probing ? undefined : <Search size={13} aria-hidden="true" />}
            loading={probing}
            disabled={key.trim() === ''}
            type="submit"
          >
            {t('cluster.slotRun')}
          </Button>
        </form>
        {slotError ? <p className="server-panel__error">{slotError}</p> : null}
        {slot ? (
          <p className="cluster-slot__result">
            <code className="cluster-slot__key">{slot.key}</code>
            <span className="cluster-slot__arrow" aria-hidden="true">
              →
            </span>
            <span className="mono">{`${slot.slot}`}</span>
            <span className="cluster-slot__arrow" aria-hidden="true">
              →
            </span>
            {slot.address ? (
              <>
                <code>{slot.address}</code>
                <code className="server-table__id" title={slot.nodeId ?? ''}>
                  {(slot.nodeId ?? '').slice(0, 8)}
                </code>
              </>
            ) : (
              <span className="cluster-slot__ownerless">{t('cluster.noOwner')}</span>
            )}
          </p>
        ) : null}
      </section>

      {readOnly ? null : (
        <ClusterOps profile={profile} topology={topology} onChanged={() => void refresh()} />
      )}
    </section>
  );
}
