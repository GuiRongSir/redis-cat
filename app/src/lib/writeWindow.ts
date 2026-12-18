/**
 * Folding a write into the window the reader is looking at.
 *
 * `value_write` answers with a whole fresh read from offset 0. Taking that
 * reply after a row edit rebuilds the grid and re-sorts it — a sorted set whose
 * members share one score orders itself by member text, so changing one row's
 * content moves that row somewhere else on screen. The person who edited a row
 * asked for that row to change, not for the list to be rearranged under them.
 *
 * So the window keeps its own order and only the entry that was written is
 * replaced. Where the reply carries that entry the server's copy is preferred,
 * which is what keeps a computed score (GEOADD) or a packed member's bytes
 * exact. Anything this cannot express — a type that changed mid-flight, a write
 * outside the window, a stream — falls back to the reply, i.e. to the old
 * behaviour of taking the fresh read whole.
 */

import type { ValuePage, ValueWriteOp } from './types';
import { payloadKey, writtenPayloadKey } from './rowDraft';

type HashWindow = Extract<ValuePage, { kind: 'hash' }>;
type ListWindow = Extract<ValuePage, { kind: 'list' }>;
type SetWindow = Extract<ValuePage, { kind: 'set' }>;
type ZSetWindow = Extract<ValuePage, { kind: 'zset' }>;
type ZSetEntry = ZSetWindow['items'][number];

/** The window the reader is looking at, folded with the writes that just landed. */
export function applyWriteLocally(
  current: ValuePage,
  reply: ValuePage,
  ops: ValueWriteOp[],
): ValuePage {
  if (current.kind !== reply.kind) {
    return reply;
  }
  switch (current.kind) {
    case 'hash':
      return reply.kind === 'hash' ? mergeHash(current, reply, ops) : reply;
    case 'list':
      return reply.kind === 'list' ? mergeList(current, reply, ops) : reply;
    case 'set':
      return reply.kind === 'set' ? mergeSet(current, reply, ops) : reply;
    case 'zset':
      return reply.kind === 'zset' ? mergeZSet(current, reply, ops) : reply;
    default:
      return reply;
  }
}

/**
 * The window keeps the span it was showing (`start` / `end` are the page the
 * reader is on, and the grid sizes its paging off `end - start`) and takes the
 * server's `total`; only the payload arrays are the local, folded ones.
 */
function folded<T extends { start: number; end: number }>(
  current: T,
  reply: T,
  payload: Partial<T>,
): T {
  return { ...reply, start: current.start, end: current.end, ...payload };
}

/**
 * A rename is sent as one batch that removes and then writes, and the row is
 * still the same row afterwards. So the entry the removal took out is put back
 * into the very slot it came from rather than appended, which is what keeps the
 * grid from sliding a renamed row to the bottom of the page. That slot is held
 * in `slot` below, and the entry the write produces is put back into it, so the
 * rows that shifted up when the entry was taken out shift back down again.
 */
function mergeHash(current: HashWindow, reply: HashWindow, ops: ValueWriteOp[]): ValuePage {
  const served = new Map(reply.items.map((item) => [item.field, item]));
  const items = [...current.items];
  let slot = -1;
  for (const op of ops) {
    if (op.kind === 'hashSet') {
      // The server's copy wins when it has one: it holds the value as stored.
      const fresh =
        served.get(op.field) ?? { field: op.field, value: op.value, valueB64: op.valueB64 ?? null };
      const at = items.findIndex((item) => item.field === op.field);
      if (at >= 0) {
        items[at] = fresh;
      } else if (slot >= 0) {
        items.splice(slot, 0, fresh);
      } else {
        items.push(fresh);
      }
      slot = -1;
    } else if (op.kind === 'hashDelete') {
      const at = items.findIndex((item) => item.field === op.field);
      if (at >= 0) {
        items.splice(at, 1);
        slot = at;
      }
    } else {
      return reply;
    }
  }
  return folded(current, reply, { items });
}

/**
 * A list window keeps its offset, so an entry is addressed by absolute index.
 * `LPUSH` shifts every index below the window too, which is not something a
 * local splice can say, so a push takes the fresh read instead.
 */
