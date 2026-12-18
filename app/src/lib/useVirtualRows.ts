import { useCallback, useEffect, useRef, useState } from 'react';

export interface WindowInput {
  /** Index the first visible row would occupy if scrolled to the very top. */
  scrollTop: number;
  /** Height of the scroll viewport in pixels. */
  viewport: number;
  /** Total number of rows in the flattened list. */
  count: number;
  /** Fixed height of a single row, in pixels. */
  rowHeight: number;
  /** Extra rows rendered above/below the viewport to avoid blank flashes. */
  overscan: number;
}

export interface WindowRange {
  /** First rendered index (inclusive). */
  startIndex: number;
  /** Last rendered index (exclusive). */
  endIndex: number;
  /** Pixels of blank space above the rendered slice. */
  padTop: number;
  /** Pixels of blank space below the rendered slice. */
  padBottom: number;
}

function renderedRows(viewport: number, rowHeight: number, overscan: number): number {
  // A zero viewport (detached node / jsdom) still renders an overscan-sized
  // slice so the very first paint is never empty.
  return viewport > 0 ? Math.ceil(viewport / rowHeight) : overscan;
}

/**
 * Pure window math for a fixed-height row list. Kept free of React/DOM so it can
 * be unit-tested directly: given how far the viewport is scrolled and its size,
 * return the contiguous `[startIndex, endIndex)` slice to render plus the padding
 * that keeps the scrollbar thumb proportional to the full row count.
 */
export function computeWindow(input: WindowInput): WindowRange {
  const { scrollTop, viewport, count, rowHeight, overscan } = input;
  if (count <= 0 || rowHeight <= 0) {
    return { startIndex: 0, endIndex: 0, padTop: 0, padBottom: 0 };
  }
  const viewRows = renderedRows(viewport, rowHeight, overscan);
  const firstVisible = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const startIndex = Math.max(0, firstVisible - overscan);
  const endIndex = Math.min(count, firstVisible + viewRows + overscan);
  return {
    startIndex,
    endIndex,
    padTop: startIndex * rowHeight,
    padBottom: Math.max(0, (count - endIndex) * rowHeight),
  };
}

/**
 * The window of a list that stays pinned to its tail. It is derived from the
 * row count rather than from the scroll offset, so a reader who is following
 * the newest line renders that line in the same commit that appended it — no
 * frame of blank space between the scroll and the re-render.
 */
export function computeTailWindow(input: Omit<WindowInput, 'scrollTop'>): WindowRange {
  const { viewport, count, rowHeight, overscan } = input;
  if (count <= 0 || rowHeight <= 0) {
    return { startIndex: 0, endIndex: 0, padTop: 0, padBottom: 0 };
  }
  const viewRows = renderedRows(viewport, rowHeight, overscan);
  const startIndex = Math.max(0, count - viewRows - overscan);
  return { startIndex, endIndex: count, padTop: startIndex * rowHeight, padBottom: 0 };
}

export interface UseVirtualRows {
  /** Attach to the scrolling viewport element (must be `overflow: auto`). */
  scrollRef: (node: HTMLElement | null) => void;
  /** Current render window; feed it to the row slice + spacer padding. */
  window: WindowRange;
  /**
   * Re-tests the end right now, even at a height that already asked. A page can
   * land without changing the row count — the index behind the list grew, not
   * the window — and then neither a scroll nor a resize would ever ask again.
   */
  recheckEnd: () => void;
}

/** How close to the end (px) the viewport has to sit for the next page to start. */
const REACH_SLACK = 120;

/**
 * Lightweight row virtualization: keeps the rendered DOM bounded to the visible
 * slice regardless of how many rows the loaded keyspace contains. The scroll
 * element itself must use a fixed `rowHeight` per row and be the element that
 * scrolls (`overflow-y: auto`).
 */
export function useVirtualRows(opts: {
  count: number;
  rowHeight: number;
  overscan?: number;
  /** Keep the rendered slice on the tail instead of deriving it from scrollTop. */
  pinToEnd?: boolean;
  /**
   * Called when the viewport has reached the end of the rows loaded so far, so
   * a paged list can pull its next page without a control to press. Fired once
   * per loaded height: every page that lands changes the height anyway, and a
   * reader resting at the bottom of an exhausted list must not ask every frame.
   */
  onReachEnd?: () => void;
}): UseVirtualRows {
  const { count, rowHeight, pinToEnd = false } = opts;
  const overscan = opts.overscan ?? 10;
  const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
  const [metrics, setMetrics] = useState({ scrollTop: 0, viewport: 0 });
  const frame = useRef(0);
  const reach = useRef(opts.onReachEnd);
  reach.current = opts.onReachEnd;
  const reachedAt = useRef(-1);
  const measureNow = useRef<(() => void) | null>(null);

  const recheckEnd = useCallback(() => {
    reachedAt.current = -1;
    measureNow.current?.();
  }, []);

  // Callback ref: React calls it with the node on mount and null on unmount, so
  // we can subscribe to whichever element is currently attached.
  const scrollRef = useCallback((node: HTMLElement | null) => {
    setScrollEl(node);
  }, []);

  useEffect(() => {
    if (!scrollEl) {
      return;
    }
    const measure = () => {
      setMetrics({ scrollTop: scrollEl.scrollTop, viewport: scrollEl.clientHeight });
      const ask = reach.current;
      if (!ask) {
        return;
      }
      const height = scrollEl.scrollHeight;
      if (reachedAt.current === height) {
        return;
      }
      if (height - scrollEl.scrollTop - scrollEl.clientHeight > REACH_SLACK) {
        return;
      }
      reachedAt.current = height;
      ask();
    };
    const onScroll = () => {
      // Coalesce bursts of scroll events into one measurement per frame.
      if (frame.current) {
        return;
      }
      frame.current = requestAnimationFrame(() => {
        frame.current = 0;
        measure();
      });
    };
    // A new element starts empty: its height is not a page already asked for.
    reachedAt.current = -1;
    measureNow.current = measure;
    measure();
    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(scrollEl);
    return () => {
      measureNow.current = null;
      if (frame.current) {
        cancelAnimationFrame(frame.current);
        frame.current = 0;
      }
      scrollEl.removeEventListener('scroll', onScroll);
      observer.disconnect();
    };
  }, [scrollEl]);

  const view = pinToEnd
    ? computeTailWindow({ viewport: metrics.viewport, count, rowHeight, overscan })
    : computeWindow({ ...metrics, count, rowHeight, overscan });
  // Keep the window anchored when the list shrinks (a collapse) so we never read
  // a stale, now-out-of-range slice.
  if (view.endIndex > count) {
    view.endIndex = count;
    view.padBottom = 0;
  }
  return { scrollRef, window: view, recheckEnd };
}
