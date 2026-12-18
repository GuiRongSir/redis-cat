import type { ClusterNode, ClusterTopology, ConnectionMode, ReshardPlan, SlotRange } from './types';

/** A cluster address space is fixed: slots 0 to 16383, no more and no less. */
export const TOTAL_SLOTS = 16384;

/**
 * The database a connection should open on.
 *
 * A cluster has one keyspace and refuses `SELECT` of anything else, so whatever
 * number a profile carries — saved before the mode changed — means that one
 * database. The backend folds the same way; the browser has to agree with it or
 * it would label the pane with a database that does not exist.
 */
export function defaultDb(mode: ConnectionMode, db: number): number {
  return mode === 'cluster' ? 0 : db;
}

/** Slots a node owns. Ranges are inclusive, so `0-5460` is 5461 of them. */
export function slotCount(ranges: SlotRange[]): number {
  return ranges.reduce((total, range) => total + (range.end - range.start + 1), 0);
}

/** Share of the whole address space one node's slots amount to, as 0 to 1. */
export function slotShare(ranges: SlotRange[]): number {
  return slotCount(ranges) / TOTAL_SLOTS;
}

/** The masters holding data — the nodes a keyspace scan has to walk. */
export function masters(topology: ClusterTopology): ClusterNode[] {
  return topology.nodes.filter((node) => node.role === 'master' && node.slotRanges.length > 0);
}

/** Masters the cluster has flagged as failing, slots and all. */
export function failingMasters(topology: ClusterTopology): ClusterNode[] {
  return topology.nodes.filter((node) => node.role === 'master' && node.failing);
}

/**
 * Slots with no owner, compressed into runs.
 *
 * Read off the node table rather than trusted from `cluster_slots_assigned`,
 * because the counter and the table can disagree while a reslotting is in
 * flight, and it is the table that says which keys have nowhere to go.
 */
export function unownedRanges(topology: ClusterTopology): SlotRange[] {
  const owned: SlotRange[] = [];
  for (const node of topology.nodes) {
    owned.push(...node.slotRanges);
  }
  owned.sort((left, right) => left.start - right.start || left.end - right.end);

  const gaps: SlotRange[] = [];
  let next = 0;
  for (const range of owned) {
    if (range.start > next) {
      gaps.push({ start: next, end: range.start - 1 });
    }
    next = Math.max(next, range.end + 1);
    if (next >= TOTAL_SLOTS) {
      break;
    }
  }
  if (next < TOTAL_SLOTS) {
    gaps.push({ start: next, end: TOTAL_SLOTS - 1 });
  }
  return gaps;
}

/** `0–5460, 10923` — the shape a `CLUSTER NODES` slot list is read as here. */
export function formatSlots(ranges: SlotRange[]): string {
  if (ranges.length === 0) {
    return '—';
  }
  return ranges
    .map((range) => (range.start === range.end ? `${range.start}` : `${range.start}–${range.end}`))
    .join(', ');
}

/**
 * Masters a reshard can move slots between: healthy, reachable from the rest
 * of the cluster, and actually holding data. A master mid-reslotting that has
 * given every slot away is not a source, and a failing one is nobody's target.
 */
export function reshardCandidates(topology: ClusterTopology): ClusterNode[] {
  return topology.nodes.filter(
    (node) =>
      node.role === 'master' && !node.failing && node.linkConnected && node.slotRanges.length > 0,
  );
}

/** A replica that may be asked to take over: reachable and not flagged. */
export function canFailover(node: ClusterNode): boolean {
  return node.role === 'replica' && !node.failing && node.linkConnected;
}

/**
 * Share of a plan's slots that already changed hands, as 0 to 1. Counted in
 * slots rather than keys: a slot is what the handshake finalizes, and one
 * empty slot would otherwise read as no progress at all.
 */
export function planShare(plan: ReshardPlan, finished: number): number {
  return plan.slots.length === 0 ? 0 : finished / plan.slots.length;
}
