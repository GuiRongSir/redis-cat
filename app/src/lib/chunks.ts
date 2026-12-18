/**
 * How a bulk write divides a selection across IPC calls.
 *
 * The backend pipelines one call into a single Redis round trip, so a big run
 * spends its time in the number of calls, not in the number of keys. Two bounds
 * keep a call sane: the item cap holds a stop request to one slice's wait, and
 * the byte cap keeps a run of long key names from growing a payload without
 * limit.
 */
export interface ChunkLimits {
  /** Most items one call may carry. */
  items: number;
  /** Most name bytes one call may carry. */
  bytes: number;
}

/// Five thousand names, half a megabyte: a round trip worth making on a slow
/// link, small enough that a stop still lands promptly.
export const BATCH_LIMITS: ChunkLimits = { items: 5_000, bytes: 512 * 1024 };

/**
 * The same bounds stretched four times over, for a run the operator asked to
 * report only its result. Nothing on screen follows the slices, so a stop no
 * longer has to land in a slice's wait; the run pays a quarter of the round
 * trips instead. Same delete, fewer trips — not a faster delete.
 */
export const QUIET_LIMITS: ChunkLimits = { items: 20_000, bytes: 2 * 1024 * 1024 };

/**
 * Bytes one key name costs on the wire: its length plus the quotes and the
 * separator a serialized list puts around it. A name can be longer in UTF-8
 * than in code units, which is what the slack covers.
 */
export function nameBytes(key: string): number {
  return key.length + 3;
}

/**
 * Splits `items` into slices that respect both bounds. An item larger than the
 * whole byte budget still gets a slice of its own, so nothing is ever dropped.
 * Slices are produced lazily: a run stopped after two of them never builds the
 * rest.
 */
export function* chunkBySize<T>(
  items: readonly T[],
  sizeOf: (item: T) => number,
  limits: ChunkLimits = BATCH_LIMITS,
): Generator<T[], void, void> {
  let start = 0;
  while (start < items.length) {
    let end = start;
    let bytes = 0;
    while (end < items.length && end - start < limits.items) {
      const cost = sizeOf(items[end]);
      if (end > start && bytes + cost > limits.bytes) {
        break;
      }
      bytes += cost;
      end += 1;
    }
    yield items.slice(start, end);
    start = end;
  }
}
