import { Input } from 'antd';
import { useEffect, useState } from 'react';

interface LimitFieldProps {
  /** What the figure counts, read beside the box. */
  label: string;
  /** The word after the number, e.g. rows. */
  unit: string;
  /** What the store holds now, which is what an abandoned entry falls back to. */
  limit: number;
  /** The most the store accepts; a larger entry settles on it. */
  max: number;
  onChange: (limit: number) => void;
}

/**
 * How many rows a live feed keeps, typed rather than picked from three sizes.
 *
 * No short list of figures can fit a server that outruns it, so the field takes
 * the reader's own number between one and `max`. What is typed stays text until
 * it is committed — a field that clamped on every keystroke would eat the `1`
 * of `100` — and the digits are filtered as they arrive, so the stored value
 * never sees a decimal point, a minus sign or a letter. An entry that is empty,
 * or past the bound, settles on the nearest figure the store accepts.
 *
 * The panel around it belongs to the page; the field is the same everywhere a
 * transcript has a size to decide.
 */
export function LimitField({ label, unit, limit, max, onChange }: LimitFieldProps) {
  const [draft, setDraft] = useState(String(limit));

  // The store is the truth: a limit trimmed from elsewhere lands in the field.
  useEffect(() => {
    setDraft(String(limit));
  }, [limit]);

  function commit() {
    if (!draft) {
      setDraft(String(limit));
      return;
    }
    const next = Math.min(max, Math.max(1, Number(draft)));
    onChange(next);
    setDraft(String(next));
  }

  return (
    <label className="ksn-set__field">
      <span className="ksn-set__field-label">{label}</span>
      <span className="ksn-set__field-box">
        <Input
          className="ksn-set__field-input"
          variant="borderless"
          inputMode="numeric"
          value={draft}
          aria-label={label}
          onChange={(event) => setDraft(event.target.value.replace(/\D/g, ''))}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            }
          }}
        />
        <span className="ksn-set__unit">{unit}</span>
      </span>
    </label>
  );
}