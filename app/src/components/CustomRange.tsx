import { DatePicker } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { Check, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** A bound as the picker's own value; an unset one leaves the field empty. */
function picked(value: number | null): Dayjs | null {
  return value == null ? null : dayjs(value);
}

/**
 * Where the calendar is drawn: inside the host's own popup.
 *
 * Portalled to the body it would count as an outside click, and the menu or the
 * panel the filter lives in would disappear under it mid-pick.
 */
function popupHost(trigger: HTMLElement): HTMLElement {
  return trigger.closest('.ant-dropdown') ?? document.body;
}

interface BoundProps {
  label: string;
  value: Dayjs | null;
  onChange: (value: Dayjs | null) => void;
}

/** One bound: a calendar with its own hour, minute and second columns, not the
 *  platform's split date field — a webview draws that one without a time part
 *  anyone can reach. */
function Bound({ label, value, onChange }: BoundProps) {
  return (
    <label className="fmenu__field">
      <span>{label}</span>
      <DatePicker
        className="filter-input"
        size="small"
        showTime={{ format: 'HH:mm:ss' }}
        format="YYYY-MM-DD HH:mm:ss"
        allowClear
        value={value}
        aria-label={label}
        getPopupContainer={popupHost}
        onChange={onChange}
      />
    </label>
  );
}

interface CustomRangeProps {
  /** The bounds in force, already turned into stamps; null is an open end. */
  from: number | null;
  to: number | null;
  /** Whether the host closes on a pick: a dropdown menu does, a panel does not. */
  closeOnPick?: boolean;
  /** Room for the host's own divider when it lists this under its presets. */
  className?: string;
  onApply: (from: number | null, to: number | null) => void;
  /** Back to "any time", the preset both the history page and a panel start on. */
  onClear: () => void;
}

/**
 * The two typed bounds every time filter carries beside its presets.
 *
 * A preset answers most questions, but "the window I remember" has no preset,
 * so every surface offering time presets draws this under them rather than
 * leaving the custom window to one page. The fields are edited locally and only
 * leave the component when applied, so a half-typed range cannot narrow
 * anything on its way past; the clear step beside it restores "any time".
 */
export function CustomRange({
  from,
  to,
  closeOnPick = false,
  className = '',
  onApply,
  onClear,
}: CustomRangeProps) {
  const { t } = useTranslation();
  const [start, setStart] = useState<Dayjs | null>(() => picked(from));
  const [end, setEnd] = useState<Dayjs | null>(() => picked(to));
  const closes = closeOnPick ? { 'data-menu-close': '' } : {};

  // Following the applied bounds lets an external change — a reset, a preset —
  // clear the fields too, without fighting what is being picked right now.
  useEffect(() => {
    setStart(picked(from));
    setEnd(picked(to));
  }, [from, to]);

  return (
    <div className={`fmenu__custom ${className}`.trim()}>
      <span className="filter-menu__section">{t('history.customRange')}</span>
      <Bound label={t('history.rangeFrom')} value={start} onChange={setStart} />
      <Bound label={t('history.rangeTo')} value={end} onChange={setEnd} />
      <div className="fmenu__custom-actions">
        <button type="button" className="module__ghost" {...closes} onClick={onClear}>
          <RotateCcw size={11} aria-hidden="true" />
          {t('history.time.all')}
        </button>
        <button
          type="button"
          className="module__ghost"
          {...closes}
          onClick={() =>
            onApply(start === null ? null : start.valueOf(), end === null ? null : end.valueOf())
          }
        >
          <Check size={11} aria-hidden="true" />
          {t('history.applyRange')}
        </button>
      </div>
    </div>
  );
}
