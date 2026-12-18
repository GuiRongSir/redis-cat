import {
  type CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useUiStore } from '../store/ui';

/** How long the pointer rests on a tab before the card speaks. */
const OPEN_DELAY = 480;

/** How long the card waits after the pointer leaves before it goes. */
const CLOSE_DELAY = 220;

/** Air between the card and the window's edges. */
const PAD = 8;

/** Air between the card and the tab it hangs under. */
const GAP = 8;

/** How far the caret keeps from the card's corners, so it never cuts one. */
const CARET_INSET = 16;

/** Where the card sits, and where its caret meets the control it is about. */
interface HintPos {
  left: number;
  top: number;
  /** The caret's centre, measured from the card's left edge. */
  caret: number;
  /** The card sits over the control, so the caret turns over with it. */
  above: boolean;
}

/** What the pointer is resting on: the tab's box, and the name it carries. */
interface TabHintTarget {
  label: string;
  rect: DOMRect;
}

/** What a strip mounts to explain its tabs' carry, and how it drives it. */
export interface TabHintControl {
  target: TabHintTarget | null;
  /** The pointer has come to rest on a tab. */
  enter: (rect: DOMRect, label: string) => void;
  /** The pointer has left the tab. */
  leave: () => void;
  /** The pointer is on the card: keep it there. */
  hold: () => void;
  /** The pointer has left the card. */
  release: () => void;
  /** Put the card up now, without waiting for a resting pointer. */
  show: (rect: DOMRect, label: string) => void;
  /** Take the card away now: a carry began, or an answer was given. */
  close: () => void;
}

/**
 * The card a tab shows when the pointer rests on it: a carry reorders the
 * strip, and a tab let go outside it leaves for a window of its own. It is a
 * card rather than a bubble because it carries the reader's answer too — once
 * turned off it stays off, so someone who knows the gesture is not taught it
 * again. The two strips that carry tabs share this one lesson, and an editor's
 * compare button borrows the same card for a lesson of its own.
 */
export function useHint(off: boolean): TabHintControl {
  const [target, setTarget] = useState<TabHintTarget | null>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);

  const clearTimers = useCallback(() => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  // Turning the card off takes the one on screen with it.
  useEffect(() => {
    if (off) {
      clearTimers();
      setTarget(null);
    }
  }, [off, clearTimers]);

  const enter = useCallback(
    (rect: DOMRect, label: string) => {
      if (off) {
        return;
      }
      clearTimers();
      openTimer.current = window.setTimeout(() => {
        openTimer.current = null;
        setTarget({ label, rect });
      }, OPEN_DELAY);
    },
    [off, clearTimers],
  );

  /** Stop the clock that would open the card. */
  const cancelOpen = useCallback(() => {
    if (openTimer.current !== null) {
      window.clearTimeout(openTimer.current);
      openTimer.current = null;
    }
  }, []);

  const leave = useCallback(() => {
    cancelOpen();
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
    }
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setTarget(null);
    }, CLOSE_DELAY);
  }, [cancelOpen]);

  const hold = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const release = useCallback(() => {
    hold();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      setTarget(null);
    }, CLOSE_DELAY);
  }, [hold]);

  const close = useCallback(() => {
    clearTimers();
    setTarget(null);
  }, [clearTimers]);

  const show = useCallback(
    (rect: DOMRect, label: string) => {
      if (off) {
        return;
      }
      clearTimers();
      setTarget({ label, rect });
    },
    [off, clearTimers],
  );

  return useMemo(
    () => ({ target, enter, leave, hold, release, show, close }),
    [target, enter, leave, hold, release, show, close],
  );
}

/** The lesson the two tab strips share: one answer turns both off. */
export function useTabHint(): TabHintControl {
  const off = useUiStore((state) => state.tabHintOff);
  return useHint(off);
}

/** What the compare card adds to a plain hint: one unprompted appearance. */
export interface DiffHintControl extends TabHintControl {
  /** Speak up once, for the first draft this editor holds — a second draft in
   *  the same editor is expected, and a card for each would be noise. */
  once: (rect: DOMRect, label: string) => void;
  /** The pointer asked for the card by itself, so it need not speak up later. */
  consume: () => void;
}

/** The card beside an editor's compare button, with an answer of its own. */
export function useDiffHint(): DiffHintControl {
  const off = useUiStore((state) => state.diffHintOff);
  const control = useHint(off);
  const shown = useRef(false);
  const current = useRef(control.show);
  useEffect(() => {
    current.current = control.show;
  }, [control.show]);
  const once = useCallback(
    (rect: DOMRect, label: string) => {
      if (off || shown.current) {
        return;
      }
      shown.current = true;
      current.current(rect, label);
    },
    [off],
  );
  const consume = useCallback(() => {
    shown.current = true;
  }, []);
  return useMemo(() => ({ ...control, once, consume }), [control, once, consume]);
}

interface HintCardProps {
  control: TabHintControl;
  /** The heading above the text: what the card is about. */
  title: string;
  text: string;
  quietLabel: string;
  onQuiet: () => void;
  ackLabel: string;
  /** Wait for a click to answer it; time and pointer travel never close it. */
  sticky?: boolean;
}

