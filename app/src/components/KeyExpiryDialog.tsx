import { Input } from 'antd';
import { Clock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { clampTtlDraft, resolveTtl, TTL_PRESETS, TTL_UNITS } from '../lib/ttl';
import type { KeyType } from '../lib/types';
import { useValueStore } from '../store/value';
import { Button, Field, Modal, Select } from './ui';

interface KeyExpiryDialogProps {
  open: boolean;
  connectionId: string;
  db: number;
  keyName: string;
  /** The key's type, shown beside its name; null until its value has arrived. */
  keyType?: KeyType | null;
  onClose: () => void;
}

/**
 * Sets one key's expiry through a dialog of its own. The same field, units and
 * one-tap presets the inspector's TTL popover uses, so the two surfaces answer
 * the question the same way; -1 (or 0) clears the expiry, as everywhere else.
 */
export function KeyExpiryDialog({
  open,
  connectionId,
  db,
  keyName,
  keyType,
  onClose,
}: KeyExpiryDialogProps) {
  const { t } = useTranslation();
  // Opened empty: the presets are the quick answer, and a count typed by hand
  // must never arrive from the previous key's dialog.
  const [draft, setDraft] = useState('');
  const [unit, setUnit] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft('');
      setUnit(0);
      setBusy(false);
    }
  }, [open, keyName, db]);

  const ttl = resolveTtl(draft, TTL_UNITS[unit].ms);

  async function submit() {
    if (!ttl.valid || busy) {
      return;
    }
    setBusy(true);
    const ok = await useValueStore.getState().setTtl(connectionId, db, keyName, ttl.ms);
    setBusy(false);
    if (ok) {
      onClose();
    }
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      labelledBy="key-expiry-title"
      className="key-op"
    >
      <form
        className="modal__panel modal__panel--compact"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <Clock size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="key-expiry-title">
                {t('value.expiryTitle')}
              </h2>
            </div>
          </div>
          {/* The key line stands on its own below the title, flush with the
              header's left edge rather than tucked under the icon. */}
          <p className="modal__subtitle modal__keyline">
            {keyType ? (
              <span className={`value-type value-type--${keyType}`}>{keyType}</span>
            ) : null}
            <span className="modal__keyname mono" title={keyName}>
              {keyName}
            </span>
          </p>
        </header>

        <div className="modal__body">
          {/* Count and unit first, the one-tap answers right under them at the
              field's own height: a preset is a shortcut for the count above,
              not a second field of its own. */}
          <Field
            label={t('value.ttlCount')}
            htmlFor="key-expiry-count"
            hint={t('value.expiryNote')}
          >
            <div className="key-expiry__row">
              <Input
                id="key-expiry-count"
                className="input mono"
                type="number"
                min={-1}
                step={1}
                value={draft}
                disabled={busy}
                placeholder="-1"
                data-autofocus
                onChange={(event) => setDraft(clampTtlDraft(event.target.value))}
              />
              <Select
                className="key-expiry__unit"
                ariaLabel={t('value.ttlUnitLabel')}
                value={unit}
                options={TTL_UNITS.map((entry, index) => ({
                  value: index,
                  label: t(`value.ttlUnit.${entry.key}`),
                }))}
                onChange={(nextUnit) => setUnit(Number(nextUnit))}
              />
            </div>
            <div className="value-ttl__presets" role="group" aria-label={t('value.applyTtl')}>
              {TTL_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className="value-ttl__preset"
                  onClick={() => {
                    setDraft(preset.draft);
                    setUnit(preset.unit);
                  }}
                >
                  {t(`value.ttlPreset.${preset.key}`)}
                </button>
              ))}
            </div>
          </Field>
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!ttl.valid}>
            {t('value.save')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
