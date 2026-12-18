import { formatBytes } from './format';
import { formatTimestamp } from './history';
import type {
  JobStatus,
  MigrateRun,
  MigrateTask,
  MigrationConflict,
  MigrationEstimate,
  MigrationMode,
  MigrationRequest,
  MigrationSettledEvent,
  RunStatus,
} from './types';

/** Conflict policies the panel offers. `skip` leads because it never overwrites. */
export const MIGRATION_CONFLICTS: MigrationConflict[] = ['skip', 'replace', 'suffix'];

/** How many colliding names a settled report lists before it counts the rest. */
export const CONFLICT_LIMIT = 3;

/** The slowest run the backend accepts above zero; below it a walk is parked. */
export const MIN_RATE = 10;

/** What the form collects, before it becomes a request. */
export interface MigrationForm {
  sourceId: string;
  sourceDb: number;
  targetId: string;
  targetDb: number;
  pattern: string;
  conflict: MigrationConflict;
  mode: MigrationMode;
  keepTtl: boolean;
  keysPerSecond: number;
  verify: boolean;
  limit: number;
  /** Every database, each into the database of the same number. */
  allDbs: boolean;
}

/** An empty glob is the whole database; trimming keeps a pasted field honest. */
export function normalizeGlob(pattern: string): string | null {
  const trimmed = pattern.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** A limit of zero means "as many as there are", which is no limit at all. */
export function normalizeLimit(limit: number): number | null {
  return limit > 0 ? limit : null;
}

/** The request both the estimate and the start send, sharing the form's rules. */
export function buildRequest(form: MigrationForm, expectedKeys: number): MigrationRequest {
  return {
    sourceId: form.sourceId,
    sourceDb: form.sourceDb,
    targetId: form.targetId,
    targetDb: form.targetDb,
    pattern: normalizeGlob(form.pattern),
    conflict: form.conflict,
    mode: form.mode,
    keepTtl: form.keepTtl,
    keysPerSecond: form.keysPerSecond,
    verify: form.verify,
    limit: normalizeLimit(form.limit),
    allDbs: form.allDbs,
    expectedKeys,
  };
}

/** Reading and writing the same database would move nothing. */
export function sameDatabase(form: MigrationForm): boolean {
  return (
    form.sourceId === form.targetId &&
    form.sourceId !== '' &&
    (form.allDbs || form.sourceDb === form.targetDb)
  );
}

/// Skipping across two databases on one server reads names that are all already
/// there, so every one would be left alone: the run is asked to move and moves
/// nothing. Replace or suffix is what makes an in-server walk worth starting.
export function skipMovesNothing(form: MigrationForm): boolean {
  return (
    form.sourceId === form.targetId &&
    form.sourceId !== '' &&
    form.sourceDb !== form.targetDb &&
    form.conflict === 'skip'
  );
}

/** A rate under the floor parks the walk rather than throttling it. */
export function parkedRate(form: MigrationForm): boolean {
  return form.keysPerSecond > 0 && form.keysPerSecond < MIN_RATE;
}

/** The numbers a version is shaped like, or nothing if it is shaped oddly. */
function formatNumbers(raw: string): [number, number] | null {
  const parts = raw.trim().split('.');
  if (parts.length < 3) {
    return null;
  }
  // A segment counts by its leading digits and nothing after them, so `4-rc1`
  // reads as 4 and a non-numeric segment reads as 0 — the way the backend reads it.
  const numbers = parts.slice(0, 2).map((part) => {
    const digits = part.match(/^\d+/);
    return digits ? Number.parseInt(digits[0], 10) : 0;
  });
  return [numbers[0], numbers[1]];
}

/** How two server versions compare for a payload move. */
export type VersionVerdict = 'tooOld' | 'ok' | 'unknown';

/**
 * Whether a destination is too old for what the source will write. A DUMP
 * payload carries the RDB version that made it, and a server refuses anything
 * newer than itself; only `major.minor` is compared. `unknown` says at least
 * one end did not report a version shaped like `x.y.z`.
 */
export function versionVerdict(
  sourceVersion: string | null | undefined,
  targetVersion: string | null | undefined,
): VersionVerdict {
  const source = sourceVersion ? formatNumbers(sourceVersion) : null;
  const target = targetVersion ? formatNumbers(targetVersion) : null;
  if (!source || !target) {
    return 'unknown';
  }
  if (target[0] !== source[0]) {
    return target[0] < source[0] ? 'tooOld' : 'ok';
  }
  return target[1] < source[1] ? 'tooOld' : 'ok';
}

/**
 * Whether the destination is too old to read what the source will write. A DUMP
 * payload carries the RDB version that made it, and that version moves with the
 * minor release; a server refuses anything newer than itself. Mirrors the
 * backend's own check, so the estimate can name the gap before a key is read.
 */
export function targetTooOld(estimate: MigrationEstimate): boolean {
  return versionVerdict(estimate.sourceVersion, estimate.targetVersion) === 'tooOld';
}

/** 0-100, clamped: a walk may report a chunk boundary past its own estimate. */
export function migratePercent(scanned: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((scanned / total) * 100));
}