/**
 * The card itself, drawn over the page at the control the pointer rests on. It
 * holds its own answer, so the surface below only has to say which control the
 * card is about.
 */
export function HintCard({
  control,
  title,
  text,
  quietLabel,
  onQuiet,
  ackLabel,
  sticky = false,
}: HintCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<HintPos>({
    left: -9999,
    top: -9999,
    caret: CARET_INSET,
    above: false,
  });
  const { target } = control;

  // Under the tab when the window has room, over it when it does not, and
  // always inside the window. Measured before paint, so the first frame is
  // already in place.
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || !target) {
      return;
    }
    const left = Math.min(
      Math.max(target.rect.left, PAD),
      Math.max(PAD, window.innerWidth - box.width - PAD),
    );
    // The caret keeps to the middle of the control the card speaks about, and
    // slides along the card's edge when the window has pushed the card off
    // that line: a row of icons beside a lesson needs the one it means marked.
    const caret = Math.min(
      Math.max(target.rect.left + target.rect.width / 2 - left, CARET_INSET),
      Math.max(CARET_INSET, box.width - CARET_INSET),
    );
    const under = target.rect.bottom + GAP;
    const above = under + box.height > window.innerHeight - PAD;
    const top = above ? Math.max(PAD, target.rect.top - box.height - GAP) : under;
    setPos({ left, top, caret, above });
  }, [target]);

  // A press anywhere else puts it away; the tab under the press still gets
  // that press. A sticky card waits for that press — time and pointer travel
  // are not an answer.
  useEffect(() => {
    if (!target) {
      return;
    }
    function handlePointerDown(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node)) {
        control.close();
      }
    }
    window.addEventListener('pointerdown', handlePointerDown, true);
    return () => window.removeEventListener('pointerdown', handlePointerDown, true);
  }, [target, control]);

  useEffect(() => {
    if (!target || sticky) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        control.close();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [target, control, sticky]);

  if (!target) {
    return null;
  }

  return createPortal(
    <div
      ref={ref}
      className={`tab-hint${pos.above ? ' tab-hint--above' : ''}`}
      role="note"
      style={
        { left: pos.left, top: pos.top, '--hint-caret': `${pos.caret}px` } as CSSProperties
      }
      onPointerEnter={control.hold}
      onPointerLeave={sticky ? undefined : control.release}
    >
      <p className="tab-hint__text">
        <span className="tab-hint__name">{title}</span>
        {text}
      </p>
      <div className="tab-hint__foot">
        <button
          type="button"
          className="tab-hint__quiet"
          onClick={() => {
            onQuiet();
            control.close();
          }}
        >
          {quietLabel}
        </button>
        <button type="button" className="tab-hint__action" onClick={control.close}>
          {ackLabel}
        </button>
      </div>
    </div>,
    document.body,
  );
}

interface TabHintProps {
  control: TabHintControl;
}

/** What the two tab strips teach: a carry reorders, a release outside opens. */
export function TabHint({ control }: TabHintProps) {
  const { t } = useTranslation();
  const dismiss = useUiStore((state) => state.dismissTabHint);
  return (
    <HintCard
      control={control}
      title={control.target?.label ?? ''}
      text={t('tabs.drag')}
      quietLabel={t('tabs.hintQuiet')}
      onQuiet={dismiss}
      ackLabel={t('tabs.hintAck')}
    />
  );
}

/** What an editor's compare button teaches: a draft can be read against the
 *  value it was taken from. */
export function DiffHint({ control }: TabHintProps) {
  const { t } = useTranslation();
  const dismiss = useUiStore((state) => state.dismissDiffHint);
  return (
    <HintCard
      control={control}
      title={control.target?.label ?? t('value.diff')}
      text={t('value.diffHint')}
      quietLabel={t('tabs.hintQuiet')}
      onQuiet={dismiss}
      ackLabel={t('tabs.hintAck')}
    />
  );
}

/** The same one-shot rhythm for the version icon, which only means something
 *  once an edit has made a draft worth keeping. */
export function useVersionHint(): DiffHintControl {
  const off = useUiStore((state) => state.versionHintOff);
  const control = useHint(off);
  const shown = useRef(false);
  const current = useRef(control.show);
  useEffect(() => {
    current.current = control.show;
  }, [control.show]);
  const once = useCallback(
    (rect: DOMRect, label: string) => {
      if (off || shown.current) {
        return;
      }
      shown.current = true;
      current.current(rect, label);
    },
    [off],
  );
  const consume = useCallback(() => {
    shown.current = true;
  }, []);
  return useMemo(() => ({ ...control, once, consume }), [control, once, consume]);
}

/** What the version icon teaches: a save can be kept as a version for later. */
export function VersionHint({ control }: TabHintProps) {
  const { t } = useTranslation();
  const dismiss = useUiStore((state) => state.dismissVersionHint);
  return (
    <HintCard
      control={control}
      title={control.target?.label ?? t('value.versionHistory')}
      text={t('value.versionHint')}
      quietLabel={t('tabs.hintQuiet')}
      onQuiet={dismiss}
      ackLabel={t('tabs.hintAck')}
      sticky
    />
  );
}
