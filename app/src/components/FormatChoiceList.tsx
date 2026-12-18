import { Checkbox } from 'antd';
import { GripVertical } from 'lucide-react';
import { useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

import {
  moveEntry,
  normalizeDecoderOrder,
  normalizeViewerOrder,
  REQUIRED_DECODER,
  REQUIRED_VIEWER,
} from '../lib/formatChoices';
import type { ViewerFormat } from '../lib/viewer';
import { useFormatChoiceStore } from '../store/formatChoices';

/**
 * The decoders and viewers this build ships, one row each under one heading:
 * a grip that drags the row into a new place, a tick saying whether the value
 * panel offers it, and a second tick saying whether a payload announcing it
 * is read that way without the reader picking it. The first of either list —
 * `none` and `raw`, the ways of not touching the payload — cannot be turned
 * off, since a key must always have a way to be read as it is stored.
 *
 * A switched-off entry disappears from the value panel's menus and is not
 * applied to a key that remembered it; the key falls back to the locked entry
 * until the tick comes back. An entry left on but no longer automatic is still
 * offered and still applies when picked — only the guess skips it.
 *
 * The order is the menu's order too, switched-off entries included: a decoder
 * put first stays first whether or not it is currently offered.
 */

interface Drag<T extends string> {
  id: T;
  pointerId: number;
  x: number;
  y: number;
  moved: boolean;
}

/**
 * Rows reorder under the pointer, the dragged row taking the place it is over.
 * Tauri's web view drops HTML5 drag events too often to build this on them, so
 * the grip captures the pointer and finds the row beneath it directly.
 */
function useRowDrag<T extends string>(
  order: readonly T[],
  move: (id: T, before: T | null) => void,
) {
  const [dragging, setDragging] = useState<T | null>(null);
  const dragRef = useRef<Drag<T> | null>(null);
  // The order as last written to the store, so a second nudge in the same
  // gesture measures against the list the reader is actually looking at.
  const orderRef = useRef(order);
  orderRef.current = order;

  function onPointerDown(event: ReactPointerEvent<HTMLButtonElement>, id: T) {
    if (event.button !== 0) {
      return;
    }
    dragRef.current = {
      id,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    if (!drag.moved) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) {
        return;
      }
      drag.moved = true;
      setDragging(drag.id);
    }
    const under = document
      .elementFromPoint(event.clientX, event.clientY)
      ?.closest<HTMLElement>('[data-choice-row]');
    const targetId = under?.dataset.choiceRow as T | undefined;
    if (!under || !targetId || targetId === drag.id) {
      return;
    }
    const list = orderRef.current;
    if (!list.includes(targetId)) {
      return;
    }
    const rect = under.getBoundingClientRect();
    const after = event.clientY > rect.top + rect.height / 2;
    const at = list.indexOf(targetId);
    const before = after ? (list[at + 1] ?? null) : targetId;
    if (before === drag.id) {
      return;
    }
    orderRef.current = moveEntry(list, drag.id, before);
    move(drag.id, before);
  }

  function onPointerUp(event: ReactPointerEvent<HTMLButtonElement>) {
    const drag = dragRef.current;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (drag?.moved) {
      setDragging(null);
    }
  }

  return { dragging, onPointerDown, onPointerMove, onPointerUp };
}

/** The one heading: the tick columns are named here rather than on every row,
 *  so the rows carry nothing but the choices themselves. */
function ChoiceHead({
  nameLabel,
  enabledLabel,
  autoLabel,
}: {
  nameLabel: string;
  enabledLabel: string;
  autoLabel: string;
}) {
  return (
    <div className="format-choice-head">
      <span className="format-choice-head__name">{nameLabel}</span>
      <span className="format-choice-head__col">{enabledLabel}</span>
      <span className="format-choice-head__col">{autoLabel}</span>
    </div>
  );
}

interface ChoiceRowProps {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  auto: boolean;
  /** The locked entry: neither tick moves. */
  locked: boolean;
  dragging: boolean;
  gripLabel: string;
  autoLabel: string;
  onChecked: (checked: boolean) => void;
  onAuto: (auto: boolean) => void;
  onGripDown: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onGripMove: (event: ReactPointerEvent<HTMLButtonElement>) => void;
  onGripUp: (event: ReactPointerEvent<HTMLButtonElement>) => void;
}

