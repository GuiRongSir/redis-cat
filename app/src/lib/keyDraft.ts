/**
 * The create-key dialog's working model: what one row of a draft holds, when a
 * draft may be written, and how a picked file becomes rows.
 *
 * The seven types a person can create address their content differently — a
 * string and a JSON document are one blob of text, a hash and a zset pair two
 * inputs per row, a stream adds an id to that pair, and a list or a set is a
 * single input repeated. The dialog draws one grid from that model instead of
 * seven branches, and the checks below keep the grid honest before a single
 * command leaves the app.
 */

import type { ValueWriteOp } from './types';

/** The types the dialog can create, in the order its dropdown lists them. */
export const DRAFT_KEY_TYPES = ['string', 'hash', 'list', 'set', 'zset', 'stream', 'json'] as const;

export type DraftKeyType = (typeof DRAFT_KEY_TYPES)[number];

/** One input of a row, in the order the grid draws it. */
export type RowField = 'id' | 'field' | 'value' | 'score';

/** Message key naming an input, so the grid's labels stay in the locale files. */
export type FieldLabelKey = 'value.streamId' | 'value.field' | 'value.value' | 'value.member' | 'value.score';

/** A row as the grid holds it: every input as text, exactly as it was typed. */
export type DraftRow = Partial<Record<RowField, string>>;

/** Which inputs a type's rows carry. */
export interface DraftShape {
  /** `text` is one text area; `rows` is the repeatable row grid. */
  layout: 'text' | 'rows';
  fields: RowField[];
  /** Whether the draft must hold at least one row: Redis has no empty key. */
  requiresRows: boolean;
}

/** Name of a row type as the dropdown and the history show it. */
const TYPE_LABELS: Record<DraftKeyType, string> = {
  string: 'STRING',
  hash: 'HASH',
  list: 'LIST',
  set: 'SET',
  zset: 'ZSET',
  stream: 'STREAM',
  json: 'JSON',
};

/** Message keys naming each input. */
const FIELD_LABELS: Record<RowField, FieldLabelKey> = {
  id: 'value.streamId',
  field: 'value.field',
  value: 'value.value',
  score: 'value.score',
};

/** A set and a zset address their payload by name, so they call it a member. */
const MEMBER_VALUE_TYPES: DraftKeyType[] = ['set', 'zset'];

export function isDraftKeyType(value: string): value is DraftKeyType {
  return (DRAFT_KEY_TYPES as readonly string[]).includes(value);
}

export function draftTypeLabel(type: DraftKeyType): string {
  return TYPE_LABELS[type];
}

export function draftFieldsOf(type: DraftKeyType): DraftShape['fields'] {
  switch (type) {
    case 'hash':
      return ['field', 'value'];
    case 'zset':
      return ['value', 'score'];
    case 'stream':
      return ['id', 'field', 'value'];
    case 'list':
    case 'set':
      return ['value'];
    case 'string':
    case 'json':
      return [];
  }
}

export function draftShapeOf(type: DraftKeyType): DraftShape {
  const fields = draftFieldsOf(type);
  return {
    layout: fields.length === 0 ? 'text' : 'rows',
    fields,
    requiresRows: fields.length > 0,
  };
}

export function draftFieldLabelKey(field: RowField): FieldLabelKey {
  return FIELD_LABELS[field];
}

/** Message key naming a row's payload input. */
export function draftValueLabelKey(type: DraftKeyType): FieldLabelKey {
  return MEMBER_VALUE_TYPES.includes(type) ? 'value.member' : 'value.value';
}

/**
 * One blank row, with the inputs a fresh line only ever starts at a default:
 * a stream's id as `*` the way `XADD` wants it, a zset's score at `0` so an
 * unweighted member can be added as-is.
 */
export function emptyRow(type: DraftKeyType): DraftRow {
  const row: DraftRow = {};
  for (const field of draftFieldsOf(type)) {
    row[field] = field === 'id' ? '*' : field === 'score' ? '0' : '';
  }
  return row;
}

