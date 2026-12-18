import type { SentinelMaster, SentinelReplica, SentinelTopology } from './types';

/** The flag a sentinel raises while it is promoting a replica. */
const FAILOVER_FLAG = 'active-failover';

/** What a replica answers about itself while it is still copying. */
const REPLICA_ROLE = 'slave';

/**
 * What the panel can say about a set without repeating what the backend already
 * decided: `linkUp` and `masterLinkOk` arrive computed, so they are read as they
 * are rather than re-derived from the flags here.
 */
export type SentinelHealth = 'ok' | 'degraded' | 'unwatched';

/**
 * One thing that is wrong, attached to the server it is wrong about. Everything
 * the panel has to warn about is one of these, so the panel never decides
 * whether a set is healthy — it renders the list.
 */
export interface SentinelIssue {
  kind: 'unwatched' | 'failover' | 'unreachable' | 'roleMismatch' | 'brokenLink';
  /** The server the issue is about; empty when it is about the whole set. */
  address: string;
  /** The flags as the sentinel printed them, for the issues where they matter. */
  flags: string;
}

/** An election in progress: the sentinel has stopped trusting the master. */
export function failingOver(flags: string[]): boolean {
  return flags.includes(FAILOVER_FLAG);
}

function roleMismatch(record: SentinelMaster | SentinelReplica, expected: string): boolean {
  // A record the sentinel has not yet refreshed carries no role at all, which is
  // silence rather than a contradiction.
  return record.roleReported !== '' && record.roleReported !== expected;
}

/**
 * Everything wrong with the set, master first, then replicas, then peers — the
 * order the panel shows them in. A set nobody watches is the one issue that
 * replaces all others, because there is nothing else to be wrong.
 */
export function sentinelIssues(topology: SentinelTopology): SentinelIssue[] {
  const master = topology.master;
  if (!master) {
    return [{ kind: 'unwatched', address: '', flags: '' }];
  }

  const issues: SentinelIssue[] = [];
  const flags = master.flags.join(',');

  if (failingOver(master.flags)) {
    issues.push({ kind: 'failover', address: master.address, flags });
  }
  if (!master.linkUp) {
    issues.push({ kind: 'unreachable', address: master.address, flags });
  }
  // An unreachable master cannot also be reported as demoted: the sentinel has
  // stopped hearing from it, so its last role is whatever it used to be.
  if (master.linkUp && roleMismatch(master, 'master')) {
    issues.push({ kind: 'roleMismatch', address: master.address, flags });
  }

  for (const replica of topology.replicas) {
    const replicaFlags = replica.flags.join(',');
    if (!replica.linkUp) {
      issues.push({ kind: 'unreachable', address: replica.address, flags: replicaFlags });
    } else if (!replica.masterLinkOk) {
      issues.push({ kind: 'brokenLink', address: replica.address, flags: replicaFlags });
    } else if (roleMismatch(replica, REPLICA_ROLE)) {
      issues.push({ kind: 'roleMismatch', address: replica.address, flags: replicaFlags });
    }
  }

  for (const peer of topology.sentinels) {
    if (!peer.linkUp) {
      issues.push({ kind: 'unreachable', address: peer.address, flags: peer.flags.join(',') });
    }
  }

  return issues;
}

/** Whether the panel's badge reads ok, degraded or unwatched. */
export function sentinelHealth(topology: SentinelTopology): SentinelHealth {
  if (!topology.master) {
    return 'unwatched';
  }
  return sentinelIssues(topology).length === 0 ? 'ok' : 'degraded';
}

/**
 * Whether a failover can be asked for: there has to be a replica the sentinels
 * consider healthy enough to promote, and no election already running — during
 * one they ignore the request rather than queue it.
 */
export function canRequestFailover(topology: SentinelTopology): boolean {
  const master = topology.master;
  if (!master || failingOver(master.flags)) {
    return false;
  }
  return topology.replicas.some((entry) => entry.linkUp && entry.masterLinkOk);
}

/**
 * A sentinel timeout in the shortest form that stays exact: `5s`, `900ms`,
 * `1.5s`. The four numbers on the panel are all of this kind, and a raw `5000`
 * under a label that does not say milliseconds reads as a count, not a wait.
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const seconds = ms / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}
