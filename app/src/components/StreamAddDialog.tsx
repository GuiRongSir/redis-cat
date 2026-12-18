import { Check, Loader2, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox, Input } from 'antd';

import { Button, Field, IconButton, Modal } from './ui';

interface FieldDraft {
  field: string;
  value: string;
}

interface StreamAddDialogProps {
  open: boolean;
  keyName: string;
  busy?: boolean;
  onCancel: () => void;
  onSave: (id: string, fields: FieldDraft[], reload: boolean) => void;
}

/** Add one stream entry from a dialog, leaving the value grid uncluttered. */
export function StreamAddDialog({
  open,
  keyName,
  busy = false,
  onCancel,
  onSave,
}: StreamAddDialogProps) {
  const { t } = useTranslation();
  const [id, setId] = useState('*');
  const [pairs, setPairs] = useState<FieldDraft[]>([{ field: '', value: '' }]);
  const [reload, setReload] = useState(true);

  useEffect(() => {
    if (open) {
      setId('*');
      setPairs([{ field: '', value: '' }]);
      setReload(true);
    }
  }, [open]);

  const fields = pairs.filter((pair) => pair.field.trim() !== '');
  const canSave = fields.length > 0 && !busy;

  function save() {
    if (!canSave) {
      return;
    }
    onSave(
      id.trim() || '*',
      fields.map((pair) => ({ field: pair.field.trim(), value: pair.value })),
      reload,
    );
  }

  return (
    <Modal open={open} onClose={onCancel} labelledBy="stream-add-title" className="insert-value">
      <div className="modal__panel">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <Plus size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="stream-add-title">
                {t('stream.addTitle')}
              </h2>
              <p className="modal__subtitle mono" title={keyName}>
                {keyName}
              </p>
            </div>
          </div>
        </header>
        <div className="modal__body insert-value__body">
          <Field label={t('value.streamId')} htmlFor="stream-add-id">
            <Input
              id="stream-add-id"
              className="mono"
              value={id}
              placeholder="*"
              data-autofocus
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setId(event.target.value)}
              onPressEnter={() => canSave && save()}
            />
          </Field>

          <Field label={t('stream.addElements')}>
            <div className="new-key__rows">
              {pairs.map((pair, index) => (
                <div
                  className="new-key__row"
                  key={index}
                  style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr)) auto auto' }}
                >
                  <Input
                    className="input new-key__cell mono"
                    value={pair.field}
                    aria-label={t('value.field')}
                    placeholder={t('value.field')}
                    spellCheck={false}
                    onChange={(event) =>
                      setPairs((current) =>
                        current.map((row, position) =>
                          position === index ? { ...row, field: event.target.value } : row,
                        ),
                      )
                    }
                  />
                  <Input
                    className="input new-key__cell mono"
                    value={pair.value}
                    aria-label={t('value.value')}
                    placeholder={t('value.value')}
                    onPressEnter={() => canSave && save()}
                    onChange={(event) =>
                      setPairs((current) =>
                        current.map((row, position) =>
                          position === index ? { ...row, value: event.target.value } : row,
                        ),
                      )
                    }
                  />
                  <IconButton
                    label={t('value.add')}
                    data-tooltip={t('value.add')}
                    onClick={() =>
                      setPairs((current) => [
                        ...current.slice(0, index + 1),
                        { field: '', value: '' },
                        ...current.slice(index + 1),
                      ])
                    }
                  >
                    <Plus size={14} aria-hidden="true" />
                  </IconButton>
                  <IconButton
                    label={t('value.deleteField')}
                    data-tooltip={t('value.deleteField')}
                    disabled={pairs.length === 1}
                    onClick={() =>
                      setPairs((current) => current.filter((_, position) => position !== index))
                    }
                  >
                    <Trash2 size={14} aria-hidden="true" />
                  </IconButton>
                </div>
              ))}
            </div>
          </Field>

          <Checkbox
            className="insert-value__check"
            checked={reload}
            onChange={(event) => setReload(event.target.checked)}
          >
            {t('value.reloadAfterWrite')}
          </Checkbox>
        </div>
        <footer className="modal__foot">
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button
            variant="primary"
            icon={busy ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            disabled={!canSave}
            onClick={save}
          >
            {t('value.add')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
