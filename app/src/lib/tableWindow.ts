/**
 * Index arithmetic for a grid that models only the rows inside its scroll
 * window. Two kinds of position meet there: an absolute index, counted over the
 * caller's whole list, and a model index, counted over the handful of rows the
 * table was handed. They are the same number only while the window starts at
 * the top, so every conversion goes through here.
 */

/** Absolute index of the model row at `modelIndex`; a miss stays a miss. */
export function absoluteIndex(start: number, modelIndex: number): number {
  return modelIndex < 0 ? -1 : start + modelIndex;
}

/**
 * Absolute index one keyboard step away from `current`, or -1 when the step
 * leaves the list — before the first row, past the last one, or with no rows at
 * all. A grid with nothing selected arrives at the first row whichever way it
 * steps, and a step that goes nowhere leaves the selection where it was.
 */
export function stepRowIndex(current: number, delta: number, count: number): number {
  if (count <= 0) {
    return -1;
  }
  const next = current < 0 ? 0 : current + delta;
  return next >= 0 && next < count ? next : -1;
}

/**
 * The rows a grid paints, from the model it built and the window it measured.
 * Only a grid that holds every row while trimming the window itself (`trim`)
 * slices here: a windowed grid that sliced the caller's list before the table
 * saw it already holds the window, and a grid with no window at all draws what
 * it was handed. Trimming that last case by a window nothing ever subscribed to
 * leaves its page at the overscan size — a hundred rows became twenty, with no
 * scrollbar to say the rest were dropped.
 */
export function rowsToPaint<T>(
  model: T[],
  window: { startIndex: number; endIndex: number },
  trim: boolean,
): T[] {
  return trim ? model.slice(window.startIndex, window.endIndex) : model;
}
