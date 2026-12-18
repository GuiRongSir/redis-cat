import { ChevronDown, Play } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

/** Ring and glyph share one box; the arc is drawn on the box's inner circle. */
const SIZE = 20;
const STROKE = 2;
const RADIUS = (SIZE - STROKE) / 2;
const LENGTH = 2 * Math.PI * RADIUS;
/** Room between the ring and its notice, and between that and the window. */
const GAP = 6;
const PAD = 8;

/** Which face the notice is showing: the reason, its settings, or the cost. */
type Step = 'ask' | 'menu' | 'risk';

interface ScanToggleProps {
  /** Share of the scan already read, or null while its size is still unknown. */
  percent: number | null;
  /** Whether the next press carries the scan on rather than stopping it. */
  paused: boolean;
  /** Keys indexed when the guard stopped the scan; null while it is not asking. */
  guard: number | null;
  onPause: () => void;
  onResume: () => void;
  /** Carries on with the guard turned off — for this run, or for good. */
  onQuiet: (forever: boolean) => void;
}

/**
 * The scan's hold, sitting at the end of the bar it belongs to: a ring that
 * fills with the share the bar shows, and a glyph naming what a press does —
 * pausing while batches are being pulled, playing while the scan is stopped,
 * whether the reader stopped it or the guard did.
 *
 * When the guard stops the scan it explains itself beside this ring, out of the
 * way of the keys it just read, and lets the reader say whether it may keep
 * stopping there in future.
 */
export function ScanToggle({
  percent,
  paused,
  guard,
  onPause,
  onResume,
  onQuiet,
}: ScanToggleProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [step, setStep] = useState<Step>('ask');
  const open = anchor !== null && guard !== null;

  const measure = useCallback(() => {
    const button = ref.current;
    if (!button) {
      return;
    }
    const box = button.getBoundingClientRect();
    // Scrolls that leave the ring where it is keep the same rect, so nothing is
    // repainted for them.
    setAnchor((prev) =>
      prev &&
      prev.left === box.left &&
      prev.top === box.top &&
      prev.width === box.width &&
      prev.height === box.height
        ? prev
        : box,
    );
  }, []);

  // The notice appears the moment the guard stops the scan, and goes with it
  // once it is answered — continuing, stopping, or turning it off.
  useEffect(() => {
    if (guard === null) {
      setAnchor(null);
      return;
    }
    measure();
    setStep('ask');
  }, [guard, measure]);

  // It stays beside its ring while anything scrolls under it: only the reader
  // closes it, never a stray wheel or a window resize.
  useEffect(() => {
    if (!open) {
      return;
    }
    const follow = () => measure();
    window.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    return () => {
      window.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
    };
  }, [open, measure]);

  const label = paused ? t('keyspace.scanResume') : t('keyspace.scanPause');
  // A scan still measuring its keyspace keeps a short arc: the ring reads as
  // working without claiming a share it does not know yet.
  const share = percent === null ? 0.25 : Math.min(1, Math.max(0.02, percent / 100));

  return (
    <>
      <button
        ref={ref}
        type="button"
        className="scan-toggle"
        aria-label={label}
        aria-expanded={open}
        // The notice says more than a label would; a bubble over a bubble is
        // only noise.
        data-tooltip={open ? undefined : label}
        onClick={() => {
          // A press on the ring is always the same gesture, whatever the notice
          // is showing: stop the scan, or carry it on. Answering the notice and
          // pressing the ring are one action, so it closes here too.
          setAnchor(null);
          if (paused) {
            onResume();
          } else {
            onPause();
          }
        }}
      >
        <svg className="scan-toggle__ring" viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
          <circle className="scan-toggle__track" cx={SIZE / 2} cy={SIZE / 2} r={RADIUS} />
          <circle
            className="scan-toggle__arc"
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            strokeDasharray={`${LENGTH * share} ${LENGTH}`}
          />
        </svg>
        {paused ? (
          <Play
            className="scan-toggle__glyph"
            size={12}
            strokeWidth={2.5}
            fill="currentColor"
            aria-hidden="true"
          />
        ) : (
          <PauseGlyph />
        )}
      </button>
      {open ? (
        <GuardNotice
          anchor={anchor}
          guard={guard}
          step={step}
          onStep={setStep}
          onClose={() => setAnchor(null)}
          onQuiet={(forever) => {
            setAnchor(null);
            onQuiet(forever);
          }}
        />
      ) : null}
    </>
  );
}