/// Which line a settled walk reads as. An error outranks everything; a walk that
/// stopped partway and left a cursor is `stopped` — resumable, not merely
/// cancelled — so the panel can offer to pick it up again.
export type MigrationOutcome = 'error' | 'stopped' | 'cancelled' | 'partial' | 'done';

export function migrateOutcome(event: MigrationSettledEvent): MigrationOutcome {
  if (event.error) {
    return 'error';
  }
  if (event.resumable) {
    return 'stopped';
  }
  if (event.cancelled) {
    return 'cancelled';
  }
  if (event.failures.length > 0 || event.conflicts.length > 0) {
    return 'partial';
  }
  return 'done';
}

/** Names to show, and how many more there were behind them. */
export function splitConflicts(
  conflicts: string[],
  limit: number = CONFLICT_LIMIT,
): { shown: string[]; hidden: number } {
  return { shown: conflicts.slice(0, limit), hidden: Math.max(0, conflicts.length - limit) };
}

/** The form a saved task is edited as. */
export function taskToForm(task: MigrateTask): MigrationForm {
  return {
    sourceId: task.sourceId,
    sourceDb: task.sourceDb,
    targetId: task.targetId,
    targetDb: task.targetDb,
    pattern: task.pattern ?? '',
    conflict: task.conflict,
    mode: task.mode,
    keepTtl: task.keepTtl,
    keysPerSecond: task.keysPerSecond,
    verify: task.verify,
    limit: task.limit ?? 0,
    allDbs: task.allDbs,
  };
}

/**
 * A task ready to be saved: its name, the rules the form holds, and the two ends
 * named as the connections were — so a list still reads after a rename. The
 * stamps are the store's to write, which is why a new task carries zeros.
 */
export function formToTask(
  name: string,
  form: MigrationForm,
  ends: { sourceName: string; targetName: string },
  base?: MigrateTask,
): MigrateTask {
  return {
    id: base?.id ?? EMPTY_UUID,
    name: name.trim(),
    sourceId: form.sourceId,
    sourceName: ends.sourceName,
    sourceDb: form.sourceDb,
    targetId: form.targetId,
    targetName: ends.targetName,
    targetDb: form.targetDb,
    pattern: normalizeGlob(form.pattern),
    conflict: form.conflict,
    mode: form.mode,
    keepTtl: form.keepTtl,
    keysPerSecond: form.keysPerSecond,
    verify: form.verify,
    limit: normalizeLimit(form.limit),
    allDbs: form.allDbs,
    createdAt: base?.createdAt ?? 0,
    updatedAt: base?.updatedAt ?? 0,
  };
}

/** The all-zero id a task is saved with before the store gives it one. */
export const EMPTY_UUID = '00000000-0000-0000-0000-000000000000';

/** How long a settled run took, in milliseconds; `null` while it is walking. */
export function runElapsed(run: MigrateRun): number | null {
  if (run.finishedAt === null) {
    return null;
  }
  return Math.max(0, run.finishedAt - run.startedAt);
}

/** A duration in the shortest form that still says how long: `42s`, `3m 05s`, `2h 10m`. */
export function formatDuration(milliseconds: number): string {
  const total = Math.floor(milliseconds / 1_000);
  if (total < 60) {
    return `${total}s`;
  }
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3_600);
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  }
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

/** How a report asks the locale files for its own words. */
export type ReportText = (key: string, vars?: Record<string, string | number>) => string;

/** A refused key's reason is one line; a server error can carry a newline. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * One run's whole record as a Markdown document: the rules it moved by, what it
 * moved, and every key the destination refused. Written for a person who opens
 * it next week — a JSON dump of the same facts only reads well to whoever wrote
 * the reader.
 */