function ChoiceRow({
  id,
  label,
  hint,
  checked,
  auto,
  locked,
  dragging,
  gripLabel,
  autoLabel,
  onChecked,
  onAuto,
  onGripDown,
  onGripMove,
  onGripUp,
}: ChoiceRowProps) {
  return (
    <div
      className={`format-choice-row${dragging ? ' format-choice-row--dragging' : ''}`}
      data-choice-row={id}
    >
      <button
        type="button"
        className="format-choice-row__grip"
        aria-label={gripLabel}
        onPointerDown={onGripDown}
        onPointerMove={onGripMove}
        onPointerUp={onGripUp}
        onPointerCancel={onGripUp}
      >
        <GripVertical size={12} aria-hidden="true" />
      </button>
      <span className="format-choice-row__text">
        <span className="toggle-row__label">{label}</span>
        {hint ? <span className="toggle-row__hint">{hint}</span> : null}
      </span>
      <Checkbox
        checked={checked}
        disabled={locked}
        aria-label={label}
        onChange={(event) => onChecked(event.target.checked)}
      />
      <Checkbox
        checked={auto}
        disabled={locked || !checked}
        aria-label={`${label} · ${autoLabel}`}
        onChange={(event) => onAuto(event.target.checked)}
      />
    </div>
  );
}

export function BuiltinDecoderChoices() {
  const { t } = useTranslation();
  const decoders = useFormatChoiceStore((state) => state.decoders);
  const auto = useFormatChoiceStore((state) => state.autoDecoders);
  const order = useFormatChoiceStore((state) => state.decoderOrder);
  const setDecoder = useFormatChoiceStore((state) => state.setDecoder);
  const setDecoderAuto = useFormatChoiceStore((state) => state.setDecoderAuto);
  const moveDecoder = useFormatChoiceStore((state) => state.moveDecoder);
  const ordered = normalizeDecoderOrder(order);
  const drag = useRowDrag(ordered, moveDecoder);

  return (
    <div className="format-choices__rows">
      <ChoiceHead
        nameLabel={t('settings.decoder.name')}
        enabledLabel={t('settings.decoder.enabled')}
        autoLabel={t('settings.decoder.auto')}
      />
      {ordered.map((id) => (
        <ChoiceRow
          key={id}
          id={id}
          label={t(`decoders.${id}`)}
          hint={id === REQUIRED_DECODER ? t('settings.decoder.alwaysOn') : undefined}
          checked={decoders.includes(id)}
          auto={auto.includes(id)}
          locked={id === REQUIRED_DECODER}
          dragging={drag.dragging === id}
          gripLabel={t('settings.decoder.reorder')}
          autoLabel={t('settings.decoder.auto')}
          onChecked={(next) => setDecoder(id, next)}
          onAuto={(next) => setDecoderAuto(id, next)}
          onGripDown={(event) => drag.onPointerDown(event, id)}
          onGripMove={drag.onPointerMove}
          onGripUp={drag.onPointerUp}
        />
      ))}
    </div>
  );
}

export function ViewerChoices() {
  const { t } = useTranslation();
  const viewers = useFormatChoiceStore((state) => state.viewers);
  const auto = useFormatChoiceStore((state) => state.autoViewers);
  const order = useFormatChoiceStore((state) => state.viewerOrder);
  const setViewer = useFormatChoiceStore((state) => state.setViewer);
  const setViewerAuto = useFormatChoiceStore((state) => state.setViewerAuto);
  const moveViewer = useFormatChoiceStore((state) => state.moveViewer);
  const ordered = normalizeViewerOrder(order);
  const drag = useRowDrag<ViewerFormat>(ordered, moveViewer);

  return (
    <div className="format-choices__rows">
      <ChoiceHead
        nameLabel={t('settings.decoder.name')}
        enabledLabel={t('settings.decoder.enabled')}
        autoLabel={t('settings.decoder.auto')}
      />
      {ordered.map((format) => (
        <ChoiceRow
          key={format}
          id={format}
          label={t(`viewers.${format}`)}
          hint={format === REQUIRED_VIEWER ? t('settings.decoder.alwaysOn') : undefined}
          checked={viewers.includes(format)}
          auto={auto.includes(format)}
          locked={format === REQUIRED_VIEWER}
          dragging={drag.dragging === format}
          gripLabel={t('settings.decoder.reorder')}
          autoLabel={t('settings.decoder.auto')}
          onChecked={(next) => setViewer(format, next)}
          onAuto={(next) => setViewerAuto(format, next)}
          onGripDown={(event) => drag.onPointerDown(event, format)}
          onGripMove={drag.onPointerMove}
          onGripUp={drag.onPointerUp}
        />
      ))}
    </div>
  );
}