function mergeList(current: ListWindow, reply: ListWindow, ops: ValueWriteOp[]): ValuePage {
  const items = [...current.items];
  const itemsB64 = [...current.itemsB64];
  for (const op of ops) {
    if (op.kind === 'listSet') {
      const at = op.index - current.start;
      if (at < 0 || at >= items.length) {
        return reply;
      }
      items[at] = op.value;
      itemsB64[at] = writtenPayloadKey(op.value, op.valueB64);
    } else if (op.kind === 'listDelete') {
      if (op.index < current.start) {
        // Deleting above the window pulls every row in it up a position.
        return reply;
      }
      const at = op.index - current.start;
      if (at < items.length) {
        items.splice(at, 1);
        itemsB64.splice(at, 1);
      }
    } else {
      return reply;
    }
  }
  return folded(current, reply, { items, itemsB64 });
}

/** One element of a `items` / `itemsB64` pair, found the way the grid finds it. */
function findValue(items: string[], itemsB64: string[], value: string, valueB64?: string | null): number {
  const key = payloadKey(value, valueB64);
  return items.findIndex((item, index) => payloadKey(item, itemsB64[index]) === key);
}

/** One member of a sorted set, found the same way — by the bytes it is stored in. */
function findMember(items: ZSetEntry[], member: string, memberB64?: string | null): number {
  const key = payloadKey(member, memberB64);
  return items.findIndex((item) => payloadKey(item.member, item.memberB64) === key);
}

/**
 * A set member is its own name, so an add of one the window already holds
 * changes nothing to draw. The bytes the server stores are what was sent, or
 * the base64 of its UTF-8 text when no decoder packed it — which is how an
 * added member keeps the id the grid would give it after a refresh.
 */
function mergeSet(current: SetWindow, reply: SetWindow, ops: ValueWriteOp[]): ValuePage {
  const items = [...current.items];
  const itemsB64 = [...current.itemsB64];
  let slot = -1;
  for (const op of ops) {
    if (op.kind === 'setAdd') {
      const at = findValue(items, itemsB64, op.member, op.memberB64);
      const b64 = writtenPayloadKey(op.member, op.memberB64);
      if (at < 0) {
        if (slot >= 0) {
          items.splice(slot, 0, op.member);
          itemsB64.splice(slot, 0, b64);
        } else {
          items.push(op.member);
          itemsB64.push(b64);
        }
      }
      slot = -1;
    } else if (op.kind === 'setRemove') {
      const at = findValue(items, itemsB64, op.member, op.memberB64);
      if (at >= 0) {
        items.splice(at, 1);
        itemsB64.splice(at, 1);
        slot = at;
      }
    } else {
      return reply;
    }
  }
  return folded(current, reply, { items, itemsB64 });
}

/**
 * A sorted-set member is its bytes, so the same lookup a rename uses is used
 * here. `GEOADD` is left out on purpose: its score is the geohash the server
 * computes, which nothing local can name, so a geo add takes the fresh read.
 */
function mergeZSet(current: ZSetWindow, reply: ZSetWindow, ops: ValueWriteOp[]): ValuePage {
  const served = new Map(
    reply.items.map((item) => [payloadKey(item.member, item.memberB64), item] as const),
  );
  const items = [...current.items];
  let slot = -1;
  for (const op of ops) {
    if (op.kind === 'zsetAdd') {
      // The server's copy when the reply reaches it, otherwise what was sent —
      // keyed the way the page will key it once it is read back.
      const entry: ZSetEntry = served.get(payloadKey(op.member, op.memberB64)) ?? {
        member: op.member,
        memberB64: writtenPayloadKey(op.member, op.memberB64),
        score: op.score,
      };
      const at = findMember(items, entry.member, entry.memberB64);
      if (at >= 0) {
        items[at] = entry;
      } else if (slot >= 0) {
        items.splice(slot, 0, entry);
      } else {
        items.push(entry);
      }
      slot = -1;
    } else if (op.kind === 'zsetRemove') {
      const at = findMember(items, op.member, op.memberB64);
      if (at >= 0) {
        items.splice(at, 1);
        slot = at;
      }
    } else {
      return reply;
    }
  }
  return folded(current, reply, { items });
}