/**
 * Two solid bars. Lucide's pause is drawn as outlined rectangles, which at this
 * size reads as a dashed box rather than a pause mark.
 */
function PauseGlyph() {
  return (
    <svg
      className="scan-toggle__glyph"
      width={8}
      height={11}
      viewBox="0 0 8 11"
      aria-hidden="true"
    >
      <rect x="0.4" y="0.4" width="2.6" height="10.2" rx="1.3" fill="currentColor" />
      <rect x="5" y="0.4" width="2.6" height="10.2" rx="1.3" fill="currentColor" />
    </svg>
  );
}

interface GuardNoticeProps {
  anchor: DOMRect;
  guard: number;
  step: Step;
  onStep: (step: Step) => void;
  onClose: () => void;
  onQuiet: (forever: boolean) => void;
}

/**
 * The guard's notice. It hangs off the ring that stopped the scan and opens
 * into the value pane, so the keys just read stay readable behind it — which is
 * the whole reason for stopping at this count rather than later. It carries no
 * continue or stop answer of its own: the ring beneath it is that answer, and
 * all this has to collect is whether the notice should come back.
 */
function GuardNotice({ anchor, guard, step, onStep, onClose, onQuiet }: GuardNoticeProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: -9999, top: -9999 });

  // Measured after paint: out beside the ring when the window has room, under
  // it when it does not, and always inside the window. The menu and the cost
  // change the height, so both are measured again.
  useLayoutEffect(() => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) {
      return;
    }
    const beside = anchor.right + GAP;
    if (beside + box.width <= window.innerWidth - PAD) {
      setPos({
        left: beside,
        top: Math.min(
          Math.max(anchor.top + anchor.height / 2 - box.height / 2, PAD),
          Math.max(PAD, window.innerHeight - box.height - PAD),
        ),
      });
      return;
    }
    const under = anchor.bottom + GAP;
    setPos({
      left: Math.min(
        Math.max(anchor.left + anchor.width / 2 - box.width / 2, PAD),
        Math.max(PAD, window.innerWidth - box.width - PAD),
      ),
      top:
        under + box.height > window.innerHeight - PAD
          ? Math.max(PAD, anchor.top - box.height - GAP)
          : under,
    });
  }, [anchor, step]);

  useEffect(() => {
    function handlePointerDown(event: PointerEvent) {
      if (!ref.current?.contains(event.target as Node)) {
        onClose();
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        onClose();
      }
    }
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={ref}
      className={`scan-guard${step === 'risk' ? ' scan-guard--risk' : ''}`}
      role="dialog"
      aria-label={t('keyspace.scanGuardTitle')}
      style={{ left: pos.left, top: pos.top }}
    >
      <p className="scan-guard__text">
        {step === 'risk'
          ? t('keyspace.scanGuardRisk')
          : t('keyspace.scanGuard', { num: guard.toLocaleString() })}
      </p>
      {step === 'risk' ? null : (
        <p className="scan-guard__hint">{t('keyspace.scanGuardHint')}</p>
      )}
      <div className="scan-guard__foot">
        {step === 'risk' ? (
          <>
            <button type="button" className="scan-guard__action" onClick={() => onStep('ask')}>
              {t('keyspace.scanGuardCancel')}
            </button>
            <button
              type="button"
              className="scan-guard__action scan-guard__action--danger"
              onClick={() => onQuiet(true)}
            >
              {t('keyspace.scanGuardMuteConfirm')}
            </button>
          </>
        ) : (
          <div className="scan-guard__ack">
            <button type="button" className="scan-guard__ack-word" onClick={onClose}>
              {t('keyspace.scanGuardAck')}
            </button>
            <button
              type="button"
              className="scan-guard__ack-more"
              aria-label={t('keyspace.scanGuardSettings')}
              aria-expanded={step === 'menu'}
              onClick={() => onStep(step === 'menu' ? 'ask' : 'menu')}
            >
              <ChevronDown size={13} strokeWidth={2.2} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      {step === 'menu' ? (
        <div className="scan-guard__menu" role="menu">
          <button
            type="button"
            role="menuitem"
            className="scan-guard__menu-item"
            onClick={() => onQuiet(false)}
          >
            {t('keyspace.scanGuardQuietSession')}
          </button>
          <button
            type="button"
            role="menuitem"
            className="scan-guard__menu-item"
            onClick={() => onStep('risk')}
          >
            {t('keyspace.scanGuardQuietAlways')}
          </button>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}