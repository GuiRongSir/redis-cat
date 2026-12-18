import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Ban, Download, Loader2, Upload, X } from 'lucide-react';

import { archiveOutcome, archivePercent, splitConflicts, splitRefusals } from '../lib/archive';
import { baseName } from '../lib/export';
import type { ArchiveSettledEvent } from '../lib/types';
import type { ArchiveJob as ArchiveJobView } from '../store/archive';
import { useArchiveStore, EMPTY_JOBS } from '../store/archive';
import { useConnectionStore } from '../store/connections';
import { Button } from './ui';

interface ArchiveJobsProps {
  connectionId: string;
  /** True where the strip belongs to a page that scrolls, not to the overlay. */
  inline?: boolean;
}

/**
 * The strip a dump restore reports itself in. The job outlives the panel that
 * started it, so this only reads what the store was told: its meter and a stop
 * or a dismiss at the end. Exports and imports have cards in the corner window
 * instead.
 */
export function ArchiveJobs({ connectionId, inline = false }: ArchiveJobsProps) {
  const jobs = useArchiveStore((state) => state.byConn[connectionId] ?? EMPTY_JOBS);
  // Exports and imports still live here — their progress and cancellation run
  // through this store — but showing a job on two strips at once would paint
  // it twice.
  const shown = jobs.filter((job) => job.kind !== 'export' && job.kind !== 'import');
  if (shown.length === 0) {
    return null;
  }
  return (
    <div className={inline ? 'archive-inline' : 'archive-dock'}>
      <ul className="archive-jobs" aria-label="archive">
        {shown.map((job) => (
          <ArchiveJob key={job.id} job={job} />
        ))}
      </ul>
    </div>
  );
}

function ArchiveJob({ job }: { job: ArchiveJobView }) {
  const { t } = useTranslation();
  const cancel = useArchiveStore((state) => state.cancel);
  const dismiss = useArchiveStore((state) => state.dismiss);
  const targetName = useConnectionStore(
    (state) => state.profiles.find((item) => item.id === job.target?.connectionId)?.name,
  );
  const [stopping, setStopping] = useState(false);
  const percent = archivePercent(job.done, job.total);
  const Icon = job.kind === 'export' ? Download : Upload;

  return (
    <li className={`archive-job${job.running ? ' archive-job--running' : ''}`}>
      <span className={`archive-job__icon archive-job__icon--${job.kind}`}>
        {job.running ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <Icon size={13} aria-hidden="true" />}
      </span>
      <div className="archive-job__main">
        <div className="archive-job__head">
          <span className="archive-job__kind">{t(`archive.kind.${job.kind}`)}</span>
          {job.target ? (
            <span className="archive-job__target mono">
              {t('archive.into', {
                name: targetName ?? job.target.connectionId,
                db: job.target.db,
              })}
            </span>
          ) : null}
          <span className="archive-job__file mono" title={job.path}>
            {baseName(job.path)}
          </span>
          <span className="archive-job__tally mono">
            {job.done.toLocaleString()} / {job.total.toLocaleString()}
          </span>
        </div>
        <div className="archive-job__meter-row">
          <div
            className="batch-meter archive-job__meter"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={job.total}
            aria-valuenow={job.done}
          >
            <span style={{ width: `${percent}%` }} />
          </div>
          <span className="archive-job__percent mono">{percent}%</span>
        </div>
        {job.running && job.current ? (
          <p className="archive-job__current mono" title={job.current}>
            {job.current}
          </p>
        ) : null}
        {job.settled ? <SettledNote event={job.settled} kind={job.kind} /> : null}
      </div>
      {job.running ? (
        <Button
          variant="ghost"
          small
          icon={<Ban size={12} aria-hidden="true" />}
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            void cancel(job.id).finally(() => setStopping(false));
          }}
        >
          {t('archive.stop')}
        </Button>
      ) : (
        <button
          type="button"
          className="archive-job__dismiss"
          aria-label={t('archive.dismiss')}
          data-tooltip={t('archive.dismiss')}
          onClick={() => dismiss(job.id)}
        >
          <X size={13} aria-hidden="true" />
        </button>
      )}
    </li>
  );
}

/** The one line a finished job leaves behind: how much, or what went wrong. */
function SettledNote({
  event,
  kind,
}: {
  event: ArchiveSettledEvent;
  kind: ArchiveJobView['kind'];
}) {
  const { t } = useTranslation();
  const outcome = archiveOutcome(event);
  if (outcome === 'error') {
    return <p className="archive-job__note archive-job__note--error">{event.error}</p>;
  }
  const affected = event.affected.toLocaleString();
  if (outcome === 'cancelled') {
    return (
      <p className="archive-job__note archive-job__note--cancelled">
        {t('archive.cancelled', { affected, total: event.total.toLocaleString() })}
      </p>
    );
  }
  const { shown, hidden } = splitConflicts(event.conflicts);
  const refusals = splitRefusals(event.refusals);
  return (
    <p className={`archive-job__note archive-job__note--${outcome}`}>
      {t(`archive.${kind}Done`, { affected })}
      {outcome === 'partial' ? (
        <span className="archive-job__conflicts">
          {t('archive.leftOut', { skipped: event.conflicts.length.toLocaleString() })}
          {shown.length > 0 ? (
            <span className="mono">
              {' '}
              {shown.join(', ')}
              {hidden > 0 ? ` +${hidden}` : ''}
            </span>
          ) : null}
        </span>
      ) : null}
      {refusals.shown.length > 0 ? (
        <span className="archive-job__conflicts">
          {t('archive.refused', { refused: event.refusals.length.toLocaleString() })}
          {refusals.shown.map((line) => (
            <span key={line} className="mono archive-job__refusal" title={line}>
              {line}
            </span>
          ))}
          {refusals.hidden > 0 ? <span className="mono">+{refusals.hidden}</span> : null}
        </span>
      ) : null}
    </p>
  );
}
