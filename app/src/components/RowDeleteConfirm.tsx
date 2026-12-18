import { AlertTriangle, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { Button, IconButton } from './ui';

// The translation holds one sentence; this stands in for the row's content so
// the sentence can be taken apart again on both sides of it.
export const SUBJECT_SLOT = '__subject__';

interface RowConfirmProps {
  /** The button the question was asked from. */
  anchor: DOMRect;
  /** Says which row the question is about, as the accessibility name. */
  label: string;
  /** What the row holds, quoted into the question. */
  subject: string;
  /** The question itself, with `SUBJECT_SLOT` marking where `subject` sits. */
  question?: string;
  /** The confirming button's word; `ok` is a bare agreement, not what goes. */
  confirmLabel?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * The question a row's one-click action asks before it fires: a killed client or
 * a deleted row cannot be taken back by reloading the page. It hangs off the
 * button it came from instead of dimming the window, so the row in question
 * stays visible behind it — the point of the pause is to check you have the
 * right row.
 */
export function RowConfirm({
  anchor,
  label,
  subject,
  question,
  confirmLabel,
  onCancel,
  onConfirm,
}: RowConfirmProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  // Offsets from the right edge, because the actions column is the table's last
  // one and the card has to grow leftwards to stay on screen.
  const [pos, setPos] = useState({ right: window.innerWidth - anchor.right, top: anchor.bottom + 6 });

  // Only the value may be cut short. Held in one flat string, a long row would
  // swallow the question itself and the card would read as a value preview, so
  // the sentence is split at the slot and the value is the one part that shrinks.
  const asked = question ?? t('value.rowDeleteConfirm', { subject: SUBJECT_SLOT });
  const slot = asked.indexOf(SUBJECT_SLOT);
  const quoted = slot >= 0;
  const lead = quoted ? asked.slice(0, slot) : '';
  const tail = quoted ? asked.slice(slot + SUBJECT_SLOT.length) : asked;

  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) {
      return;
    }
    const pad = 8;
    const below = anchor.bottom + 6;
    setPos({
      right: Math.min(window.innerWidth - anchor.right, window.innerWidth - box.width - pad),
      top:
        below + box.height > window.innerHeight - pad
          ? Math.max(pad, anchor.top - box.height - 6)
          : below,
    });
  }, [anchor]);

  useEffect(() => {
    function handlePointerDown(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node)) {
        onCancel();
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        onCancel();
      }
    }
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', onCancel);
    // The anchor is a viewport point; once the grid scrolls it is stale.
    window.addEventListener('scroll', onCancel, true);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', onCancel);
      window.removeEventListener('scroll', onCancel, true);
    };
  }, [onCancel]);

  return createPortal(
    <div
      ref={ref}
      className="row-confirm"
      role="alertdialog"
      aria-label={label}
      style={{ right: pos.right, top: pos.top }}
    >
      <AlertTriangle size={14} className="row-confirm__icon" aria-hidden="true" />
      <p className="row-confirm__text mono">
        <span>{lead}</span>
        {quoted ? (
          <span className="row-confirm__subject" title={subject}>
            {subject}
          </span>
        ) : null}
        <span>{tail}</span>
      </p>
      <div className="row-confirm__foot">
        <Button variant="ghost" small onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button variant="danger" small onClick={onConfirm}>
          {confirmLabel ?? t('common.ok')}
        </Button>
      </div>
    </div>,
    document.body,
  );
}

interface RowDeleteActionProps {
  /** Shown in the question and in the toast once the row is gone. */
  subject: string;
  label: string;
  onConfirm: () => void;
}

/**
 * A row's trash button, which asks before it deletes: a dropped element cannot
 * be recovered by reloading the page the way a bad edit can. Used by every grid
 * that carries a delete, the value tables and the settings sections alike.
 */
export function RowDeleteAction({ subject, label, onConfirm }: RowDeleteActionProps) {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);

  return (
    <>
      <IconButton
        className="ct__act ct__act--danger"
        label={label}
        onClick={(event) => setAnchor(event.currentTarget.getBoundingClientRect())}
      >
        <Trash2 size={12} aria-hidden="true" />
      </IconButton>
      {anchor ? (
        <RowConfirm
          anchor={anchor}
          label={label}
          subject={subject}
          onCancel={() => setAnchor(null)}
          onConfirm={() => {
            setAnchor(null);
            onConfirm();
          }}
        />
      ) : null}
    </>
  );
}
