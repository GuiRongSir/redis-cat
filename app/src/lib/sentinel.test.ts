import { describe, expect, it } from 'vitest';

import {
  canRequestFailover,
  failingOver,
  formatDuration,
  sentinelHealth,
  sentinelIssues,
} from './sentinel';
import type { SentinelMaster, SentinelPeer, SentinelReplica, SentinelTopology } from './types';

function master(patch: Partial<SentinelMaster> = {}): SentinelMaster {
  return {
    name: 'mymaster',
    address: '127.0.0.1:6380',
    runId: 'd476ff4b25adbbbfb8bedb7976815cda5a7a690c',
    flags: ['master'],
    roleReported: 'master',
    linkUp: true,
    quorum: 1,
    downAfterMs: 5_000,
    failoverTimeoutMs: 10_000,
    parallelSyncs: 1,
    ...patch,
  };
}

function replica(patch: Partial<SentinelReplica> = {}): SentinelReplica {
  return {
    address: '127.0.0.1:6381',
    runId: '6399971ed401e19f7af7e7216396dd673142b7c7',
    flags: ['slave'],
    roleReported: 'slave',
    linkUp: true,
    masterLinkOk: true,
    ...patch,
  };
}

function peer(patch: Partial<SentinelPeer> = {}): SentinelPeer {
  return {
    address: '127.0.0.1:26381',
    runId: 'c615b36cc41f0355421223629b5247db529c9570',
    flags: ['sentinel'],
    linkUp: true,
    votedLeader: null,
    ...patch,
  };
}

function topology(patch: Partial<SentinelTopology> = {}): SentinelTopology {
  return {
    masterName: 'mymaster',
    master: master(),
    replicas: [replica()],
    sentinels: [peer()],
    ...patch,
  };
}

describe('a set that is well', () => {
  it('has nothing to report and reads as ok', () => {
    expect(sentinelIssues(topology())).toEqual([]);
    expect(sentinelHealth(topology())).toBe('ok');
  });

  it('is unwatched, not broken, when no master of that name exists', () => {
    // An unknown name is an empty topology rather than an error, and the panel
    // has to say that instead of showing an empty table of healthy nodes.
    const unwatched = topology({ master: null, replicas: [], sentinels: [] });
    expect(sentinelIssues(unwatched)).toEqual([{ kind: 'unwatched', address: '', flags: '' }]);
    expect(sentinelHealth(unwatched)).toBe('unwatched');
  });
});

describe('the master', () => {
  it('is reported unreachable once the sentinels flag it down', () => {
    // 6.2 prints the flags as one comma list, and being down adds to it rather
    // than replacing the role.
    const topologyWithDownMaster = topology({
      master: master({ flags: ['master', 's_down', 'odown'], linkUp: false }),
    });
    expect(sentinelIssues(topologyWithDownMaster)).toEqual([
      { kind: 'unreachable', address: '127.0.0.1:6380', flags: 'master,s_down,odown' },
    ]);
    expect(sentinelHealth(topologyWithDownMaster)).toBe('degraded');
  });

  it('says a failover is running while the sentinels are promoting someone', () => {
    const election = topology({
      master: master({ flags: ['master', 's_down', 'active-failover'], linkUp: false }),
    });
    const kinds = sentinelIssues(election).map((issue) => issue.kind);
    expect(kinds).toEqual(['failover', 'unreachable']);
  });

  it('is contradicted, not merely down, when it answers that it is a replica', () => {
    // The demoted master of a finished failover: reachable, and no longer what
    // the record says it is — the disagreement is the whole point of asking.
    const demoted = topology({ master: master({ roleReported: 'slave' }) });
    expect(sentinelIssues(demoted)).toEqual([
      { kind: 'roleMismatch', address: '127.0.0.1:6380', flags: 'master' },
    ]);
  });

  it('is not also called demoted while it is unreachable', () => {
    // Its last answer is stale at that point, so only the reachability is news.
    const silent = topology({
      master: master({ roleReported: 'slave', linkUp: false, flags: ['master', 's_down'] }),
    });
    expect(sentinelIssues(silent).map((issue) => issue.kind)).toEqual(['unreachable']);
  });
});

