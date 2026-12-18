import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { placeBubble } from '../lib/tooltip';

interface Tip {
  text: string;
  /** Optional heading for the larger, arrowed explanation bubble. */
  title: string;
  rect: DOMRect;
  /** Long content (a command line) that must wrap rather than clip. */
  wrap: boolean;
  /** Draw the little pointer that ties an explanation to its icon. */
  arrow: boolean;
  /** Set by placement; the pointer sits on the side facing the anchor. */
  below: boolean;
}

/**
 * A single, app-wide hover/focus tooltip. Any element carrying a `data-tooltip`
 * attribute gets a polished bubble rendered above it through a portal, so it is
 * never clipped by the scroll containers (sidebar, key tree, tables) it hovers.
 * One global listener set keeps the cost flat no matter how many icons exist.
 *
 * The bubble is sized by its own text budget rather than by the label, so a long
 * description wraps onto more lines instead of running off the window; see
 * `lib/tooltip` for where it is put once it has been measured.
 */
export function TooltipLayer() {
  const [tip, setTip] = useState<Tip | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active: Element | null = null;

    const hide = () => {
      if (active) {
        active = null;
        setTip(null);
      }
    };

    const show = (el: Element, text: string, wrap: boolean, arrow: boolean) => {
      active = el;
      setTip({
        text,
        title: el.getAttribute('data-tooltip-title') ?? '',
        rect: el.getBoundingClientRect(),
        wrap,
        arrow,
        below: false,
      });
    };

    const resolve = (node: EventTarget | null): Element | null =>
      node instanceof Element ? node.closest('[data-tooltip]') : null;

    /**
     * A clipped label carries no explicit text of its own: a table cell too
     * narrow for its column, or a name that gives way to the controls sharing its
     * row. When the box cannot show all of it, surface the full value so the
     * reader is never left guessing at a truncated command, key, path or
     * connection. Only the deepest clipped element is read, and only when the
     * box is not already labelled by an inner control.
     */
    const clipTip = (node: EventTarget | null): { cell: Element; text: string } | null => {
      if (!(node instanceof Element)) return null;
      const cell = node.closest('td, [data-tooltip-when-clipped]');
      if (!cell || cell.hasAttribute('data-tooltip')) return null;
      const nodes = [cell, ...Array.from(cell.querySelectorAll('*'))];
      let best: Element | null = null;
      for (const el of nodes) {
        if (el.scrollWidth > el.clientWidth + 1) {
          best = el; // document order: the last (deepest) clipped element wins
        }
      }
      if (!best) return null;
      const text = (best.textContent ?? '').trim();
      return text ? { cell, text } : null;
    };

    const onMouseOver = (event: MouseEvent) => {
      const labelled = resolve(event.target);
      if (labelled) {
        if (labelled !== active) {
          show(
            labelled,
            labelled.getAttribute('data-tooltip') ?? '',
            labelled.hasAttribute('data-tooltip-wrap'),
            labelled.hasAttribute('data-tooltip-arrow'),
          );
        }
        return;
      }
      const tip = clipTip(event.target);
      if (tip) {
        if (tip.cell !== active) {
          show(tip.cell, tip.text, true, false);
        }
        return;
      }
      hide();
    };

    const onMouseOut = (event: MouseEvent) => {
      const next = event.relatedTarget;
      if (active && !(next instanceof Element && active.contains(next))) {
        hide();
      }
    };

    const onFocusIn = (event: FocusEvent) => {
      const el = resolve(event.target);
      if (el) {
        show(
          el,
          el.getAttribute('data-tooltip') ?? '',
          el.hasAttribute('data-tooltip-wrap'),
          el.hasAttribute('data-tooltip-arrow'),
        );
      }
    };

    /**
     * A scroll only makes the bubble wrong when it carries the anchor with it.
     * A transcript scrolling beside a fixed rail leaves its buttons exactly
     * where they were, and a live feed scrolls on every frame — hiding on that
     * made the label blink off and back under a pointer that never moved.
     */
    const onScroll = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node) || target.contains(active)) {
        hide();
      }
    };

    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', hide);
    document.addEventListener('mouseover', onMouseOver);
    document.addEventListener('mouseout', onMouseOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', hide);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', hide);
      document.removeEventListener('mouseover', onMouseOver);
      document.removeEventListener('mouseout', onMouseOut);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', hide);
    };
  }, []);

  // Place above the anchor, clamped to the viewport, flipping below when the
  // top edge is too close. Runs before paint so the bubble never jumps. The
  // measurement is taken after the bubble has wrapped to its own line budget, so
  // a long label is paid for in height and the placement is computed on that size.
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble || !tip) {
      return;
    }
    const { left, top, below } = placeBubble(
      tip.rect,
      { width: bubble.offsetWidth, height: bubble.offsetHeight },
      { width: window.innerWidth, height: window.innerHeight },
    );
    bubble.style.left = `${left}px`;
    bubble.style.top = `${top}px`;
    if (tip.arrow) {
      // The bubble is clamped to the viewport, so its centre is not necessarily
      // the anchor's centre. Point at the anchor instead of the box.
      const anchorCentre = tip.rect.left + tip.rect.width / 2 - left;
      const pointerX = Math.round(
        Math.max(14, Math.min(bubble.offsetWidth - 14, anchorCentre)),
      );
      bubble.style.setProperty('--app-tooltip-arrow-x', `${pointerX}px`);
    }
    if (tip.below !== below) {
      setTip((current) => (current ? { ...current, below } : current));
    }
  }, [tip]);

  if (!tip) {
    return null;
  }

  return createPortal(
    <div
      ref={bubbleRef}
      className={`app-tooltip${tip.wrap ? ' app-tooltip--wrap' : ''}${tip.arrow ? ' app-tooltip--arrow' : ''}${tip.below ? ' app-tooltip--below' : ''}`}
      role="tooltip"
    >
      {tip.title ? <div className="app-tooltip__title">{tip.title}</div> : null}
      {tip.text}
      {tip.arrow ? <span className="app-tooltip__arrow" aria-hidden="true" /> : null}
    </div>,
    document.body,
  );
}
