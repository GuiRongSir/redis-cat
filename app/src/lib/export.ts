import { toDateTimeInput } from './history';
import { migratePercent } from './migrate';
import type { OperationRecord, OperationStatus } from './types';

/** Localised column names and labels, resolved by the caller. */
export interface HistoryExportLabels {
  header: string[];
  kind: (kind: string) => string;
  status: (status: OperationStatus) => string;
}

/**
 * Sheet rows: the grid's own columns in the grid's own order, worded the way the
 * grid words them, so a spreadsheet opened beside the window reads the same. The
 * database number stays a number, which is the one column worth totalling.
 */
export function historySheetRows(
  rows: OperationRecord[],
  labels: HistoryExportLabels,
): (string | number)[][] {
  return rows.map((row) => [
    labels.kind(row.kind),
    labels.status(row.status),
    row.key ?? '',
    row.detail ?? '',
    row.connName,
    row.db,
    formatExportTime(row.createdAt),
  ]);
}

/**
 * The same records as data rather than as a picture of the grid: raw kind and
 * status tokens instead of translated labels, the absent key left null instead
 * of empty, and an ISO stamp beside the epoch one so a file read in another
 * country means what it says.
 */
export function historyJson(rows: OperationRecord[]): string {
  const records = rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    status: row.status,
    key: row.key,
    detail: row.detail,
    connId: row.connId,
    connName: row.connName,
    db: row.db,
    createdAt: row.createdAt,
    createdAtIso: new Date(row.createdAt).toISOString(),
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}

/**
 * The parts of a task row a file carries, so this module need not know the
 * centre that draws them: the grid hands over its rows as they read on screen.
 */
export interface ExportableTask {
  id: string;
  kind: string;
  status: string;
  /** The state already worded, which a plan and a job do differently. */
  label: string;
  title: string;
  /** Where the work left and where it went, each already worded. */
  from: string;
  to: string | null;
  total: number;
  done: number;
  startedAt: number | null;
  finishedAt: number | null;
}

/** Localised column names and labels, resolved by the caller. */
export interface TaskExportLabels {
  header: string[];
  kind: (kind: string) => string;
}

/**
 * The task grid's columns in the grid's order. A place becomes two cells — where
 * the work left and where it went — because a spreadsheet sorts a column rather
 * than an arrow between two names; progress stays a number, so a column of them
 * can be read at a glance; and an end that has not come is an empty cell.
 */
export function taskSheetRows(
  tasks: ExportableTask[],
  labels: TaskExportLabels,
): (string | number)[][] {
  return tasks.map((task) => [
    labels.kind(task.kind),
    task.label,
    task.title,
    task.from,
    task.to ?? '',
    task.total > 0 ? migratePercent(task.done, task.total) : '',
    task.startedAt === null ? '' : formatExportTime(task.startedAt),
    task.finishedAt === null ? '' : formatExportTime(task.finishedAt),
  ]);
}

/**
 * The same rows as data: raw kind and status tokens instead of translated
 * labels, null for an end that has not come, and an ISO stamp beside the epoch
 * one so a file read in another country means what it says.
 */
export function tasksJson(tasks: ExportableTask[]): string {
  const records = tasks.map((task) => ({
    id: task.id,
    kind: task.kind,
    status: task.status,
    title: task.title,
    source: task.from,
    target: task.to,
    total: task.total,
    done: task.done,
    startedAt: task.startedAt,
    startedAtIso: isoOf(task.startedAt),
    finishedAt: task.finishedAt,
    finishedAtIso: isoOf(task.finishedAt),
  }));
  return `${JSON.stringify(records, null, 2)}\n`;
}

function isoOf(timestamp: number | null): string | null {
  return timestamp === null ? null : new Date(timestamp).toISOString();
}

/**
 * `rediscat-slowlog-Production-2026-10-21-142203.xlsx`: what it is, which
 * connection it came from when that is known, and the moment it was written.
 * The clock keeps two exports of one view on one day from overwriting each
 * other; without a connection name the file simply has one fewer segment.
 */
export function exportFileName(
  timestamp: number,
  extension: string,
  subject: string = 'history',
  connectionName?: string | null,
): string {
  const day = toDateTimeInput(timestamp).slice(0, 10);
  const clock = formatExportTime(timestamp).slice(11).replace(/:/g, '');
  const safeName = connectionName ? fileSafeName(connectionName) : '';
  const connection = safeName ? `-${safeName}` : '';
  return `rediscat-${subject}${connection}-${day}-${clock}.${extension}`;
}

/**
 * A connection's own name, stripped of what a file name cannot carry. Unicode
 * letters stay: a lowercase slug would erase a Chinese name altogether.
 */
export function fileSafeName(value: string): string {
  return value.replace(/[/\\:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

/**
 * The save panel answers with a whole path and a toast has room for the last
 * part of it, which is the part the user just typed or accepted.
 */
export function baseName(path: string): string {
  const segments = path.split(/[/\\]/);
  return segments[segments.length - 1] || path;
}

/**
 * Put a file name back under the folder the picker answered with, keeping the
 * separator that path came with rather than assuming the platform's own.
 */
export function joinFolder(folder: string, name: string): string {
  const separator = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return folder.endsWith(separator) ? `${folder}${name}` : `${folder}${separator}${name}`;
}

/** `2026-10-21 14:22:03` in local time, fixed-width so a sheet can sort it. */
export function formatExportTime(timestamp: number): string {
  const date = new Date(timestamp);
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
  return `${day} ${clock}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}
