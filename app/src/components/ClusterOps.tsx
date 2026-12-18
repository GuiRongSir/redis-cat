import { InputNumber, Progress } from 'antd';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { planShare, reshardCandidates, slotCount } from '../lib/cluster';
import { api, toIpcError } from '../lib/ipc';
import type { ClusterTopology, ConnectionProfile, ReshardPlan } from '../lib/types';
import { useColumnResize } from '../lib/useColumnResize';
import { useToastStore } from '../store/toast';
import { Button, Field, Select } from './ui';

interface ClusterOpsProps {
  profile: ConnectionProfile;
  topology: ClusterTopology;
  onChanged: () => void;
}

/**
 * The writes a cluster page offers: moving slots between masters, and promoting
 * a replica.
 *
 * A reshard is read first, then driven one batch at a time. A batch is one
 * `MIGRATE` of up to a hundred keys, so stopping between batches leaves both
 * nodes with the slot still importing and migrating — the state a second run
 * picks up from, which is why the same button starts and resumes a move.
 */
export function ClusterOps({ profile, topology, onChanged }: ClusterOpsProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const candidates = reshardCandidates(topology);
  const [source, setSource] = useState<string | undefined>(candidates[0]?.address);
  const [target, setTarget] = useState<string | undefined>(undefined);
  const [count, setCount] = useState(1);
  const [plan, setPlan] = useState<ReshardPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [running, setRunning] = useState(false);
  const [finished, setFinished] = useState(0);
  const [moved, setMoved] = useState(0);
  const [current, setCurrent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const resize = useColumnResize();
  // Raised by the stop button, read between batches; a running `MIGRATE`
  // always finishes.
  const stopRequested = useRef(false);

  const sourceNode = candidates.find((node) => node.address === source);
  const budget = sourceNode ? slotCount(sourceNode.slotRanges) : 0;
  const sourceOptions = candidates.map((node) => ({ value: node.address, label: node.address }));
  const targetOptions = candidates
    .filter((node) => node.address !== source)
    .map((node) => ({ value: node.address, label: node.address }));

  function chooseSource(address: number | string) {
    const picked = String(address);
    setSource(picked);
    setTarget((currentTarget) => (currentTarget === picked ? undefined : currentTarget));
    setPlan(null);
    const pickedNode = candidates.find((node) => node.address === picked);
    const room = pickedNode ? slotCount(pickedNode.slotRanges) : 0;
    setCount((wanted) => Math.min(Math.max(wanted, 1), Math.max(room, 1)));
  }

  async function preview() {
    if (source === undefined || target === undefined) {
      return;
    }
    setPlanning(true);
    setError(null);
    try {
      const next = await api.clusterReshardPlan(profile.id, source, target, count);
      setPlan(next);
      setFinished(0);
      setMoved(0);
    } catch (cause) {
      setPlan(null);
      setError(toIpcError(cause).message);
    } finally {
      setPlanning(false);
    }
  }

  async function migrate() {
    if (!plan) {
      return;
    }
    stopRequested.current = false;
    setRunning(true);
    setError(null);
    setFinished(0);
    setMoved(0);
    let stopped = false;
    try {
      for (const move of plan.slots) {
        if (stopped) {
          break;
        }
        setCurrent(move.slot);
        for (;;) {
          // The batch already in flight finishes; the loop is where a stop
          // takes effect, never mid-`MIGRATE`.
          if (stopRequested.current) {
            stopped = true;
            break;
          }
          const step = await api.clusterReshardStep(
            profile.id,
            plan.source,
            plan.target,
            move.slot,
          );
          setMoved((total) => total + step.moved);
          if (step.finalized) {
            setFinished((done) => done + 1);
            break;
          }
        }
      }
      onChanged();
      if (stopped) {
        pushToast('info', t('cluster.ops.stopped'));
      } else {
        pushToast('success', t('cluster.ops.migrated', { slots: plan.slots.length }));
      }
    } catch (cause) {
      setError(toIpcError(cause).message);
      onChanged();
    } finally {
      stopRequested.current = false;
      setRunning(false);
      setCurrent(null);
    }
  }

  return (
    <section className="cluster-ops" aria-label={t('cluster.ops.title')}>
      <h2 className="cluster-ops__title">{t('cluster.ops.title')}</h2>

      <div className="cluster-ops__form">
        <Field label={t('cluster.ops.source')} htmlFor="cluster-ops-source">
          <Select
            id="cluster-ops-source"
            value={source}
            options={sourceOptions}
            placeholder={t('cluster.ops.sourcePlaceholder')}
            disabled={running}
            onChange={chooseSource}
          />
        </Field>
        <Field label={t('cluster.ops.target')} htmlFor="cluster-ops-target">
          <Select
            id="cluster-ops-target"
            value={target}
            options={targetOptions}
            placeholder={t('cluster.ops.targetPlaceholder')}
            disabled={running || source === undefined}
            onChange={(address) => {
              setTarget(String(address));
              setPlan(null);
            }}
          />
        </Field>
        <Field label={t('cluster.ops.count')} htmlFor="cluster-ops-count">
          <InputNumber
            id="cluster-ops-count"
            className="cluster-ops__count"
            min={1}
            max={Math.max(budget, 1)}
            value={count}
            disabled={running || budget === 0}
            onChange={(value) => setCount(value ?? 1)}
          />
        </Field>
        <Button
          variant="secondary"
          small
          loading={planning}
          disabled={source === undefined || target === undefined || running || budget === 0}
          onClick={() => void preview()}
        >
          {t('cluster.ops.preview')}
        </Button>
      </div>

      {error ? <p className="server-panel__error">{error}</p> : null}

      {plan ? (
        <div className="cluster-ops__plan">
          <p className="cluster-ops__summary">
            {t('cluster.ops.summary', {
              slots: plan.slots.length,
              keys: plan.totalKeys.toLocaleString(),
            })}
          </p>
          <div className="server-table-wrap cluster-ops__wrap">
            <table ref={resize} className="server-table cluster-ops__table">
              <thead>
                <tr>
                  <th>{t('cluster.ops.colSlot')}</th>
                  <th className="server-table__num">{t('cluster.ops.colKeys')}</th>
                </tr>
              </thead>
              <tbody>
                {plan.slots.map((move) => (
                  <tr
                    key={move.slot}
                    className={move.slot === current ? 'cluster-ops__row--active' : undefined}
                  >
                    <td className="mono">{move.slot}</td>
                    <td className="server-table__num mono">{move.keys.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="cluster-ops__run">
            <Button
              variant="primary"
              small
              loading={running}
              disabled={running || plan.slots.length === 0}
              onClick={() => void migrate()}
            >
              {t('cluster.ops.migrate')}
            </Button>
            {running ? (
              <Button
                variant="ghost"
                small
                onClick={() => {
                  stopRequested.current = true;
                }}
              >
                {t('cluster.ops.stop')}
              </Button>
            ) : null}
          </div>

          {running || finished > 0 || current !== null ? (
            <div className="cluster-ops__progress">
              <Progress
                percent={Math.round(planShare(plan, finished) * 100)}
                size="small"
                showInfo={false}
              />
              <div className="cluster-ops__progress-text">
                <span>
                  {t('cluster.ops.progress', { done: finished, total: plan.slots.length })}
                </span>
                {current !== null ? (
                  <span>{t('cluster.ops.currentSlot', { slot: current })}</span>
                ) : null}
                <span>{t('cluster.ops.movedKeys', { n: moved.toLocaleString() })}</span>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
