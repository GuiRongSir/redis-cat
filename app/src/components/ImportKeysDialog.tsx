import { useEffect, useMemo, useState } from 'react';
import { FileUp, FolderOpen, Loader2, TriangleAlert } from 'lucide-react';
import { Checkbox, Input, Segmented } from 'antd';
import { useTranslation } from 'react-i18next';

import { baseName } from '../lib/export';
import { toIpcError } from '../lib/ipc';
import type {
  ConnectionProfile,
  ImportPlan,
  ImportPolicy,
  ImportTtlMode,
} from '../lib/types';
import { useArchiveStore } from '../store/archive';
import { useConnectionStore } from '../store/connections';
import { useEditionStore } from '../store/edition';
import { LicenseLimitNotice } from './LicenseLimitNotice';
import { DatabaseSelect } from './DatabaseSelect';
import { Button, Field, Modal, Select } from './ui';

interface ImportKeysDialogProps {
  profile: ConnectionProfile;
  /** How many databases this server exposes, for the database dropdown. */
  databases: number;
  /** Database the dialog opens on; the restore writes here unless changed. */
  defaultDb: number;
  open: boolean;
  onClose: () => void;
}

/** Conflict choices, in the order the dialog lists them. */
const POLICIES: ImportPolicy[] = ['replace', 'skip', 'rename'];

/** Expiry choices: keep the archive's own TTL, strip it, or fix one value. */
const TTL_MODES: ImportTtlMode[] = ['keep', 'never', 'custom'];

/** Units a custom TTL offers; the field holds a count times one of these. */
const TTL_UNITS = [
  { key: 'sec', ms: 1000 },
  { key: 'min', ms: 60_000 },
  { key: 'hour', ms: 3_600_000 },
  { key: 'day', ms: 86_400_000 },
] as const;

/**
 * The "import data" step: everything a restore needs is gathered here before a
 * single `RESTORE` goes out — which connection and database it lands in, which
 * file, what to do about names already present, and what to do about their
 * expiry. Reading the file is the native panel's job; this form only stages the
 * answer and confirms it.
 */