/** A draft as the dialog's state, before any of it is judged. */
export interface KeyDraft {
  type: DraftKeyType;
  name: string;
  db: number;
  /** Text of the TTL input; blank or `0` means the key never expires. */
  ttl: string;
  /** The text area's content, for a string or a JSON document. */
  text: string;
  rows: DraftRow[];
}

/** Why a draft cannot be written yet, as a message key. */
export type DraftErrorKey =
  | 'keyspace.newKeyNameRequired'
  | 'keyspace.newKeyValueRequired'
  | 'keyspace.newKeyFieldRequired'
  | 'keyspace.newKeyScoreRequired'
  | 'keyspace.newKeyJsonInvalid'
  | 'keyspace.newKeyTooManyRows';

/** Past this many rows the create would be a hundred separate round trips. */
export const MAX_DRAFT_ROWS = 500;

/** Rows that hold anything at all; the grid keeps blank lines to type into. */
export function usedRows(rows: DraftRow[]): DraftRow[] {
  return rows.filter((row) => Object.values(row).some((cell) => (cell ?? '').trim() !== ''));
}

/** Milliseconds from a TTL typed in seconds; null is "never expire". */
export function draftTtlMs(ttl: string): number | null {
  const seconds = Number.parseFloat(ttl);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  return Math.round(seconds * 1000);
}

/**
 * Judge a draft: the first reason it cannot be written, or null once it can.
 *
 * The checks run in the order the dialog shows its fields, so the message names
 * what the person has not filled in yet instead of everything at once. A JSON
 * document is checked against the parser rather than left for the server to
 * refuse, which would only answer with a position in a string nobody typed.
 */
export function validateDraft(draft: KeyDraft): DraftErrorKey | null {
  if (draft.name.trim() === '') {
    return 'keyspace.newKeyNameRequired';
  }
  const shape = draftShapeOf(draft.type);

  if (shape.layout === 'text') {
    if (draft.text.trim() === '') {
      return 'keyspace.newKeyValueRequired';
    }
    if (draft.type === 'json') {
      try {
        JSON.parse(draft.text);
      } catch {
        return 'keyspace.newKeyJsonInvalid';
      }
    }
    return null;
  }

  const rows = usedRows(draft.rows);
  if (rows.length === 0) {
    return 'keyspace.newKeyValueRequired';
  }
  if (rows.length > MAX_DRAFT_ROWS) {
    return 'keyspace.newKeyTooManyRows';
  }

  for (const row of rows) {
    for (const field of shape.fields) {
      const cell = (row[field] ?? '').trim();
      if (field === 'score') {
        if (!Number.isFinite(Number.parseFloat(cell))) {
          return 'keyspace.newKeyScoreRequired';
        }
      } else if (cell === '') {
        // A stream's id is the one input a blank line may skip: leaving it out
        // asks the server to assign one.
        if (field === 'id') {
          continue;
        }
        return field === 'field' ? 'keyspace.newKeyFieldRequired' : 'keyspace.newKeyValueRequired';
      }
    }
  }
  return null;
}

/**
 * The commands a valid draft turns into, in the order they must be sent.
 *
 * A collection is one command per row — Redis has no create-with-members
 * command — so these run in sequence and are not atomic. The TTL rides along
 * with the two single-blob writes and comes back separately for the collection
 * types, whose first write is what brings the key into existence.
 */
