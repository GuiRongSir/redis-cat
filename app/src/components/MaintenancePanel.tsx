import {
  Check,
  Copy,
  DatabaseBackup,
  Eye,
  EyeOff,
  FileSearch,
  HardDrive,
  RotateCw,
  Save,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { PATH_MASK } from '../lib/format';
import { api, toIpcError } from '../lib/ipc';
import type { ConnectionProfile } from '../lib/types';
import { useToastStore } from '../store/toast';
import { ArchiveJobs } from './ArchiveJobs';
import { RdbRestoreDialog } from './RdbRestoreDialog';
import { Button, IconButton } from './ui';

type PersistKind = 'save' | 'bgsave' | 'bgrewriteaof';

interface MaintenancePanelProps {
  profile: ConnectionProfile;
}

/**
 * The three writes that reach the server's disk, kept apart from the analysis
 * page: one of them reads the keyspace, these three change it.
 *
 * The file path at the top is where `SAVE`/`BGSAVE` would land. Each trigger
 * asks once before it runs, and only one may be asking at a time — the cost of
 * a stray press here is a stalled server, not a wasted read. What a command
 * does and what it costs are written on its own card, not behind a mark.
 */
export function MaintenancePanel({ profile }: MaintenancePanelProps) {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const [snapshotPath, setSnapshotPath] = useState<string | null>(null);
  const [pathRevealed, setPathRevealed] = useState(false);
  const [saving, setSaving] = useState<PersistKind | null>(null);
  const [confirming, setConfirming] = useState<PersistKind | null>(null);
  const [restoring, setRestoring] = useState(false);

  // A different server is a different disk: neither the path nor an armed
  // trigger may survive the switch.
  useEffect(() => {
    setConfirming(null);
    setRestoring(false);
    setSnapshotPath(null);
    setPathRevealed(false);
  }, [profile.id]);

  // Where `SAVE`/`BGSAVE` would write is a `CONFIG GET` pair; a server that
  // answers neither setting leaves the caption off rather than reporting a
  // failure of its own.
  useEffect(() => {
    let stopped = false;
    api
      .snapshotPath(profile.id)
      .then((path) => {
        if (!stopped) {
          setSnapshotPath(path);
        }
      })
      .catch(() => {
        if (!stopped) {
          setSnapshotPath(null);
        }
      });
    return () => {
      stopped = true;
    };
  }, [profile.id]);

  async function handlePersist(kind: PersistKind) {
    setSaving(kind);
    try {
      if (kind === 'save') {
        await api.serverSave(profile.id);
        pushToast('success', t('status.saveDone'));
      } else if (kind === 'bgsave') {
        await api.bgsave(profile.id);
        pushToast('success', t('status.bgsaveDone'));
      } else {
        await api.bgrewriteaof(profile.id);
        pushToast('success', t('status.bgrewriteaofDone'));
      }
    } catch (cause) {
      pushToast('error', toIpcError(cause).message);
    } finally {
      setSaving(null);
    }
  }

  /** The confirmed press: whichever trigger is armed runs, then the arm clears. */
  function runConfirmed() {
    if (!confirming) {
      return;
    }
    const kind = confirming;
    setConfirming(null);
    void handlePersist(kind);
  }

  // The three persistence operations, one card each: the command, what it does
  // to the server, what it costs, and the trigger. Every trigger asks first —
  // the same press-confirm pair on all three, so none of them is the one you
  // can set off by a stray click.
  const operations = [
    {
      key: 'save',
      command: 'SAVE',
      kind: 'save' as const,
      icon: <Save size={15} aria-hidden="true" />,
      blocking: true,
    },
    {
      key: 'bgsave',
      command: 'BGSAVE',
      kind: 'bgsave' as const,
      icon: <DatabaseBackup size={15} aria-hidden="true" />,
      blocking: false,
    },
    {
      key: 'aof',
      command: 'BGREWRITEAOF',
      kind: 'bgrewriteaof' as const,
      icon: <RotateCw size={15} aria-hidden="true" />,
      blocking: false,
    },
  ];

  return (
    <div className="maintenance">
      {snapshotPath ? (
        <div className="tune-file">
          <HardDrive size={14} aria-hidden="true" />
          <span className="tune-file__label">{t('status.tune.snapshot')}</span>
          <span
            className={`tune-file__path mono${pathRevealed ? '' : ' tune-file__path--masked'}`}
            data-tooltip-when-clipped={pathRevealed ? '' : undefined}
          >
            {pathRevealed ? snapshotPath : PATH_MASK}
          </span>
          <IconButton
            label={pathRevealed ? t('status.tune.hidePath') : t('status.tune.showPath')}
            className="tune-file__act"
            aria-pressed={pathRevealed}
            onClick={() => setPathRevealed((value) => !value)}
          >
            {pathRevealed ? (
              <Eye size={13} aria-hidden="true" />
            ) : (
              <EyeOff size={13} aria-hidden="true" />
            )}
          </IconButton>
          <IconButton
            label={t('status.tune.copyPath')}
            className="tune-file__act"
            disabled={!pathRevealed}
            onClick={() => void copyToClipboard(snapshotPath)}
          >
            <Copy size={12} aria-hidden="true" />
          </IconButton>
        </div>
      ) : null}

      <div className="tune-grid">
        {operations.map((entry) => (
          <article
            key={entry.key}
            className={`tune-card${confirming === entry.kind ? ' tune-card--armed' : ''}`}
          >
            <header className="tune-card__head">
              <span className="tune-card__icon">{entry.icon}</span>
              {entry.blocking ? (
                <span className="tune-card__chip">{t('status.tune.blocking')}</span>
              ) : null}
            </header>
            {/* What is pressed, named twice — the command it sends, then the
                word for what that does — with the notes the card used to keep
                behind a mark: both of them are on the card now. */}
            <div className="tune-card__title">
              <span className="tune-card__command mono">{entry.command}</span>
              <span className="tune-card__caption">
                {t(`status.tune.${entry.key}.alias`)}
              </span>
            </div>
            <p className="tune-card__body">{t(`status.tune.${entry.key}.body`)}</p>
            <p className="tune-card__note">{t(`status.tune.${entry.key}.note`)}</p>
            <footer className="tune-card__foot">
              {confirming === entry.kind ? (
                <span className="tune-card__confirm">
                  <Button
                    variant="danger"
                    small
                    icon={<Check size={12} aria-hidden="true" />}
                    onClick={runConfirmed}
                  >
                    {t('status.tune.confirm')}
                  </Button>
                  <Button variant="ghost" small onClick={() => setConfirming(null)}>
                    {t('common.cancel')}
                  </Button>
                </span>
              ) : (
                <Button
                  variant="secondary"
                  small
                  loading={saving === entry.kind}
                  disabled={saving !== null}
                  onClick={() => setConfirming(entry.kind)}
                >
                  {t(`status.tune.${entry.key}.action`)}
                </Button>
              )}
            </footer>
          </article>
        ))}

        {/* The other direction: a dump file read back into this instance. The
            file is analysed before anything is decided, so it stands with the
            three writes as one more operation rather than a page of its own. */}
        <article className="tune-card">
          <header className="tune-card__head">
            <span className="tune-card__icon">
              <FileSearch size={15} aria-hidden="true" />
            </span>
          </header>
          <div className="tune-card__title">
            <span className="tune-card__command mono">RESTORE</span>
            <span className="tune-card__caption">{t('restore.sectionTitle')}</span>
          </div>
          <p className="tune-card__body">{t('restore.sectionBody')}</p>
          <p className="tune-card__note">{t('restore.note')}</p>
          <footer className="tune-card__foot">
            <Button variant="secondary" small onClick={() => setRestoring(true)}>
              {t('restore.open')}
            </Button>
          </footer>
        </article>
      </div>

      <ArchiveJobs connectionId={profile.id} inline />

      <RdbRestoreDialog
        profile={profile}
        open={restoring}
        onClose={() => setRestoring(false)}
      />
    </div>
  );
}
