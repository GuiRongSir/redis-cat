import { Input } from 'antd';
import { Ellipsis, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/ipc';
import type { CustomDecoder } from '../lib/types';
import { useDecoderStore } from '../store/decoders';
import { Button, Field, IconButton, Modal, ToggleRow } from './ui';

interface Props {
  /** A blank row for a new decoder, or the record being edited. */
  value: CustomDecoder;
  onClose: () => void;
  /** The saved record, so a caller can select it the moment it exists. */
  onSaved?: (decoder: CustomDecoder) => void;
}

/** Which direction of the round trip the form is currently editing. */
type Side = 'decode' | 'encode';

/**
 * The one form a custom decoder is written in. Both the settings section and
 * the value panel's decoder menu open it, so a decoder can be added from the
 * place it is about to be used.
 *
 * A decoder is an external program plus its command-line arguments, read one way
 * (decode) and, optionally, written back the other (encode). The two directions
 * are edited on separate tabs because a program and its arguments are easy to
 * mix up when four path/arg fields sit stacked in one column. Arguments are a
 * list rather than one string so a single argument may itself contain a space —
 * the shell is never involved, so nothing would re-join a quoted run.
 */
export function DecoderDialog({ value: initial, onClose, onSaved }: Props) {
  const { t } = useTranslation();
  const upsert = useDecoderStore((s) => s.upsert);

  const [value, setValue] = useState(initial);
  const [side, setSide] = useState<Side>('decode');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function set<K extends keyof CustomDecoder>(key: K, v: CustomDecoder[K]) {
    setValue((prev) => ({ ...prev, [key]: v }));
  }

  // Only the decode direction is required: an encoder-less decoder still reads
  // values, it just cannot write them back (the value panel keeps it read-only).
  const canSave = Boolean(value.name.trim() && value.decodePath.trim());

  async function save() {
    if (!canSave || saving) return;
    setSaving(true);
    setError(null);
    try {
      const saved = await upsert({
        ...value,
        // Blank argument rows are just room left to type; they are not arguments.
        decodeArgs: cleanArgs(value.decodeArgs),
        encodeArgs: cleanArgs(value.encodeArgs),
      });
      onSaved?.(saved);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  }

  const pathValue = side === 'decode' ? value.decodePath : value.encodePath;
  const argsValue = side === 'decode' ? value.decodeArgs : value.encodeArgs;

  // The exact command line this side will run, shown live so a mis-ordered
  // program/argument pair is caught while typing rather than on save.
  const previewCommand = [pathValue, ...cleanArgs(argsValue)].join(' ').trim();

  function setPath(next: string) {
    if (side === 'decode') {
      set('decodePath', next);
    } else {
      set('encodePath', next);
    }
  }

  function setArgs(next: string[]) {
    if (side === 'decode') {
      set('decodeArgs', next);
    } else {
      set('encodeArgs', next);
    }
  }

  async function browse() {
    try {
      const picked = await api.filePickPath();
      // A dismissed panel leaves the field exactly as it was.
      if (picked) setPath(picked);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Modal open onClose={onClose} labelledBy="decoder-modal-title" className="decoder-modal">
      <form
        className="modal__panel"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        noValidate
      >
        <header className="modal__head">
          <h2 className="modal__title" id="decoder-modal-title">
            {value.id ? t('settings.decoder.editTitle') : t('settings.decoder.addTitle')}
          </h2>
        </header>

        <div className="modal__body decoder-modal__body">
          <Field label={`${t('settings.decoder.name')} *`}>
            <Input
              className="input"
              value={value.name}
              placeholder={t('settings.decoder.namePlaceholder')}
              onChange={(e) => set('name', e.target.value)}
              data-autofocus
            />
          </Field>

          <div className="decoder-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={side === 'decode'}
              className={`decoder-tabs__tab${side === 'decode' ? ' is-active' : ''}`}
              onClick={() => setSide('decode')}
            >
              {t('settings.decoder.decodeTab')}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={side === 'encode'}
              className={`decoder-tabs__tab${side === 'encode' ? ' is-active' : ''}`}
              onClick={() => setSide('encode')}
            >
              {t('settings.decoder.encodeTab')}
            </button>
          </div>

          <Field
            label={`${
              side === 'decode' ? t('settings.decoder.decodePath') : t('settings.decoder.encodePath')
            } *`}
            hint={t('settings.decoder.pathHint')}
          >
            <div className="decoder-path">
              <Input
                className="input mono"
                value={pathValue}
                placeholder={t('settings.decoder.pathPlaceholder')}
                spellCheck={false}
                onChange={(e) => setPath(e.target.value)}
              />
              <IconButton label={t('settings.decoder.browse')} className="decoder-path__pick" onClick={() => void browse()}>
                <Ellipsis size={16} aria-hidden="true" />
              </IconButton>
            </div>
          </Field>

          <Field label={t('settings.decoder.args')} hint={t('settings.decoder.argsHint')}>
            <ArgRows
              args={argsValue}
              placeholder={t('settings.decoder.argPlaceholder')}
              addLabel={t('settings.decoder.argAdd')}
              removeLabel={t('settings.decoder.argRemove')}
              onChange={setArgs}
            />
          </Field>

          <div className="decoder-preview">
            <span className="decoder-preview__label">{t('settings.decoder.preview')}</span>
            <code className="decoder-preview__cmd mono">
              {previewCommand || t('settings.decoder.previewEmpty')}
            </code>
          </div>

          <ToggleRow
            id="decoder-auto"
            label={t('settings.decoder.autoDecode')}
            hint={t('settings.decoder.autoDecodeHint')}
            checked={value.autoDecode}
            onChange={(v) => set('autoDecode', v)}
          />

          {error ? <p className="modal__error">{error}</p> : null}
        </div>

        <footer className="modal__foot">
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <div className="modal__foot-spacer" />
          <Button type="submit" variant="primary" disabled={!canSave || saving}>
            {t('settings.decoder.save')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

/**
 * The running arguments, one per row. Every row carries its own add (inserts
 * below) and remove, so a whole command line is assembled without ever asking
 * the person to hand-space a single field or worry about quoting.
 */
function ArgRows({
  args,
  placeholder,
  addLabel,
  removeLabel,
  onChange,
}: {
  args: string[];
  placeholder: string;
  addLabel: string;
  removeLabel: string;
  onChange: (next: string[]) => void;
}) {
  // An empty list still shows one blank row: the field is where the first
  // argument is typed, and a list with no room to type is not a list editor.
  const rows = args.length ? args : [''];

  function update(index: number, next: string) {
    const copy = [...rows];
    copy[index] = next;
    onChange(copy);
  }

  function insert(index: number) {
    const copy = [...rows];
    copy.splice(index + 1, 0, '');
    onChange(copy);
  }

  function remove(index: number) {
    const kept = rows.filter((_, i) => i !== index);
    onChange(kept.length ? kept : ['']);
  }

  return (
    <div className="decoder-args">
      {rows.map((arg, index) => (
        <div className="decoder-args__row" key={index}>
          <Input
            className="input mono"
            value={arg}
            placeholder={placeholder}
            spellCheck={false}
            onChange={(e) => update(index, e.target.value)}
          />
          <IconButton label={addLabel} onClick={() => insert(index)}>
            <Plus size={14} aria-hidden="true" />
          </IconButton>
          <IconButton label={removeLabel} className="decoder-args__remove" onClick={() => remove(index)}>
            <Trash2 size={14} aria-hidden="true" />
          </IconButton>
        </div>
      ))}
    </div>
  );
}

/** Drop the blank rows left to type in, and any stray outer whitespace. */
function cleanArgs(args: string[]): string[] {
  return args.map((arg) => arg.trim()).filter((arg) => arg !== '');
}

/** A blank record, shaped the way the backend expects a new one. */
export function blankDecoder(): CustomDecoder {
  return {
    id: '',
    name: '',
    decodePath: '',
    decodeArgs: [],
    encodePath: '',
    encodeArgs: [],
    autoDecode: false,
    sort: 0,
  };
}