export function ImportKeysDialog({
  profile,
  databases,
  defaultDb,
  open,
  onClose,
}: ImportKeysDialogProps) {
  const { t } = useTranslation();
  const planImport = useArchiveStore((state) => state.planImport);
  const runImport = useArchiveStore((state) => state.runImport);
  const profiles = useConnectionStore((state) => state.profiles);
  const runtimes = useConnectionStore((state) => state.runtimes);
  const importLimit = useEditionStore((state) => state.info?.limits.archiveImport ?? 0);
  const limited = useEditionStore((state) => {
    const info = state.info;
    return info !== null && !info.capabilities.importExport;
  });

  const [targetId, setTargetId] = useState(profile.id);
  const [db, setDb] = useState(defaultDb);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [policy, setPolicy] = useState<ImportPolicy>('replace');
  const [ttlMode, setTtlMode] = useState<ImportTtlMode>('keep');
  const [ttlValue, setTtlValue] = useState('');
  const [ttlUnit, setTtlUnit] = useState(0);
  const [reload, setReload] = useState(true);
  // One refused key is news, not a reason to leave the rest of a file unread;
  // the box is on unless the person asks the run to stop at the first fault.
  const [continueOnError, setContinueOnError] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Only a live, writable session can take a restore; every other connection
  // would fail on the first key, so it is not offered.
  const targets = useMemo(
    () => profiles.filter((item) => runtimes[item.id] !== undefined && !item.readOnly),
    [profiles, runtimes],
  );
  const dbCount = runtimes[targetId]?.databases ?? databases;
  // A command file names its own keys and its own expiries, so a clash policy
  // and an expiry choice are not questions it can answer.
  const replay = plan?.strategy === 'replay';

  // Every opening is a fresh form: a plan staged against another file, server or
  // database belongs to an attempt the person has since walked away from.
  useEffect(() => {
    if (open) {
      setTargetId(profile.id);
      setDb(defaultDb);
      setPlan(null);
      setPolicy('replace');
      setTtlMode('keep');
      setTtlValue('');
      setTtlUnit(0);
      setReload(true);
      setContinueOnError(true);
      setBusy(false);
      setError(null);
    }
  }, [open, defaultDb, profile.id]);

  // The staged records belong to one destination, so moving to another server
  // or database strands that plan — clear it and let the file be re-read
  // against what is now wanted, its "names taken" count recomputed.
  function changeTarget(next: string) {
    if (next === targetId) {
      return;
    }
    const count = runtimes[next]?.databases ?? 1;
    setTargetId(next);
    setDb(db < count ? db : 0);
    setPlan(null);
  }

  function changeDb(next: number) {
    if (next === db) {
      return;
    }
    setDb(next);
    setPlan(null);
  }

  async function browse() {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await planImport(targetId, db, t('archive.importFilter'));
      if (next) {
        setPlan(next);
      }
    } catch (caught) {
      setError(toIpcError(caught).message);
    } finally {
      setBusy(false);
    }
  }

  // A custom expiry is a count times its unit. -1 is Redis's own "no expiry"
  // sentinel and applies whatever the unit is, so any value at or below it lets
  // the key live forever; a blank or zero field leaves the run locked.
  function customMs(): number | null {
    const count = Number.parseInt(ttlValue, 10);
    if (!Number.isFinite(count)) {
      return null;
    }
    if (count <= -1) {
      return -1;
    }
    if (count === 0) {
      return null;
    }
    return count * TTL_UNITS[ttlUnit].ms;
  }

  const canRun =
    plan !== null && !busy && (replay || ttlMode !== 'custom' || customMs() !== null);

  async function confirm() {
    if (!plan || !canRun) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await runImport(
        plan,
        policy,
        { connectionId: targetId, db, listedUnder: profile.id },
        { mode: ttlMode, ms: ttlMode === 'custom' ? customMs() : null },
        reload,
        continueOnError,
      );
      onClose();
    } catch (caught) {
      setBusy(false);
      setError(toIpcError(caught).message);
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      labelledBy="import-keys-title"
      className="import-keys"
    >
      <form
        className="modal__panel"
        onSubmit={(event) => {
          event.preventDefault();
          void confirm();
        }}
      >
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <FileUp size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 id="import-keys-title" className="modal__title">
                {t('archive.dialogTitle')}
              </h2>
              <p className="modal__subtitle">{t('archive.importNote')}</p>
            </div>
          </div>
        </header>

        <div className="modal__body import-keys__body">
          <Field label={t('archive.conn')} htmlFor="import-target">
            <Select
              id="import-target"
              ariaLabel={t('archive.conn')}
              value={targetId}
              options={targets.map((item) => ({ value: item.id, label: item.name }))}
              onChange={(next) => changeTarget(String(next))}
            />
          </Field>

          <Field label={t('archive.dbLabel')} htmlFor="import-db">
            <DatabaseSelect
              id="import-db"
              ariaLabel={t('archive.dbLabel')}
              value={db}
              max={dbCount - 1}
              onChange={changeDb}
            />
          </Field>

          <Field label={t('archive.filePath')}>
            <div className="file-pick">
              <span
                className={`file-pick__value${plan ? '' : ' file-pick__value--empty'}`}
                title={plan?.path ?? ''}
              >
                {plan ? baseName(plan.path) : t('archive.pathEmpty')}
              </span>
              <Button
                type="button"
                variant="secondary"
                small
                icon={
                  busy ? (
                    <Loader2 size={13} className="spin" aria-hidden="true" />
                  ) : (
                    <FolderOpen size={13} aria-hidden="true" />
                  )
                }
                data-autofocus
                onClick={() => void browse()}
                disabled={busy}
              >
                {t('archive.browse')}
              </Button>
            </div>
            {plan ? (
              <span className="field__hint">
                {t(`archive.formatName.${plan.format}`)} ·{' '}
                {plan.existing === null
                  ? t('archive.summaryCommands', { total: plan.total.toLocaleString() })
                  : t('archive.summary', {
                      total: plan.total.toLocaleString(),
                      existing: plan.existing.toLocaleString(),
                    })}
              </span>
            ) : null}
            {plan && plan.skipped.length > 0 ? (
              <span className="field__hint">
                {t('archive.skippedRows', {
                  count: plan.skipped.length,
                  line: plan.skipped[0]!.line,
                  reason: plan.skipped[0]!.reason,
                })}
              </span>
            ) : null}
            {replay ? (
              <p className="import-keys__risk" role="status">
                <TriangleAlert size={14} aria-hidden="true" />
                <span>{t('archive.replayRisk')}</span>
              </p>
            ) : null}
            {plan?.source ? (
              <span className="field__hint import-keys__source">
                {t('archive.sourceFrom')}{' '}
                <span className="mono">
                  {plan.source.host}:{plan.source.port} · db{plan.source.db}
                </span>
              </span>
            ) : null}
          </Field>

          {replay ? null : (
            <div className="import-keys__group">
              <span className="field__label">{t('archive.conflict')}</span>
              <Segmented
                className="settings__segment"
                aria-label={t('archive.conflict')}
                value={policy}
                options={POLICIES.map((option) => ({
                  value: option,
                  label: t(`archive.conflictChoice.${option}`),
                }))}
                onChange={(value) => setPolicy(value as ImportPolicy)}
              />
            </div>
          )}

          {replay ? null : (
            <div className="import-keys__group">
              <span className="field__label">{t('archive.expiry')}</span>
              <Segmented
                className="settings__segment"
                aria-label={t('archive.expiry')}
                value={ttlMode}
                options={TTL_MODES.map((option) => ({
                  value: option,
                  label: t(`archive.expiryChoice.${option}`),
                }))}
                onChange={(value) => setTtlMode(value as ImportTtlMode)}
              />
              {ttlMode === 'custom' ? (
                <div className="import-keys__ttl">
                  <Input
                    className="input import-keys__ttl-input"
                    type="number"
                    min={-1}
                    step={1}
                    value={ttlValue}
                    placeholder="-1"
                    onChange={(event) => {
                      const raw = event.target.value;
                      const num = Number.parseFloat(raw);
                      // -1 is the floor: below it the field would mean nothing.
                      setTtlValue(raw !== '' && Number.isFinite(num) && num < -1 ? '-1' : raw);
                    }}
                  />
                  <Select
                    className="import-keys__ttl-unit"
                    value={ttlUnit}
                    options={TTL_UNITS.map((unit, index) => ({
                      value: index,
                      label: t(`archive.ttlUnit.${unit.key}`),
                    }))}
                    onChange={(value) => setTtlUnit(Number(value))}
                  />
                </div>
              ) : null}
            </div>
          )}

          <Checkbox
            className="import-keys__check"
            checked={continueOnError}
            onChange={(event) => setContinueOnError(event.target.checked)}
          >
            {t('archive.continueOnError')}
          </Checkbox>

          <Checkbox
            className="import-keys__check"
            checked={reload}
            onChange={(event) => setReload(event.target.checked)}
          >
            {t('archive.reload')}
          </Checkbox>

          {error ? (
            <p className="modal__error" role="alert">
              {error}
            </p>
          ) : null}
          {limited ? (
            <LicenseLimitNotice
              text={t('settings.licenseLimitArchiveImport', { count: importLimit })}
            />
          ) : null}
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!canRun}
            icon={busy ? <Loader2 size={13} className="spin" aria-hidden="true" /> : undefined}
          >
            {t('archive.confirmImport')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
