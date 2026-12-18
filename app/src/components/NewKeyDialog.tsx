import { useEffect, useMemo, useState } from 'react';
import { FileUp, Loader2, Plus, Trash2 } from 'lucide-react';
import { Input } from 'antd';
import { useTranslation } from 'react-i18next';

import { api, toIpcError } from '../lib/ipc';
import {
  DRAFT_KEY_TYPES,
  draftFieldLabelKey,
  draftOps,
  draftShapeOf,
  draftTypeLabel,
  emptyRow,
  validateDraft,
  type DraftKeyType,
  type KeyDraft,
  type RowField,
} from '../lib/keyDraft';
import { DatabaseSelect } from './DatabaseSelect';
import { Button, Field, IconButton, Modal, Select, type SelectOption } from './ui';

interface NewKeyDialogProps {
  connectionId: string;
  /** Database the dialog opens on (the active database). */
  db: number;
  /** How many databases this server exposes, for the database dropdown. */
  databases: number;
  open: boolean;
  onClose: () => void;
  /** Prefix a tree node hands over, so a key under it starts already named. */
  initialName?: string;
  /**
   * Reports a successful create so the panel can close this form, select the
   * new key and refresh the list it belongs to. Carries the database the key
   * landed in — the form can target another one than the panel is showing.
   */
  onCreated: (db: number, key: string) => void;
  /** Hands off to the bulk "import data" dialog; the create form stays open. */
  onImport: () => void;
}

function initialDraft(db: number, name = ''): KeyDraft {
  // -1 is Redis's own "no expiry" sentinel, so the field reads the same way
  // whether the key was created here or inspected later.
  return { type: 'string', name, db, ttl: '-1', text: '', rows: [emptyRow('string')] };
}

/**
 * Create a key of any of the seven types. The type drives the value area —
 * a text area for a string or JSON document, a repeatable row grid for the
 * collections — and the whole draft is checked before a command is sent.
 */
