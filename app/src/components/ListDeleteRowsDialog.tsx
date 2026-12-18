import { Check, Loader2, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { InputNumber } from 'antd';

import { useValueStore } from '../store/value';
import type { ValueWriteOp } from '../lib/types';
import { Button, Field, Modal } from './ui';

type DeleteMode = 'tail' | 'head' | 'keep';
const MODES: DeleteMode[] = ['tail', 'head', 'keep'];

interface ListDeleteRowsDialogProps {
  open: boolean;
  entryId: string;
  keyName: string;
  onCancel: () => void;
  onDeleted: () => void;
}

/**
 * Bulk row removal for a list key. All three modes resolve to one `LTRIM`:
 * dropping from either end, or keeping an inclusive index window.
 */
export function ListDeleteRowsDialog({
  open,
  entryId,
  keyName,
  onCancel,
  onDeleted,
}: ListDeleteRowsDialogProps) {
  const { t } = useTranslation();
  const saving = useValueStore((state) => state.entries[entryId]?.saving ?? false);
  const [mode, setMode] = useState<DeleteMode>('tail');
  const [count, setCount] = useState<number>(1);
  const [keepStart, setKeepStart] = useState<number>(0);
  const [keepEnd, setKeepEnd] = useState<number>(-1);

  useEffect(() => {
    if (open) {
      setMode('tail');
      setCount(1);
      setKeepStart(0);
      setKeepEnd(-1);
    }
  }, [open]);

  function buildOp(): ValueWriteOp | null {
    switch (mode) {
      case 'tail':
        return count < 1 ? null : { kind: 'listTrim', key: keyName, start: 0, end: -(count + 1) };
      case 'head':
        return count < 1 ? null : { kind: 'listTrim', key: keyName, start: count, end: -1 };
      case 'keep':
        return keepStart > keepEnd && keepEnd !== -1
          ? null
          : { kind: 'listTrim', key: keyName, start: keepStart, end: keepEnd };
    }
  }

  const canSave = !saving && buildOp() !== null;

  function confirm() {
    const op = buildOp();
    if (!canSave || !op) {
      return;
    }
    // A bulk trim shifts indexes above the browsed window too, so the reply's
    // first page is not the page the reader was on. Leave the envelope alone and
    // let the caller reload the exact window after the write lands.
    void useValueStore.getState().write(entryId, op, { reload: false }).then((ok) => {
      if (!ok) {
        return;
      }
      onDeleted();
    });
  }

  return (
    <Modal
      open={open}
      onClose={onCancel}
      labelledBy="list-delete-rows-title"
      className="insert-value list-delete"
    >
      <div className="modal__panel">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon modal__icon--danger">
              <Trash2 size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="list-delete-rows-title">
                {t('value.deleteRow')}
              </h2>
              <p className="modal__subtitle mono" title={keyName}>
                {keyName}
              </p>
            </div>
          </div>
        </header>
        <div className="modal__body insert-value__body">
          <Field label={t('value.deleteMode')}>
            <div className="batch-segment" role="group" aria-label={t('value.deleteMode')}>
              {MODES.map((item) => (
                <button
                  key={item}
                  type="button"
                  className={`batch-segment__opt${mode === item ? ' batch-segment__opt--on' : ''}`}
                  aria-pressed={mode === item}
                  onClick={() => setMode(item)}
                >
                  {t(`value.deleteMode_${item}`)}
                </button>
              ))}
            </div>
          </Field>

          {(mode === 'tail' || mode === 'head') ? (
            <Field label={t('value.deleteCount')}>
              <InputNumber
                className="list-delete__number"
                min={1}
                precision={0}
                value={count}
                onChange={(value) => setCount(Math.max(1, Math.floor(value ?? 1)))}
              />
            </Field>
          ) : null}

          {mode === 'keep' ? (
            <Field label={t('value.indexRangeKeep')}>
              <div className="list-delete__range">
                <InputNumber
                  className="list-delete__number"
                  precision={0}
                  value={keepStart}
                  onChange={(value) => setKeepStart(Math.floor(value ?? 0))}
                />
                <span className="list-delete__dash" aria-hidden="true">–</span>
                <InputNumber
                  className="list-delete__number"
                  precision={0}
                  value={keepEnd}
                  onChange={(value) => setKeepEnd(Math.floor(value ?? 0))}
                />
              </div>
            </Field>
          ) : null}

          <p className="list-delete__hint">{t('value.indexHint')}</p>
        </div>
        <footer className="modal__foot">
          <Button variant="ghost" disabled={saving} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button
            variant="danger"
            icon={saving ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            disabled={!canSave}
            onClick={confirm}
          >
            {t('common.ok')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