export function migrateRunMarkdown(
  task: MigrateTask,
  run: MigrateRun,
  text: ReportText,
  locale: string,
): string {
  const sep = text('migrate.report.sep');
  const line = (label: string, value: string) => `- ${label}${sep}${value}`;
  const at = (stamp: number) => formatTimestamp(stamp, locale);
  const none = text('migrate.report.none');
  const elapsed = runElapsed(run);
  const endDb = (end: 'source' | 'target') => endLabel(task, end, text('migrate.allDbs'));
  const rate =
    task.keysPerSecond > 0
      ? text('migrate.rateValue', { n: task.keysPerSecond.toLocaleString(locale) })
      : text('migrate.report.fastest');
  const lines: string[] = [
    `# ${text('migrate.report.title', { name: task.name })}`,
    '',
    line(text('migrate.report.source'), `${task.sourceName} · ${endDb('source')}`),
    line(text('migrate.report.target'), `${task.targetName} · ${endDb('target')}`),
    line(text('migrate.report.status'), text(`migrate.runStatus.${run.status}`)),
    line(text('migrate.report.started'), at(run.startedAt)),
    line(
      text('migrate.report.finished'),
      run.finishedAt === null ? none : at(run.finishedAt),
    ),
    line(text('migrate.duration'), elapsed === null ? none : formatDuration(elapsed)),
    '',
    `## ${text('migrate.report.rules')}`,
    '',
    line(text('migrate.pattern'), task.pattern ?? text('migrate.allKeys')),
    line(text('migrate.conflictLabel'), text(`migrate.conflict.${task.conflict}`)),
    line(
      text('migrate.mode'),
      task.mode === 'rebuild' ? text('migrate.rebuild') : text('migrate.payload'),
    ),
    line(text('migrate.rate'), rate),
    line(
      text('migrate.limit'),
      task.limit === null ? text('migrate.unlimited') : task.limit.toLocaleString(locale),
    ),
    line(text('migrate.keepTtl'), task.keepTtl ? text('migrate.on') : text('migrate.off')),
    line(text('migrate.verify'), task.verify ? text('migrate.on') : text('migrate.off')),
    '',
    `## ${text('migrate.report.result')}`,
    '',
    line(text('migrate.report.total'), run.total.toLocaleString(locale)),
    line(text('migrate.report.scanned'), run.scanned.toLocaleString(locale)),
    line(text('migrate.moved'), run.moved.toLocaleString(locale)),
    line(text('migrate.skipped'), run.skipped.toLocaleString(locale)),
    line(text('migrate.failedCount'), run.failed.toLocaleString(locale)),
    line(text('migrate.bytes'), formatBytes(run.bytes)),
  ];
  if (run.resumedFrom) {
    lines.push(line(text('migrate.report.resumed'), run.resumedFrom));
  }
  if (run.error) {
    lines.push(line(text('migrate.report.error'), oneLine(run.error)));
  }

  lines.push('', `## ${text('migrate.report.failures', { n: run.failures.length })}`, '');
  if (run.failures.length === 0) {
    lines.push(none);
  } else {
    for (const failure of run.failures) {
      lines.push(`- \`${failure.key}\` — ${oneLine(failure.reason)}`);
    }
    if (run.failuresTruncated) {
      lines.push('', text('migrate.failuresTruncated', { n: run.failures.length }));
    }
  }

  lines.push('', `## ${text('migrate.report.conflicts', { n: run.conflicts.length })}`, '');
  if (run.conflicts.length === 0) {
    lines.push(none);
  } else {
    for (const name of run.conflicts) {
      lines.push(`- \`${name}\``);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** How one end's database is named: `db 3`, or the phrase for every database. */
export function endLabel(task: MigrateTask, end: 'source' | 'target', allLabel: string): string {
  if (task.allDbs) {
    return allLabel;
  }
  return `db ${end === 'source' ? task.sourceDb : task.targetDb}`;
}

/** The chip tints a state can name: gold while it works, green once it landed. */
export type TaskTone = 'accent' | 'muted' | 'success' | 'warning' | 'danger';

/** The tone a run's badge carries, which is the colour its state reads as. */
export const RUN_TONE: Record<RunStatus, TaskTone> = {
  running: 'accent',
  done: 'success',
  partial: 'warning',
  cancelled: 'muted',
  stopped: 'warning',
  error: 'danger',
};

/** The same reading for a job's own record, so both lists say it one way. */
export const JOB_TONE: Record<JobStatus, TaskTone> = {
  queued: 'muted',
  running: 'accent',
  paused: 'warning',
  succeeded: 'success',
  partial: 'warning',
  failed: 'danger',
  cancelled: 'muted',
  interrupted: 'warning',
};