export function draftOps(draft: KeyDraft): { ops: ValueWriteOp[]; ttlMs: number | null } {
  const key = draft.name.trim();
  const ttlMs = draftTtlMs(draft.ttl);

  if (draft.type === 'string') {
    return { ops: [{ kind: 'setString', key, data: draft.text, ttlMs }], ttlMs: null };
  }
  if (draft.type === 'json') {
    return { ops: [{ kind: 'jsonSet', key, data: draft.text, ttlMs }], ttlMs: null };
  }

  const ops: ValueWriteOp[] = [];
  for (const row of usedRows(draft.rows)) {
    const value = (row.value ?? '').trim();
    switch (draft.type) {
      case 'hash':
        ops.push({ kind: 'hashSet', key, field: (row.field ?? '').trim(), value });
        break;
      case 'list':
        ops.push({ kind: 'listPush', key, value });
        break;
      case 'set':
        ops.push({ kind: 'setAdd', key, member: value });
        break;
      case 'zset':
        ops.push({ kind: 'zsetAdd', key, member: value, score: Number.parseFloat(row.score ?? '') });
        break;
      case 'stream':
        ops.push({
          kind: 'streamAdd',
          key,
          id: (row.id ?? '').trim() || '*',
          fields: [{ field: (row.field ?? '').trim(), value }],
          maxLen: null,
        });
        break;
      default:
        break;
    }
  }

  // A set holds a name once, so repeating one would only send commands that do
  // nothing and still cost a round trip each.
  if (draft.type === 'set') {
    const seen = new Set<string>();
    return {
      ops: ops.filter((op) => op.kind === 'setAdd' && !seen.has(op.member) && seen.add(op.member)),
      ttlMs,
    };
  }
  return { ops, ttlMs };
}

/** What a picked file became: text for a blob type, rows for a collection. */
export interface ImportedContent {
  text?: string;
  rows?: DraftRow[];
}

/**
 * What a picked file became, before it is projected onto a key type.
 *
 * The three kinds keep the file's own structure: an object is one bag of named
 * values, an array is a list of payloads, and a table is a list of records each
 * holding named values (NDJSON lines, CSV rows). Collapsing them into one shape
 * too early is what loses the difference between a list of objects — where each
 * object is an element — and a table — where each object is a row.
 */
type ImportShape =
  | { kind: 'object'; entries: [string, string][] }
  | { kind: 'array'; items: unknown[] }
  | { kind: 'table'; rows: [string, string][][] };

/**
 * Turn a picked file into the text or rows a draft needs.
 *
 * `null` means nothing usable came out, so the dialog can say the file did not
 * fit instead of creating a key from half a parse. The extension is never
 * consulted: the content decides, and people rename files constantly.
 */
export function parseImportedContent(type: DraftKeyType, content: string): ImportedContent | null {
  const trimmed = content.trim();
  if (trimmed === '') {
    return null;
  }

  if (type === 'string' || type === 'json') {
    if (type === 'json') {
      try {
        JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
    return { text: trimmed };
  }

  const shape = readShape(trimmed);
  if (shape === null) {
    return null;
  }
  const rows = shapeToRows(type, shape).slice(0, MAX_DRAFT_ROWS);
  return rows.length > 0 ? { rows } : null;
}

/**
 * Read the file as NDJSON, then JSON, then CSV — in that order.
 *
 * NDJSON is tried first because a file of one object per line is also valid
 * JSON when those lines happen to be single-entry objects, and its lines are
 * meant to be separate records. A file that merely looks structured but does
 * not parse is refused outright rather than handed to CSV, which would invent
 * rows out of the damage.
 */
function readShape(trimmed: string): ImportShape | null {
  const lines = trimmed.split('\n').filter((line) => line.trim() !== '');
  if (lines.length > 1 && lines.every((line) => line.trimStart().startsWith('{'))) {
    return shapeOfNdjson(lines);
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (isRecord(parsed)) {
      return { kind: 'object', entries: toEntries(parsed) };
    }
    if (Array.isArray(parsed)) {
      return { kind: 'array', items: parsed };
    }
    return null;
  }
  return shapeOfCsv(trimmed);
}

function shapeOfNdjson(lines: string[]): ImportShape | null {
  const rows: [string, string][][] = [];
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return null;
    }
    if (!isRecord(parsed)) {
      return null;
    }
    rows.push(toEntries(parsed));
    if (rows.length >= MAX_DRAFT_ROWS) {
      break;
    }
  }
  return rows.length > 0 ? { kind: 'table', rows } : null;
}

/**
 * CSV: the first line names the columns and is not itself a record.
 *
 * A two-column table is the usual `[name, value]` export, so its two cells are
 * paired straight up — that serves a hash's fields, a stream's field/value rows
 * and a zset's member/score pair alike. Wider rows fall back to their headers as
 * field names, and a single column is a plain list of payloads.
 */
