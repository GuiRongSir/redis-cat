import { fileSafeName, formatExportTime } from './export';
import { toDateTimeInput } from './history';
import type { ArchiveFormat, ArchiveSettledEvent, ImportPolicy } from './types';

/** Shapes the export menu offers, in the order it offers them. */
export const ARCHIVE_FORMATS: ArchiveFormat[] = [
  'dump',
  'resp',
  'command',
  'csv',
  'json',
  'ndjson',
];

/// A dump is a RESP stream with binary bulk strings, so it carries both names.
const SUFFIXES: Record<ArchiveFormat, string> = {
  dump: 'dump.resp',
  resp: 'resp',
  command: 'redis',
  csv: 'csv',
  json: 'json',
  ndjson: 'jsonl',
};

/** Policies the import dialog offers. `skip` leads because it never overwrites. */
export const IMPORT_POLICIES: ImportPolicy[] = ['skip', 'replace', 'rename'];

/** How many colliding names a settled report lists before it counts the rest. */
export const CONFLICT_LIMIT = 3;

export function archiveSuffix(format: ArchiveFormat): string {
  return SUFFIXES[format];
}

/**
 * `rediscat-keys-db3-Production-user-profile-2026-10-27-142203.json`. Named
 * after the database, the connection where the keys live and the folder the
 * selection came from, with a clock so two runs on one day stay telling apart.
 */
export function keyArchiveName(
  label: string,
  db: number,
  timestamp: number,
  format: ArchiveFormat,
  connectionName?: string | null,
): string {
  const clock = formatExportTime(timestamp).slice(11).replace(/:/g, '');
  const safeName = connectionName ? fileSafeName(connectionName) : '';
  const parts = [
    'rediscat-keys',
    `db${db}`,
    safeName,
    slug(label),
    toDateTimeInput(timestamp).slice(0, 10),
    clock,
  ];
  return `${parts.filter((part) => part.length > 0).join('-')}.${archiveSuffix(format)}`;
}

/** A file-system-safe echo of a key prefix: `/` and `:` become `-`. */
export function slug(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** 0-100, clamped: a job may report a chunk boundary before its own total. */
export function archivePercent(done: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((done / total) * 100));
}

/** Nothing in the way means the person has no collision to decide about. */
export function defaultPolicy(existing: number): ImportPolicy {
  return existing > 0 ? 'skip' : 'replace';
}

/** Names to show, and how many more there were behind them. */
export function splitConflicts(
  conflicts: string[],
  limit: number = CONFLICT_LIMIT,
): { shown: string[]; hidden: number } {
  return { shown: conflicts.slice(0, limit), hidden: Math.max(0, conflicts.length - limit) };
}

/**
 * The refusals a restore collected as `key — reason` lines, capped the same way.
 * The reason is the destination server's own sentence: a payload it cannot read
 * and a name it will not overwrite are not the same news, and only the server
 * knows which one it sent.
 */
export function splitRefusals(
  refusals: { key: string; reason: string }[],
  limit: number = CONFLICT_LIMIT,
): { shown: string[]; hidden: number } {
  return {
    shown: refusals.slice(0, limit).map((refusal) => `${refusal.key} — ${refusal.reason}`),
    hidden: Math.max(0, refusals.length - limit),
  };
}

/// Which line a finished job reads as. An error outranks everything: a job that
/// failed after writing half a file has to say so rather than look cancelled.
export type ArchiveOutcome = 'error' | 'stopped' | 'cancelled' | 'partial' | 'done';

export function archiveOutcome(event: ArchiveSettledEvent): ArchiveOutcome {
  if (event.error) {
    return 'error';
  }
  // Stopped on a fault is not a cancel: nobody asked it to stop.
  if (event.stopped) {
    return 'stopped';
  }
  if (event.cancelled) {
    return 'cancelled';
  }
  // A vanished key or a refused name is a result worth reading, not a failure.
  return event.conflicts.length > 0 ? 'partial' : 'done';
}
