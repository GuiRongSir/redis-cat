import { describe, expect, it } from 'vitest';

import {
  ARCHIVE_FORMATS,
  IMPORT_POLICIES,
  archiveOutcome,
  archivePercent,
  archiveSuffix,
  defaultPolicy,
  keyArchiveName,
  slug,
  splitConflicts,
  splitRefusals,
} from './archive';
import type { ArchiveFormat, ArchiveSettledEvent } from './types';

const DAY = new Date('2026-10-27T14:22:03').getTime();

function settled(changes: Partial<ArchiveSettledEvent> = {}): ArchiveSettledEvent {
  return {
    job: 'job-1',
    kind: 'export',
    done: 10,
    total: 10,
    affected: 10,
    conflicts: [],
    refusals: [],
    stopped: false,
    cancelled: false,
    path: '/tmp/keys.json',
    error: null,
    ...changes,
  };
}

describe('archive formats', () => {
  it('offers every shape the codec writes', () => {
    expect(ARCHIVE_FORMATS).toEqual(['dump', 'resp', 'command', 'csv', 'json', 'ndjson']);
    expect(IMPORT_POLICIES).toEqual(['skip', 'replace', 'rename']);
  });

  it('names each file after the format it holds', () => {
    const suffixes: Record<ArchiveFormat, string> = {
      dump: 'dump.resp',
      resp: 'resp',
      command: 'redis',
      csv: 'csv',
      json: 'json',
      ndjson: 'jsonl',
    };
    for (const format of ARCHIVE_FORMATS) {
      expect(archiveSuffix(format)).toBe(suffixes[format]);
    }
  });

  it('names a file after its database, its folder and the moment it ran', () => {
    expect(keyArchiveName('user:profile', 3, DAY, 'csv')).toBe(
      'rediscat-keys-db3-user-profile-2026-10-27-142203.csv',
    );
  });

  it('keeps the two-part suffix of a dump and the command language suffix', () => {
    expect(keyArchiveName('demo:777', 0, DAY, 'dump')).toBe(
      'rediscat-keys-db0-demo-777-2026-10-27-142203.dump.resp',
    );
    expect(keyArchiveName('demo:777', 0, DAY, 'command')).toBe(
      'rediscat-keys-db0-demo-777-2026-10-27-142203.redis',
    );
  });

  it('adds the connection name when one is known', () => {
    expect(keyArchiveName('user:profile', 3, DAY, 'csv', 'Production')).toBe(
      'rediscat-keys-db3-Production-user-profile-2026-10-27-142203.csv',
    );
  });

  it('still names a file when the folder has nothing to say', () => {
    expect(keyArchiveName('***', 0, DAY, 'json')).toBe('rediscat-keys-db0-2026-10-27-142203.json');
  });

  it('keeps a folder slug to characters a file system agrees to hold', () => {
    expect(slug('Session/2026 报表')).toBe('session-2026');
    expect(slug('a:b:c')).toBe('a-b-c');
    expect(slug('')).toBe('');
  });
});

describe('archive progress', () => {
  it('reads a percentage without going past full', () => {
    expect(archivePercent(0, 0)).toBe(0);
    expect(archivePercent(1, 3)).toBe(33);
    expect(archivePercent(3, 3)).toBe(100);
    expect(archivePercent(5, 3)).toBe(100);
  });

  it('leaves nothing to decide when no name is taken', () => {
    expect(defaultPolicy(0)).toBe('replace');
    expect(defaultPolicy(7)).toBe('skip');
  });

  it('lists a few colliding names and counts the rest', () => {
    expect(splitConflicts(['a', 'b', 'c', 'd', 'e'], 3)).toEqual({
      shown: ['a', 'b', 'c'],
      hidden: 2,
    });
    expect(splitConflicts([], 3)).toEqual({ shown: [], hidden: 0 });
  });

  it('keeps the destination\'s own words on a refusal', () => {
    const refusals = [
      { key: 'a:1', reason: 'DUMP payload version or checksum are wrong' },
      { key: 'a:2', reason: 'BUSYKEY Target key name already exists.' },
      { key: 'a:3', reason: 'OOM command not allowed' },
      { key: 'a:4', reason: 'BUSYKEY' },
    ];
    expect(splitRefusals(refusals, 2)).toEqual({
      shown: [
        'a:1 — DUMP payload version or checksum are wrong',
        'a:2 — BUSYKEY Target key name already exists.',
      ],
      hidden: 2,
    });
    expect(splitRefusals([])).toEqual({ shown: [], hidden: 0 });
  });

  it('reads a failure as a failure, whatever it had done first', () => {
    expect(archiveOutcome(settled({ error: 'disk full', cancelled: true, affected: 3 }))).toBe(
      'error',
    );
  });

  it('reads a stop and a shorter result apart from a clean one', () => {
    expect(archiveOutcome(settled({ stopped: true }))).toBe('stopped');
    // A run stopped at a fault is not a cancel: nobody asked for it.
    expect(archiveOutcome(settled({ stopped: true, cancelled: true }))).toBe('stopped');
    expect(archiveOutcome(settled({ cancelled: true }))).toBe('cancelled');
    expect(archiveOutcome(settled({ conflicts: ['gone:1'] }))).toBe('partial');
    expect(archiveOutcome(settled())).toBe('done');
  });
});
