import { Progress, Segmented } from 'antd';
import { AlertTriangle, BellOff, ChartPie, ChevronDown, List, Pause, Play } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ANALYSIS_BATCH,
  ANALYSIS_GATE_COUNTDOWN,
  ANALYSIS_MEMORY_CAP,
  analysisExpiryRows,
  analysisTypeRows,
  elapsedText,
  emptyTotals,
  mergeWindow,
} from '../lib/analysis';
import { formatBytes } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import type { ConnectionProfile, IpcError } from '../lib/types';
import { useAnalysisStore } from '../store/analysis';
import { RdbTypePie } from './RdbTypePie';
import { DataTable, ShareBar, TYPE_BADGE } from './StatTable';
import { Button, Modal } from './ui';

interface AnalysisPanelProps {
  profile: ConnectionProfile;
}

/** A sweep put to the person for permission to go on. */
interface GateAsk {
  /** Value bytes measured so far. */
  bytes: number;
  /** Seconds left before the sweep goes on by itself; `null` waits for an
   *  answer, which is what the first, unannounced-cost question does. */
  remaining: number | null;
}

/**
 * The live counterpart of the dump's report: the same figures — types, expiry,
 * the heaviest keys — read from a running server.
 *
 * Nothing is measured until the person asks. A sweep is expensive in a way a
 * file read never is: every key costs the server a `TYPE`, a `PTTL` and a
 * `MEMORY USAGE`, so the page says what it will cost and waits to be told.
 *
 * It then walks the keyspace one window at a time, folding each reply into the
 * report as it arrives. The sweep belongs to this page alone — nothing keeps
 * scanning once it is closed.
 */