describe('the replicas', () => {
  it('report a broken link while still answering the sentinels', () => {
    // A replica that answers PONG but copies nothing is the failure this panel
    // exists for, so it must not read as unreachable.
    const stalled = topology({ replicas: [replica({ masterLinkOk: false })] });
    expect(sentinelIssues(stalled)).toEqual([
      { kind: 'brokenLink', address: '127.0.0.1:6381', flags: 'slave' },
    ]);
  });

  it('are unreachable rather than broken when nothing answers at all', () => {
    const gone = topology({
      replicas: [replica({ linkUp: false, masterLinkOk: false, flags: ['slave', 's_down'] })],
    });
    expect(sentinelIssues(gone)).toEqual([
      { kind: 'unreachable', address: '127.0.0.1:6381', flags: 'slave,s_down' },
    ]);
  });

  it('are reported when they answer as a master, having run free of the set', () => {
    const runaway = topology({ replicas: [replica({ roleReported: 'master' })] });
    expect(sentinelIssues(runaway).map((issue) => issue.kind)).toEqual(['roleMismatch']);
  });
});

describe('the other sentinels', () => {
  it('count as problems when they go silent, since a failover needs their votes', () => {
    const lone = topology({
      sentinels: [peer({ linkUp: false, flags: ['sentinel', 'disconnected'] })],
    });
    expect(sentinelIssues(lone)).toEqual([
      { kind: 'unreachable', address: '127.0.0.1:26381', flags: 'sentinel,disconnected' },
    ]);
  });

  it('report the leader they voted for only while they have voted for one', () => {
    expect(peer().votedLeader).toBeNull();
    expect(peer({ votedLeader: '2184f7be' }).votedLeader).toBe('2184f7be');
  });
});

describe('asking for a failover', () => {
  it('is possible while a healthy replica waits to be promoted', () => {
    expect(canRequestFailover(topology())).toBe(true);
  });

  it('is impossible with nobody to promote', () => {
    expect(canRequestFailover(topology({ replicas: [] }))).toBe(false);
    expect(canRequestFailover(topology({ replicas: [replica({ linkUp: false })] }))).toBe(false);
    expect(canRequestFailover(topology({ replicas: [replica({ masterLinkOk: false })] }))).toBe(
      false,
    );
  });

  it('waits for the election already running rather than doubling it', () => {
    const electing = topology({ master: master({ flags: ['master', 'active-failover'] }) });
    expect(canRequestFailover(electing)).toBe(false);
  });

  it('is impossible for a name nobody watches', () => {
    expect(canRequestFailover(topology({ master: null }))).toBe(false);
  });
});

describe('ordering and helpers', () => {
  it('lists the master first, then replicas, then peers', () => {
    const everything = topology({
      master: master({ linkUp: false }),
      replicas: [replica({ masterLinkOk: false })],
      sentinels: [peer({ linkUp: false })],
    });
    expect(sentinelIssues(everything).map((issue) => issue.address)).toEqual([
      '127.0.0.1:6380',
      '127.0.0.1:6381',
      '127.0.0.1:26381',
    ]);
  });

  it('reads the failover flag out of any position in the list', () => {
    expect(failingOver(['master', 'active-failover'])).toBe(true);
    expect(failingOver(['active-failover'])).toBe(true);
    expect(failingOver(['master'])).toBe(false);
    expect(failingOver([])).toBe(false);
  });

  it('prints a sentinel timeout at the scale it is read at', () => {
    expect(formatDuration(500)).toBe('500ms');
    expect(formatDuration(1_000)).toBe('1s');
    expect(formatDuration(5_000)).toBe('5s');
    expect(formatDuration(60_000)).toBe('60s');
    expect(formatDuration(1_500)).toBe('1.5s');
    expect(formatDuration(10_250)).toBe('10.3s');
  });
});