function shapeOfCsv(trimmed: string): ImportShape | null {
  const table = parseCsvTable(trimmed);
  if (table.length < 2) {
    return null;
  }
  const [head, ...rawBody] = table;
  // Unquoted padding is not part of a value, so every cell is trimmed; a quoted
  // cell keeps whatever the writer wrapped in quotes.
  const body = rawBody.map((cells) => cells.map((cell) => cell.trim()));
  const columns = head.map((name) => name.trim().toLowerCase());
  if (columns.length === 1) {
    return { kind: 'array', items: body.map((cells) => cells[0] ?? '') };
  }
  const rows = body.map((cells) =>
    cells.length === 2
      ? ([[cells[0], cells[1]]] as [string, string][])
      : cells.map((cell, index) => [columns[index] ?? `column_${index + 1}`, cell] as [string, string]),
  );
  return rows.length > 0 ? { kind: 'table', rows } : null;
}

/** One pair per entry, nested values kept as the JSON text they came in. */
function toEntries(record: Record<string, unknown>): [string, string][] {
  return Object.entries(record).map(([key, value]) => [key, stringifyItem(value)] as [string, string]);
}

/** A `{ member, score }` element as one row, or null when it is not that shape. */
function memberScoreOf(item: unknown): { value: string; score: string } | null {
  if (!isRecord(item) || !('member' in item) || !('score' in item)) {
    return null;
  }
  return { value: stringifyItem(item.member), score: stringifyItem(item.score) };
}

/** Project a parsed shape onto the grid of one key type. */
function shapeToRows(type: DraftKeyType, shape: ImportShape): DraftRow[] {
  if (shape.kind === 'array') {
    return arrayRows(type, shape.items);
  }
  // A single object is one record; a table is many. Both are named values, so
  // they are flattened to one entry per row and read the same way.
  const entries = (shape.kind === 'object' ? [shape.entries] : shape.rows).flat();
  switch (type) {
    case 'hash':
      return entries.map(([field, value]) => ({ field, value }));
    case 'stream':
      return entries.map(([field, value]) => ({ id: '*', field, value }));
    case 'zset':
      return entries.map(([member, score]) => {
        const weight = Number.parseFloat(score);
        return { value: member, score: Number.isFinite(weight) ? String(weight) : '' };
      });
    case 'list':
    case 'set':
      // A named file has no payload to speak of for these, so its names are
      // what goes in as elements.
      return entries.map(([name]) => ({ value: name }));
    default:
      return [];
  }
}

/** Read a JSON array (or a single-column list) as rows of one type. */
function arrayRows(type: DraftKeyType, items: unknown[]): DraftRow[] {
  switch (type) {
    case 'list':
    case 'set':
      return items.map((item) => ({ value: stringifyItem(item) }));
    case 'zset':
      return items.map((item) => {
        const scored = memberScoreOf(item);
        // A plain element names no weight, so it starts at zero to adjust.
        return scored ? { value: scored.value, score: scored.score } : { value: stringifyItem(item), score: '0' };
      });
    case 'hash':
    case 'stream': {
      if (items.length === 0 || !items.every((item) => isRecord(item))) {
        return [];
      }
      const rows = items.flatMap((item) => toEntries(item as Record<string, unknown>));
      return type === 'hash'
        ? rows.map(([field, value]) => ({ field, value }))
        : rows.map(([field, value]) => ({ id: '*', field, value }));
    }
    default:
      return [];
  }
}

/** Split CSV text into cells, honouring quotes and doubled-up escapes. */
function parseCsvTable(text: string): string[][] {
  const table: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n') {
      row.push(cell.replace(/\r$/, ''));
      table.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  row.push(cell);
  table.push(row);
  return table.filter((cells) => cells.some((value) => value.trim() !== ''));
}

/** Nested objects and arrays stay the JSON text they came in as. */
function stringifyItem(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
