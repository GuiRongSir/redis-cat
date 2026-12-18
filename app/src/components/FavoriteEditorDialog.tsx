import { Input, Modal } from 'antd';
import { Loader2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { FavoriteCommand } from '../lib/types';

// Monaco is heavy; fetch it only when the add/edit dialog is actually opened.
const ValueCodeEditor = lazy(() =>
  import('./ValueCodeEditor').then((module) => ({ default: module.ValueCodeEditor })),
);

interface FavoriteEditorDialogProps {
  open: boolean;
  /** Null means a new bookmark; otherwise the one being edited. */
  initial: FavoriteCommand | null;
  onCancel: () => void;
  onSave: (title: string, command: string) => void;
}

/**
 * Commands are text, often long enough to wrap several times, so they are
 * written in the same Monaco surface the value viewer uses rather than a form
 * field. Both the title and the command are required before saving.
 */
export function FavoriteEditorDialog({
  open,
  initial,
  onCancel,
  onSave,
}: FavoriteEditorDialogProps) {
  const { t } = useTranslation();
  const [title, setTitle] = useState('');
  const [command, setCommand] = useState('');

  useEffect(() => {
    if (open) {
      setTitle(initial?.title ?? '');
      setCommand(initial?.command ?? '');
    }
  }, [open, initial]);

  return (
    <Modal
      open={open}
      onCancel={onCancel}
      onOk={() => onSave(title, command)}
      okText={t('console.favoriteSave')}
      cancelText={t('common.cancel')}
      okButtonProps={{ disabled: !title.trim() || !command.trim() }}
      title={initial ? t('console.favoriteEditTitle') : t('console.favoriteAddTitle')}
      width={720}
      destroyOnClose
    >
      <div className="favorite-editor">
        <div className="favorite-editor__label">{t('console.favoriteTitleLabel')}</div>
        <Input
          value={title}
          placeholder={t('console.favoriteTitlePlaceholder')}
          onChange={(event) => setTitle(event.target.value)}
        />
        <div className="favorite-editor__label">{t('console.favoriteCommandLabel')}</div>
        <div className="favorite-editor__code">
          <Suspense
            fallback={<Loader2 size={15} className="spin" aria-hidden="true" />}
          >
            <ValueCodeEditor
              value={command}
              onChange={setCommand}
              readOnly={false}
              language="plaintext"
              ariaLabel={t('console.favoriteCommandLabel')}
            />
          </Suspense>
        </div>
      </div>
    </Modal>
  );
}
