import { Input } from 'antd';
import { Pencil } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { KeyType } from '../lib/types';
import { useInspectorStore } from '../store/inspector';
import { useKeyspaceStore } from '../store/keyspace';
import { useValueStore } from '../store/value';
import { Button, Field, Modal } from './ui';

interface KeyRenameDialogProps {
  open: boolean;
  connectionId: string;
  db: number;
  keyName: string;
  /** The key's type, shown beside its name; null until its value has arrived. */
  keyType?: KeyType | null;
  onClose: () => void;
}

/**
 * Renames one key through a dialog of its own: the row menu never turns the
 * batch checkboxes on, and no other key's name is touched. A tab already
 * inspecting this key is retargeted rather than reopened, so its drafts and
 * scroll position survive the new name.
 */
export function KeyRenameDialog({
  open,
  connectionId,
  db,
  keyName,
  keyType,
  onClose,
}: KeyRenameDialogProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(keyName);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(keyName);
      setBusy(false);
    }
  }, [open, keyName, db]);

  const next = draft.trim();
  const valid = next !== '' && next !== keyName;

  async function submit() {
    if (!valid || busy) {
      return;
    }
    setBusy(true);
    // A refusal (the name is taken, the server said no) is reported by the
    // store; the dialog stays open with the draft so it can be answered again.
    const ok = await useValueStore.getState().renameKey(connectionId, db, keyName, next);
    setBusy(false);
    if (!ok) {
      return;
    }
    // An open inspector follows the key instead of closing with the old name.
    const tab = useInspectorStore
      .getState()
      .byConn[connectionId]?.tabs.find((entry) => entry.db === db && entry.key === keyName);
    if (tab) {
      useInspectorStore.getState().retarget(connectionId, tab.id, db, next);
    }
    // The tree selection moves with it only when it pointed at this key: a
    // rename from the row menu never opens a key nobody was inspecting.
    const selected = useKeyspaceStore.getState().conns[connectionId]?.selectedKey;
    if (selected?.db === db && selected.key === keyName) {
      useKeyspaceStore.getState().selectKey(connectionId, db, next);
    }
    onClose();
  }

  return (
    <Modal
      open={open}
      onClose={busy ? () => {} : onClose}
      labelledBy="key-rename-title"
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
              <Pencil size={16} aria-hidden="true" />
            </span>
            <div className="insert-value__heading">
              <h2 className="modal__title" id="key-rename-title">
                {t('value.rename')}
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
          <Field label={t('value.newName')} htmlFor="key-rename-name" hint={t('value.renameNote')}>
            <Input
              id="key-rename-name"
              className="input mono"
              value={draft}
              disabled={busy}
              spellCheck={false}
              autoComplete="off"
              data-autofocus
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setDraft(event.target.value)}
            />
          </Field>
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!valid}>
            {t('value.rename')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
