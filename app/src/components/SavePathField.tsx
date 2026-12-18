import { Input } from 'antd';
import { FolderOpen } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { baseName, joinFolder } from '../lib/export';
import { api, toIpcError } from '../lib/ipc';
import { useToastStore } from '../store/toast';
import { IconButton } from './ui';

interface SavePathFieldProps {
  /** The full path an export will be written to, as the reader sees it. */
  value: string;
  /** Name offered when the field is empty and a folder is picked. */
  fileName: string;
  onChange: (next: string) => void;
  disabled?: boolean;
}

/** The destination, settled before the export starts: the whole path stays
 *  editable, and the folder panel is there for the part that usually changes. */
export function SavePathField({
  value,
  fileName,
  onChange,
  disabled = false,
}: SavePathFieldProps) {
  const { t } = useTranslation();
  const [picking, setPicking] = useState(false);

  async function pickFolder() {
    if (picking) {
      return;
    }
    setPicking(true);
    try {
      const folder = await api.pickExportFolder(t('archive.pickFolder'));
      if (!folder) {
        return;
      }
      onChange(joinFolder(folder, baseName(value) || fileName));
    } catch (error) {
      useToastStore.getState().push('error', toIpcError(error).message);
    } finally {
      setPicking(false);
    }
  }

  return (
    <div className="save-path">
      <span className="save-path__label">{t('archive.savePath')}</span>
      <div className="save-path__row">
        <Input
          className="input save-path__input mono"
          value={value}
          disabled={disabled}
          spellCheck={false}
          autoComplete="off"
          aria-label={t('archive.savePath')}
          onChange={(event) => onChange(event.target.value)}
        />
        <IconButton
          label={t('archive.pickFolder')}
          disabled={disabled || picking}
          onClick={() => void pickFolder()}
        >
          <FolderOpen size={13} />
        </IconButton>
      </div>
    </div>
  );
}
