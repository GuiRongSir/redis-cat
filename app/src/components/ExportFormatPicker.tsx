import { useTranslation } from 'react-i18next';

import { ARCHIVE_FORMATS } from '../lib/archive';
import type { ArchiveFormat } from '../lib/types';

interface ExportFormatPickerProps {
  value: ArchiveFormat;
  onChange: (format: ArchiveFormat) => void;
}

/** The format choice shared by single-key and batch export. */
export function ExportFormatPicker({ value, onChange }: ExportFormatPickerProps) {
  const { t } = useTranslation();

  return (
    <div className="export-format">
      <span className="export-format__label">{t('archive.format')}</span>
      <div
        className="batch-segment export-format__options"
        role="group"
        aria-label={t('archive.format')}
      >
        {ARCHIVE_FORMATS.map((format) => (
          <button
            key={format}
            type="button"
            className={`batch-segment__opt${
              format === value ? ' batch-segment__opt--on' : ''
            }`}
            aria-pressed={format === value}
            onClick={() => onChange(format)}
          >
            {t(`archive.formatName.${format}`)}
          </button>
        ))}
      </div>
      <p className="export-format__hint">{t(`archive.formatHint.${value}`)}</p>
    </div>
  );
}
