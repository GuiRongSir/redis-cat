import { describe, expect, it } from 'vitest';

import {
  TOTAL_SLOTS,
  canFailover,
  defaultDb,
  failingMasters,
  formatSlots,
  masters,
  planShare,
  reshardCandidates,
  slotCount,
  slotShare,
  unownedRanges,
} from './cluster';
import type { ClusterNode, ClusterTopology, ReshardPlan, SlotRange } from './types';

function node(patch: Partial<ClusterNode> = {}): ClusterNode {
  return {
    nodeId: 'n',
    address: '127.0.0.1:7001',
    role: 'master',
    slotRanges: [],
    myself: false,
    failing: false,
    linkConnected: true,
    ...patch,
  };
}

function topology(nodes: ClusterNode[], patch: Partial<ClusterTopology> = {}): ClusterTopology {
  return {
    state: 'ok',
    slotsAssigned: 0,
    slotsOk: 0,
    slotsFail: 0,
    knownNodes: nodes.length,
    knownReplicas: nodes.filter((entry) => entry.role === 'replica').length,
    clusterSize: nodes.filter((entry) => entry.role === 'master').length,
    currentEpoch: 1,
    nodes,
    ...patch,
  };
}

const range = (start: number, end: number): SlotRange => ({ start, end });

describe('database selection', () => {
  it('folds every cluster request onto the one database a cluster has', () => {
    // A profile saved while standalone, then switched to cluster, still carries
    // its old number; the server would refuse it.
    expect(defaultDb('cluster', 7)).toBe(0);
    expect(defaultDb('cluster', 0)).toBe(0);
  });

  it('leaves a standalone connection on the database it was configured for', () => {
    expect(defaultDb('standalone', 7)).toBe(7);
    expect(defaultDb('sentinel', 3)).toBe(3);
  });
});

describe('slot arithmetic', () => {
  it('counts an inclusive run the way the server means it', () => {
    expect(slotCount([range(0, 5460)])).toBe(5461);
    expect(slotCount([range(5461, 5461)])).toBe(1);
    expect(slotCount([range(0, 5460), range(5461, 10922)])).toBe(10923);
    expect(slotCount([])).toBe(0);
  });

  it('shares the whole address space out of 16384, not out of what is assigned', () => {
    expect(slotShare([range(0, TOTAL_SLOTS - 1)])).toBe(1);
    expect(slotShare([range(0, 8191)])).toBe(0.5);
    expect(slotShare([])).toBe(0);
  });
});

describe('node roles', () => {
  it('lists as scannable only the masters actually holding slots', () => {
    const view = topology([
      node({ address: 'a:1', slotRanges: [range(0, 100)] }),
      node({ address: 'a:2', slotRanges: [range(0, 100)], myself: true }),
      // A master mid-reslotting, every slot taken from it: nothing to scan here.
      node({ address: 'a:3' }),
      node({ address: 'a:4', role: 'replica', slotRanges: [range(0, 100)] }),
    ]);
    expect(masters(view).map((entry) => entry.address)).toEqual(['a:1', 'a:2']);
  });

  it('keeps a failing master visible rather than quietly dropping its slots', () => {
    const view = topology([
      node({ address: 'a:1', slotRanges: [range(0, 100)], failing: true }),
      node({ address: 'a:2', slotRanges: [range(101, 200)] }),
      node({ address: 'a:3', role: 'replica', failing: true }),
    ]);
    expect(failingMasters(view).map((entry) => entry.address)).toEqual(['a:1']);
  });
});

describe('coverage', () => {
  it('reports nothing missing when the masters together hold every slot', () => {
    const view = topology([
      node({ slotRanges: [range(0, 5460)] }),
      node({ address: 'b:2', slotRanges: [range(5461, 10922)] }),
      node({ address: 'b:3', slotRanges: [range(10923, 16383)] }),
    ]);
    expect(unownedRanges(view)).toEqual([]);
  });

  it('names the holes a partly assigned cluster leaves', () => {
    const view = topology([node({ slotRanges: [range(100, 199)] })]);
    expect(unownedRanges(view)).toEqual([range(0, 99), range(200, 16383)]);
  });

  it('compresses a gap between two runs into one range', () => {
    const view = topology([node({ slotRanges: [range(0, 99), range(200, TOTAL_SLOTS - 1)] })]);
    expect(unownedRanges(view)).toEqual([range(100, 199)]);
  });

  it('counts an overlapping or unordered table only once', () => {
    const view = topology([
      node({ address: 'a:1', slotRanges: [range(500, 999)] }),
      node({ address: 'a:2', slotRanges: [range(0, 700)] }),
    ]);
    expect(unownedRanges(view)).toEqual([range(1000, 16383)]);
  });

  it('reads an empty cluster as every slot unowned', () => {
    expect(unownedRanges(topology([]))).toEqual([range(0, 16383)]);
  });
});

describe('slot list display', () => {
  it('shows a run, a single slot and no slots in one readable form', () => {
    expect(formatSlots([range(0, 5460), range(10923, 10923)])).toBe('0–5460, 10923');
    expect(formatSlots([])).toBe('—');
  });
});

describe('reshard candidates', () => {
  it('offers only masters that are healthy, reachable and hold data', () => {
    const view = topology([
      node({ address: 'a:1', slotRanges: [range(0, 100)] }),
      node({ address: 'a:2', slotRanges: [range(101, 200)], failing: true }),
      node({ address: 'a:3', slotRanges: [range(201, 300)], linkConnected: false }),
      // A master that gave every slot away is not a source and not a target.
      node({ address: 'a:4' }),
      node({ address: 'a:5', role: 'replica' }),
    ]);
    expect(reshardCandidates(view).map((entry) => entry.address)).toEqual(['a:1']);
  });
});

describe('failover eligibility', () => {
  it('accepts a reachable replica and refuses a flagged or dead one', () => {
    expect(canFailover(node({ role: 'replica' }))).toBe(true);
    expect(canFailover(node({ role: 'replica', failing: true }))).toBe(false);
    expect(canFailover(node({ role: 'replica', linkConnected: false }))).toBe(false);
    expect(canFailover(node())).toBe(false);
  });
});

describe('reshard progress', () => {
  const plan = (slots: number[]): ReshardPlan => ({
    source: 'a:1',
    sourceId: 'one',
    target: 'a:2',
    targetId: 'two',
    slots: slots.map((slot) => ({ slot, keys: 0 })),
    totalKeys: 0,
  });

  it('counts slots rather than keys, so an empty slot still moves the bar', () => {
    expect(planShare(plan([1, 2, 3, 4]), 0)).toBe(0);
    expect(planShare(plan([1, 2, 3, 4]), 2)).toBe(0.5);
    expect(planShare(plan([1, 2, 3, 4]), 4)).toBe(1);
  });

  it('reads an empty plan as no progress instead of dividing by zero', () => {
    expect(planShare(plan([]), 0)).toBe(0);
  });
});
