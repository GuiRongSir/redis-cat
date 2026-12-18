import { useEffect, useState } from 'react';
import { Input } from 'antd';
import { Braces, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { snippetPreview } from '../lib/snippets';
import { useSnippetStore } from '../store/snippets';
import { Button, Modal } from './ui';

interface SnippetLibraryProps {
  open: boolean;
  onClose: () => void;
  /** Drops a snippet into the prompt; the dialog closes afterwards. */
  onInsert: (body: string) => void;
}

/** Saved command lines (typically `EVAL` scripts) kept on this machine. */
export function SnippetLibrary({ open, onClose, onInsert }: SnippetLibraryProps) {
  const { t } = useTranslation();
  const items = useSnippetStore((state) => state.items);
  const save = useSnippetStore((state) => state.save);
  const remove = useSnippetStore((state) => state.remove);

  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);
  /// Snippet id waiting for its second click before it is deleted.
  const [armed, setArmed] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setArmed(null);
      setError(null);
    }
  }, [open]);

  function submit() {
    if (!save(name, body)) {
      setError(t('console.snippetRequired'));
      return;
    }
    setName('');
    setBody('');
    setError(null);
  }

  return (
    <Modal open={open} onClose={onClose} labelledBy="snippet-title" className="snippet-library">
      <div className="modal__panel">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <Braces size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 id="snippet-title" className="modal__title">
                {t('console.snippetTitle')}
              </h2>
              <p className="modal__subtitle">
                {t('console.snippetSubtitle', { n: items.length })}
              </p>
            </div>
          </div>
        </header>

        <div className="modal__body snippet-library__body">
          {items.length === 0 ? (
            <p className="snippet-library__empty">{t('console.snippetEmpty')}</p>
          ) : (
            <ul className="snippet-list">
              {items.map((item) => (
                <li key={item.id} className="snippet-row">
                  <button
                    type="button"
                    className="snippet-row__main"
                    onClick={() => onInsert(item.body)}
                  >
                    <span className="snippet-row__name">{item.name}</span>
                    <span className="snippet-row__preview mono">{snippetPreview(item.body)}</span>
                  </button>
                  <button
                    type="button"
                    className={`snippet-row__delete${armed === item.id ? ' snippet-row__delete--armed' : ''}`}
                    data-tooltip={
                      armed === item.id ? t('console.snippetConfirm') : t('console.snippetDelete')
                    }
                    aria-label={
                      armed === item.id ? t('console.snippetConfirm') : t('console.snippetDelete')
                    }
                    onClick={() => {
                      if (armed === item.id) {
                        remove(item.id);
                        setArmed(null);
                        return;
                      }
                      setArmed(item.id);
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <form
            id="snippet-form"
            className="snippet-form"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <label className="field">
              <span className="field__label">{t('console.snippetName')}</span>
              <Input
                className="input"
                data-autofocus
                value={name}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field__label">{t('console.snippetBody')}</span>
              <Input.TextArea
                className="input snippet-form__body mono"
                value={body}
                rows={4}
                spellCheck={false}
                onChange={(event) => setBody(event.target.value)}
              />
            </label>
            {error ? (
              <p className="field__error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" onClick={onClose}>
            {t('common.close')}
          </Button>
          <Button type="submit" form="snippet-form" variant="primary" disabled={!name.trim() || !body.trim()}>
            {t('console.snippetSave')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}