export function NewKeyDialog({
  connectionId,
  db,
  databases,
  open,
  onClose,
  onCreated,
  onImport,
  initialName,
}: NewKeyDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<KeyDraft>(() => initialDraft(db, initialName));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Every opening starts clean, lands on the database the panel is showing and
  // keeps the prefix the row that opened it handed over; a draft left over from
  // a cancelled attempt belongs to nothing.
  useEffect(() => {
    if (open) {
      setDraft(initialDraft(db, initialName));
      setBusy(false);
      setError(null);
    }
  }, [open, db, initialName]);

  const shape = useMemo(() => draftShapeOf(draft.type), [draft.type]);
  const problem = useMemo(() => (busy ? null : validateDraft(draft)), [busy, draft]);
  // Any non-positive number (the -1 default included) means the key never expires.
  const permanent = !(Number.parseFloat(draft.ttl) > 0);

  // The colour of a type is part of its name, so the dot travels with the label
  // — into the box and into every row of the popup.
  const typeOptions = useMemo<SelectOption[]>(
    () =>
      DRAFT_KEY_TYPES.map((option) => ({
        value: option,
        label: (
          <span className="new-key__type">
            <span className={`new-key__dot new-key__dot--${option}`} aria-hidden="true" />
            <span>{draftTypeLabel(option)}</span>
          </span>
        ),
      })),
    [],
  );

  function patch(changes: Partial<KeyDraft>) {
    setDraft((current) => ({ ...current, ...changes }));
  }

  function changeType(type: DraftKeyType) {
    setDraft((current) => ({ ...current, type, rows: [emptyRow(type)] }));
  }

  function updateRow(index: number, field: RowField, value: string) {
    setDraft((current) => {
      const rows = current.rows.map((row, position) => (position === index ? { ...row, [field]: value } : row));
      return { ...current, rows };
    });
  }

  function addRow(index: number) {
    setDraft((current) => {
      const rows = [...current.rows];
      rows.splice(index + 1, 0, emptyRow(current.type));
      return { ...current, rows };
    });
  }

  function removeRow(index: number) {
    setDraft((current) => {
      if (current.rows.length === 1) {
        return { ...current, rows: [emptyRow(current.type)] };
      }
      return { ...current, rows: current.rows.filter((_, position) => position !== index) };
    });
  }

  async function create() {
    if (problem || busy) {
      return;
    }
    setBusy(true);
    setError(null);
    const key = draft.name.trim();
    const { ops, ttlMs: collectionTtl } = draftOps(draft);
    try {
      for (const op of ops) {
        await api.valueWrite(connectionId, draft.db, op);
      }
      if (collectionTtl) {
        await api.keySetTtl(connectionId, draft.db, key, collectionTtl);
      }
      onCreated(draft.db, key);
    } catch (caught) {
      setError(toIpcError(caught).message);
      setBusy(false);
    }
  }

  const disabled = !open || busy || problem !== null;

  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} labelledBy="new-key-title" className="new-key">
      <form
        className="modal__panel new-key__panel"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        {/* The dialog keeps an accessible name without a visible header band. */}
        <h2 id="new-key-title" className="sr-only">
          {t('keyspace.newKey')}
        </h2>

        <div className="modal__body new-key__body">
          <div className="new-key__grid">
            <Field label={t('keyspace.newKeyName')}>
              <Input
                data-autofocus
                className="input mono"
                type="text"
                value={draft.name}
                spellCheck={false}
                autoComplete="off"
                placeholder="user:42:name"
                onChange={(event) => patch({ name: event.target.value })}
              />
            </Field>

            <Field label={t('keyspace.newKeyDb')}>
              <DatabaseSelect
                className="mono"
                value={draft.db}
                max={databases - 1}
                onChange={(next) => patch({ db: next })}
              />
            </Field>

            <Field label={t('keyspace.newKeyType')}>
              <Select
                value={draft.type}
                options={typeOptions}
                onChange={(value) => changeType(value as DraftKeyType)}
              />
            </Field>

            <Field label={t('keyspace.newKeyTtl')}>
              <div className="new-key__ttl">
                <Input
                  className="input new-key__ttl-input"
                  type="number"
                  step={1}
                  min={-1}
                  value={draft.ttl}
                  placeholder="-1"
                  onChange={(event) => {
                    const raw = event.target.value;
                    const num = Number.parseFloat(raw);
                    // -1 is the floor: below it the field would mean nothing.
                    patch({ ttl: raw !== '' && Number.isFinite(num) && num < -1 ? '-1' : raw });
                  }}
                />
                <span className="new-key__ttl-unit">{t('keyspace.newKeyTtlUnit')}</span>
                <Button
                  type="button"
                  small
                  variant={permanent ? 'primary' : 'secondary'}
                  className="new-key__ttl-permanent"
                  onClick={() => patch({ ttl: permanent ? '60' : '-1' })}
                >
                  {t('keyspace.newKeyPermanent')}
                </Button>
              </div>
            </Field>
          </div>

          <div className="new-key__value">
            <div className="new-key__value-head">
              <span className="field__label">{t('keyspace.newKeyValue')}</span>
            </div>

            {shape.layout === 'text' ? (
              <Input.TextArea
                className={`input new-key__text${draft.type === 'json' ? ' mono' : ''}`}
                value={draft.text}
                spellCheck={false}
                rows={8}
                placeholder={draft.type === 'json' ? '{ "field": "value" }' : 'value'}
                onChange={(event) => patch({ text: event.target.value })}
              />
            ) : (
              <div className="new-key__rows">
                {draft.rows.map((row, index) => (
                  <div
                    key={index}
                    className="new-key__row"
                    style={{
                      gridTemplateColumns: `repeat(${shape.fields.length}, minmax(0, 1fr)) auto auto`,
                    }}
                  >
                    {shape.fields.map((field) => (
                      <Input
                        key={field}
                        className="input new-key__cell mono"
                        type={field === 'score' ? 'number' : 'text'}
                        step={field === 'score' ? 'any' : undefined}
                        value={row[field] ?? ''}
                        spellCheck={false}
                        placeholder={t(draftFieldLabelKey(field))}
                        onChange={(event) => updateRow(index, field, event.target.value)}
                      />
                    ))}
                    <IconButton
                      label={t('keyspace.newKeyAddRow')}
                      data-tooltip={t('keyspace.newKeyAddRow')}
                      onClick={() => addRow(index)}
                    >
                      <Plus size={14} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      label={t('keyspace.newKeyDeleteRow')}
                      data-tooltip={t('keyspace.newKeyDeleteRow')}
                      onClick={() => removeRow(index)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </IconButton>
                  </div>
                ))}
              </div>
            )}
          </div>

          {error || (problem && draft.name.trim() !== '') ? (
            <p className="modal__error" role="alert">
              {error ?? (problem ? t(problem) : null)}
            </p>
          ) : null}
        </div>

        <footer className="modal__foot">
          <Button
            type="button"
            variant="secondary"
            icon={<FileUp size={13} aria-hidden="true" />}
            onClick={onImport}
            disabled={busy}
          >
            {t('keyspace.newKeyImport')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={disabled}
            icon={busy ? <Loader2 size={13} className="spin" /> : undefined}
          >
            {t('common.create')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