export function AnalysisPanel({ profile }: AnalysisPanelProps) {
  const { t } = useTranslation();
  // What a sweep already read belongs to the store: the tab is one of five on
  // this page, and the figures cost server time to buy.
  const record = useAnalysisStore((state) => state.records[profile.id] ?? null);
  const setRecord = useAnalysisStore((state) => state.setRecord);
  const muteGate = useAnalysisStore((state) => state.muteGate);
  const [running, setRunning] = useState(false);
  const [expected, setExpected] = useState(0);
  const [error, setError] = useState<IpcError | null>(null);
  const [view, setView] = useState<'table' | 'pie'>('table');
  // Set by the stop control and by the page going away: the window in flight
  // finishes, and nothing follows it.
  const halted = useRef(false);
  // Memory measured so far when the sweep paused to ask for permission; null
  // while it runs. The question is a promise the loop awaits, so the sweep
  // keeps its place instead of restarting, and a later question carries its own
  // countdown so an unwatched sweep is not left waiting forever.
  const [gate, setGate] = useState<GateAsk | null>(null);
  const gateAnswer = useRef<((go: boolean) => void) | null>(null);
  const gateTimer = useRef<number | null>(null);
  // Where the "keep going" control's menu opens: fixed, just above the split
  // button, because the dialog's footer sits at the bottom of the screen.
  const [menu, setMenu] = useState<{ right: number; bottom: number } | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);

  const answerGate = useCallback((go: boolean) => {
    if (gateTimer.current !== null) {
      window.clearInterval(gateTimer.current);
      gateTimer.current = null;
    }
    setMenu(null);
    setGate(null);
    const resolve = gateAnswer.current;
    gateAnswer.current = null;
    resolve?.(go);
  }, []);

  function toggleMenu() {
    if (menu) {
      setMenu(null);
      return;
    }
    const rect = splitRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    setMenu({ right: window.innerWidth - rect.right, bottom: window.innerHeight - rect.top + 6 });
  }

  // The menu closes on a press elsewhere, on a resize, and on any scroll — the
  // same dismissals the database drawer takes. Escape is left to the dialog,
  // which already treats it as "stop".
  useEffect(() => {
    if (!menu) {
      return;
    }
    const close = () => setMenu(null);
    const onPointerDown = (event: PointerEvent) => {
      if (splitRef.current?.contains(event.target as Node)) {
        return;
      }
      close();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [menu]);

  const askToContinue = useCallback(
    (bytes: number, seconds: number | null) =>
      new Promise<boolean>((resolve) => {
        gateAnswer.current = resolve;
        setGate({ bytes, remaining: seconds });
        if (seconds === null) {
          return;
        }
        // Nobody watching means yes: the sweep is already past one question, so
        // it is not held open a second time just because the page was left.
        const deadline = Date.now() + seconds * 1_000;
        gateTimer.current = window.setInterval(() => {
          const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1_000));
          if (left === 0) {
            answerGate(true);
            return;
          }
          setGate((current) =>
            current && current.remaining !== left ? { ...current, remaining: left } : current,
          );
        }, 250);
      }),
    [answerGate],
  );

  // The sweep belongs to this page: leaving it lets the window in flight finish
  // and asks for no more. A question still on screen belongs to the page that is
  // going away, so it is answered as "no" rather than left hanging.
  useEffect(() => {
    return () => {
      halted.current = true;
      answerGate(false);
    };
  }, [answerGate]);

  useEffect(() => {
    setError(null);
  }, [profile.id]);

  const sweep = useCallback(async () => {
    halted.current = false;
    setRunning(true);
    setError(null);
    const started = Date.now();
    let read = emptyTotals();
    let paused = false;
    // Where the next question waits: the cap to begin with, then twice the
    // figure the last yes was given at.
    let ceiling = ANALYSIS_MEMORY_CAP;
    // The first question waits for an answer; later ones put it on a clock.
    let firstGate = true;
    try {
      // Which databases there are to walk: `INFO keyspace` names the ones that
      // hold keys, which spares the sweep fifteen empty walks on a server that
      // keeps everything in db0.
      const sizes = await api.keyspaceDbSizes(profile.id);
      const dbs = sizes.filter((size) => size.keys > 0).map((size) => size.db);
      setExpected(sizes.reduce((sum, size) => sum + size.keys, 0));
      for (const db of dbs.length > 0 ? dbs : [profile.db]) {
        let cursor = 0;
        while (!halted.current) {
          const window = await api.analysisScan(profile.id, db, cursor, ANALYSIS_BATCH);
          read = mergeWindow(read, window);
          cursor = window.cursor;
          setRecord(profile.id, {
            totals: { ...read, elapsedMs: Date.now() - started },
            truncated: false,
          });
          if (window.exhausted) {
            break;
          }
          // Weight, not count, is what the server pays for: once this much has
          // been measured the sweep stops and puts the cost to the person. A
          // connection already told to stop asking is let through.
          const muted = useAnalysisStore.getState().quiet[profile.id] === true;
          if (!muted && read.measured && read.bytes >= ceiling) {
            const go = await askToContinue(
              read.bytes,
              firstGate ? null : ANALYSIS_GATE_COUNTDOWN,
            );
            firstGate = false;
            if (!go || halted.current) {
              paused = true;
              break;
            }
            ceiling = Math.max(ceiling, read.bytes) * 2;
          }
        }
        if (halted.current || paused) {
          break;
        }
      }
    } catch (cause) {
      setError(toIpcError(cause));
    } finally {
      setRunning(false);
      setRecord(profile.id, {
        totals: { ...read, elapsedMs: Date.now() - started },
        // Stopping the page is not the sweep hitting its gate: only the latter
        // leaves a figure worth explaining under the report.
        truncated: paused && !halted.current,
      });
    }
  }, [profile.id, profile.db, setRecord, askToContinue]);

  const totals = record?.totals ?? null;
  const truncated = record?.truncated ?? false;
  const types = useMemo(() => (totals ? analysisTypeRows(totals) : []), [totals]);
  const expiries = useMemo(() => (totals ? analysisExpiryRows(totals) : []), [totals]);
  const expiring = totals ? expiries.reduce((sum, row) => sum + row.count, 0) : 0;
  const percent =
    expected > 0 && totals ? Math.min(100, Math.round((totals.scanned / expected) * 100)) : 0;
  const measured = totals?.measured ?? true;

  return (
    <div className="analysis">
      <div className="analysis__gate">
        <p className="analysis__warn">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{t('status.analysis.warn')}</span>
        </p>
        {running ? (
          <Button
            variant="secondary"
            small
            icon={<Pause size={12} aria-hidden="true" />}
            onClick={() => {
              halted.current = true;
              // A question on screen goes with the sweep it belongs to.
              answerGate(false);
            }}
          >
            {t('status.analysis.stop')}
          </Button>
        ) : (
          <Button
            variant="primary"
            small
            icon={<Play size={12} aria-hidden="true" />}
            onClick={() => void sweep()}
          >
            {totals ? t('status.analysis.again') : t('status.analysis.start')}
          </Button>
        )}
      </div>

      {error ? <p className="status-panel__error">{error.message}</p> : null}

      {running && expected > 0 ? (
        <Progress
          percent={percent}
          size="small"
          showInfo={false}
          aria-label={t('status.analysis.progress')}
        />
      ) : null}

      {totals ? (
        <>
          <dl className="status-panel__metrics panel-metrics">
            <div className="status-metric">
              <dt>{t('status.analysis.scanned')}</dt>
              <dd>{totals.scanned.toLocaleString()}</dd>
            </div>
            <div className="status-metric">
              <dt>{t('status.memory')}</dt>
              <dd>{measured ? formatBytes(totals.bytes) : '—'}</dd>
            </div>
            <div className="status-metric">
              <dt>{t('rdb.statExpiring')}</dt>
              <dd>{expiring.toLocaleString()}</dd>
            </div>
            <div className="status-metric">
              <dt>{t('status.analysis.elapsed')}</dt>
              <dd className="mono">{elapsedText(totals.elapsedMs)}</dd>
            </div>
          </dl>

          {truncated ? (
            <p className="analysis__note">
              {t('status.analysis.truncated', { cap: formatBytes(ANALYSIS_MEMORY_CAP) })}
            </p>
          ) : null}

          {!measured ? <p className="analysis__note">{t('status.analysis.measuredOff')}</p> : null}

          <div className="rdb-stats__split">
            <div className="rdb-stats__main">
              <section className="rdb-card" aria-label={t('rdb.types')}>
                <header className="rdb-card__head">
                  <h2 className="rdb-card__title">{t('rdb.types')}</h2>
                  {measured ? (
                    <Segmented
                      size="small"
                      className="rdb-card__switch"
                      value={view}
                      options={[
                        {
                          value: 'table',
                          icon: <List size={12} aria-hidden="true" />,
                          title: t('rdb.typeList'),
                        },
                        {
                          value: 'pie',
                          icon: <ChartPie size={12} aria-hidden="true" />,
                          title: t('rdb.typePie'),
                        },
                      ]}
                      onChange={(next) => setView(next as 'table' | 'pie')}
                    />
                  ) : null}
                </header>
                {view === 'pie' && measured ? (
                  <RdbTypePie rows={types} />
                ) : (
                  <DataTable
                    columns={[
                      t('rdb.colType'),
                      t('rdb.colKeys'),
                      t('rdb.colBytes'),
                      t('rdb.colShare'),
                    ]}
                    rows={types.map((row) => ({
                      id: row.keyType,
                      cells: [
                        <span key="t" className={`${TYPE_BADGE} value-type--${row.keyType}`}>
                          {row.keyType}
                        </span>,
                        <span key="k" className="mono">
                          {row.keys.toLocaleString()}
                        </span>,
                        <span key="b" className="mono">
                          {measured ? formatBytes(row.bytes) : '—'}
                        </span>,
                        <ShareBar key="s" share={row.share} />,
                      ],
                    }))}
                  />
                )}
              </section>

              <section className="rdb-card" aria-label={t('rdb.largest')}>
                <h2 className="rdb-card__title">{t('rdb.largest')}</h2>
                <DataTable
                  columns={[
                    t('rdb.colDb'),
                    t('rdb.colKey'),
                    t('rdb.colType'),
                    t('rdb.colBytes'),
                  ]}
                  rows={totals.largest.map((key) => ({
                    id: `${key.db}:${key.key}`,
                    cells: [
                      <span key="d" className="mono rdb-row__dim">
                        {key.db}
                      </span>,
                      <code key="k">{key.key}</code>,
                      <span key="t" className={`${TYPE_BADGE} value-type--${key.keyType}`}>
                        {key.keyType}
                      </span>,
                      <span key="b" className="mono">
                        {measured ? formatBytes(key.bytes) : '—'}
                      </span>,
                    ],
                  }))}
                />
              </section>
            </div>

            <div className="rdb-stats__side">
              <section className="rdb-card" aria-label={t('rdb.expiry')}>
                <h2 className="rdb-card__title">{t('rdb.expiry')}</h2>
                <DataTable
                  columns={[t('rdb.colBucket'), t('rdb.colKeys'), t('rdb.colShare')]}
                  rows={expiries.map((row) => ({
                    id: row.bucket,
                    cells: [
                      t(`rdb.bucket.${row.bucket}`),
                      <span key="k" className="mono">
                        {row.count.toLocaleString()}
                      </span>,
                      <ShareBar key="s" share={row.share} />,
                    ],
                  }))}
                />
              </section>

              <section className="rdb-card" aria-label={t('rdb.databases')}>
                <h2 className="rdb-card__title">{t('rdb.databases')}</h2>
                <DataTable
                  columns={[
                    t('rdb.colDb'),
                    t('rdb.colKeys'),
                    t('rdb.statExpiring'),
                    t('rdb.colBytes'),
                  ]}
                  rows={totals.databases.map((row) => ({
                    id: String(row.db),
                    cells: [
                      <code key="d">{`db${row.db}`}</code>,
                      <span key="k" className="mono">
                        {row.keys.toLocaleString()}
                      </span>,
                      <span key="e" className="mono rdb-row__dim">
                        {row.expires.toLocaleString()}
                      </span>,
                      <span key="b" className="mono">
                        {measured ? formatBytes(row.bytes) : '—'}
                      </span>,
                    ],
                  }))}
                />
              </section>
            </div>
          </div>
        </>
      ) : null}

      <Modal
        open={gate !== null}
        onClose={() => answerGate(false)}
        labelledBy="analysis-gate-title"
      >
        <div className="modal__panel modal__panel--compact">
          <header className="modal__head">
            <div className="modal__head-row">
              <span className="modal__icon modal__icon--danger">
                <AlertTriangle size={16} aria-hidden="true" />
              </span>
              <div>
                <h2 className="modal__title" id="analysis-gate-title">
                  {t('status.analysis.gateTitle')}
                </h2>
                <p className="modal__subtitle">
                  {t('status.analysis.gateBody', {
                    bytes: formatBytes(gate ? gate.bytes : 0),
                    cap: formatBytes(ANALYSIS_MEMORY_CAP),
                  })}
                </p>
                {gate && gate.remaining !== null ? (
                  <p className="modal__subtitle analysis__gate-clock">
                    {t('status.analysis.gateCountdown', { seconds: gate.remaining })}
                  </p>
                ) : null}
              </div>
            </div>
          </header>
          <footer className="modal__foot">
            <div className="modal__foot-spacer" />
            <Button variant="ghost" onClick={() => answerGate(false)}>
              {t('status.analysis.gateStop')}
            </Button>
            {/* One press goes on; the chevron opens the quieter way to say yes,
                which is the same answer followed by silence for this run. */}
            <div className="analysis__split" ref={splitRef}>
              <Button
                variant="primary"
                icon={<Play size={12} aria-hidden="true" />}
                onClick={() => answerGate(true)}
              >
                {t('status.analysis.gateContinue')}
              </Button>
              <Button
                variant="primary"
                className="analysis__split-toggle"
                icon={<ChevronDown size={12} aria-hidden="true" />}
                aria-haspopup="menu"
                aria-expanded={menu !== null}
                aria-label={t('status.analysis.gateMore')}
                onClick={toggleMenu}
              />
              {menu ? (
                <div
                  className="key-filter__menu analysis__gate-menu"
                  role="menu"
                  style={{ right: menu.right, bottom: menu.bottom }}
                >
                  <button
                    type="button"
                    className="key-filter__option"
                    role="menuitem"
                    onClick={() => answerGate(true)}
                  >
                    <Play size={13} aria-hidden="true" />
                    <span className="key-filter__option-label">
                      {t('status.analysis.gateContinue')}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="key-filter__option"
                    role="menuitem"
                    onClick={() => {
                      muteGate(profile.id);
                      answerGate(true);
                    }}
                  >
                    <BellOff size={13} aria-hidden="true" />
                    <span className="key-filter__option-label">
                      {t('status.analysis.gateMute')}
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
          </footer>
        </div>
      </Modal>
    </div>
  );
}
