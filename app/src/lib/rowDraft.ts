/**
 * What one row of a collection is made of, and when a rewrite of it may be
 * written back.
 *
 * The four kinds address their elements differently, which is the only reason
 * this lives outside the pane that draws it: a list entry is a position, a set
 * member is its own name, a zset member is a name plus a weight, and a hash
 * value hangs under a field that can be renamed. One editor serves all four, so
 * the differences are collected here rather than repeated in four branches.
 */

import { formatStreamTime, streamFieldsPrettyJson } from './stream';
import type { ValuePage, ValueWriteOp } from './types';

/** Key types whose rows can be opened one at a time. Stream rows are read-only. */
export type EditableRowKind = 'list' | 'set' | 'zset' | 'hash' | 'stream';

/** A row as the grid that produced it holds it. */
export interface RowSubject {
  kind: EditableRowKind;
  /** 1-based position, shown in the row column. */
  ordinal: number;
  /** The payload: the member, the field's value, the list entry. */
  value: string;
  /**
   * The stored bytes behind `value`, base64-encoded. The pane decodes them for
   * display and packs an edit back through the same decoder; they are also what
   * addresses a member that has no text form when it is renamed or removed.
   */
  valueB64?: string | null;
  /** Hash only — the name the value is stored under. */
  field?: string;
  /** Zset only — the ordering weight. */
  score?: number;
  /** Stream only — the entry ID and its clock reading, shown above the value. */
  streamId?: string;
  streamTime?: string;
}

/** The editor's working copy of a row. */
export interface RowDraft {
  value: string;
  /** Text of the companion input; unused where a row has none. */
  meta: string;
  /**
   * What the pane showed for this payload when it opened — the row's decoder and
   * viewer applied. An edit is measured against that rather than against the
   * stored text, because a viewer pretty-printing the same value is not an edit;
   * without a baseline the stored text is the baseline.
   */
  baseline?: string;
}

/** What the pane hands back when a row is saved. */
export interface RowEdit {
  /** The payload as text — what a history line names, and what is stored when
   *  the row holds text. */
  value: string;
  /** The payload packed back through the row's decoder, when one was on. Given,
   *  it is what lands in the key instead of `value`. */
  valueB64?: string;
  field?: string;
  score?: number;
}

/** Whether the row carries a companion input beside its payload. */
export function rowHasMeta(kind: EditableRowKind): boolean {
  return kind === 'hash' || kind === 'zset';
}

/** The companion a row starts out showing, in the form its input holds. */
export function rowMetaOf(row: RowSubject): string {
  if (row.kind === 'hash') {
    return row.field ?? '';
  }
  if (row.kind === 'zset') {
    return row.score == null ? '' : String(row.score);
  }
  return '';
}

/** Message key naming the payload: a set's and a zset's payload is a member. */
export function rowValueKey(kind: EditableRowKind): 'value.member' | 'value.value' {
  return kind === 'set' || kind === 'zset' ? 'value.member' : 'value.value';
}

/**
 * What identifies one payload: the bytes it is stored as when it carries any,
 * its text otherwise.
 *
 * A member the pane shows decoded has a text form the server has never seen, so
 * text cannot name it — neither the grid's row key nor a rename check may use
 * it. Bytes can, on both sides of an edit: what the row arrived as, and what the
 * edit was packed back into, are the same string whenever the stored payload is
 * unchanged. That is also why the row key survives a save: the grid re-reads the
 * collection, finds the rewritten member by the bytes it now holds, and the
 * selection lands on the row it was editing rather than dropping it. See
 * `writtenPayloadKey` for the bytes an edit ends up holding.
 */
export function payloadKey(payload: string, b64?: string | null): string {
  return b64 ?? payload;
}

/** The base64 of a text's UTF-8 bytes — how the page names it once stored. */
function textToB64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/**
 * What identifies the payload an edit leaves in the key.
 *
 * Packed through a decoder, an edit arrives as those packed bytes. Made with no
 * decoder on, it is stored as its own text, and the page hands it back keyed by
 * the base64 of its UTF-8 bytes rather than by the text. Following a selection
 * with the text itself would have the grid look for a row that nothing keys that
 * way, and the pane would close on a save that did rename nothing.
 */
export function writtenPayloadKey(text: string, textB64?: string | null): string {
  return textB64 ?? textToB64(text);
}

/** Message key naming the companion, or null where there is none. */
export function rowMetaKey(kind: EditableRowKind): 'value.field' | 'value.score' | null {
  if (kind === 'hash') {
    return 'value.field';
  }
  return kind === 'zset' ? 'value.score' : null;
}

export interface RowDraftState {
  /** Something differs from what is stored. */
  changed: boolean;
  /** The draft could not be written even if it were worth writing. */
  invalid: boolean;
}

/**
 * Compare a draft against its row and say whether it is worth writing and safe
 * to write.
 *
 * The payload is measured against the draft's baseline — the text the pane came
 * up with — because a decoded or reformatted payload differs from the stored
 * text without the user having touched either. A blank payload is only allowed
 * where it costs nothing to store one: a list accepts an empty entry, while an
 * empty set member or zset score is a name Redis would refuse. A hash field may
 * hold an empty value but never an empty name, since the name is what the value
 * is addressed by.
 *
 * Scores are compared as numbers, not as text: `1.50` is the weight the row
 * already holds, and treating it as an edit would offer a write that changes
 * nothing.
 */
export function evaluateRowDraft(row: RowSubject, draft: RowDraft): RowDraftState {
  const valueChanged = draft.value !== (draft.baseline ?? row.value);

  if (row.kind === 'hash') {
    return {
      changed: valueChanged || draft.meta !== rowMetaOf(row),
      invalid: draft.meta.trim() === '',
    };
  }

  if (row.kind === 'zset') {
    return {
      changed: valueChanged || Number.parseFloat(draft.meta) !== row.score,
      invalid: draft.value.trim() === '' || !Number.isFinite(Number.parseFloat(draft.meta)),
    };
  }

  if (row.kind === 'set') {
    return { changed: valueChanged, invalid: draft.value.trim() === '' };
  }

  return { changed: valueChanged, invalid: false };
}

/**
 * What addresses one payload: a list's absolute position, a member's bytes, a
 * hash field. The grid's row key and a row window's URL are the same string, so
 * a row picked out of one is a row the other can find.
 */
export function rowAddressOf(
  kind: EditableRowKind,
  at: { index: number; value: string; valueB64?: string | null; field?: string },
): string {
  if (kind === 'list') {
    return String(at.index);
  }
  if (kind === 'hash') {
    return at.field ?? '';
  }
  return payloadKey(at.value, at.valueB64);
}

/** One row of a fetched page, as a pane can open it. */
export interface PageRow {
  address: string;
  subject: RowSubject;
}

/**
 * A fetched window of a collection as editable rows, addressed the way the
 * grid keys them. A window that was opened for one row reads the page the row
 * sat on and looks it up here; every other page kind has no rows to edit.
 */
export function pageRowSubjects(page: ValuePage): PageRow[] {
  const kind = page.kind;
  if (kind === 'hash') {
    return page.items.map((entry, i) => ({
      address: entry.field,
      subject: {
        kind,
        ordinal: page.start + i + 1,
        value: entry.value,
        valueB64: entry.valueB64,
        field: entry.field,
      },
    }));
  }
  if (kind === 'zset') {
    return page.items.map((entry, i) => ({
      address: rowAddressOf(kind, {
        index: page.start + i,
        value: entry.member,
        valueB64: entry.memberB64,
      }),
      subject: {
        kind,
        ordinal: page.start + i + 1,
        value: entry.member,
        valueB64: entry.memberB64,
        score: entry.score,
      },
    }));
  }
  if (kind === 'list' || kind === 'set') {
    return page.items.map((value, i) => ({
      address: rowAddressOf(kind, { index: page.start + i, value, valueB64: page.itemsB64[i] }),
      subject: { kind, ordinal: page.start + i + 1, value, valueB64: page.itemsB64[i] },
    }));
  }
  if (kind === 'stream') {
    return page.entries.map((entry, i) => {
      const fields = entry.fields.map((field) => ({ field: field.field, value: field.value }));
      return {
        address: entry.id,
        subject: {
          kind,
          ordinal: i + 1,
          value: streamFieldsPrettyJson(fields),
          streamId: entry.id,
          streamTime: formatStreamTime(entry.id),
        },
      };
    });
  }
  return [];
}

/**
 * The commands that move a row to its edited form, or null where the edit asks
 * for nothing — a set member saved unchanged is not a write.
 *
 * A list rewrites in place (LSET); a set and a zset have no member-rename
 * command, so a rename is a remove and a re-add. The two go out as one batch:
 * separate writes would reload the window in between, and dropping the last
 * member empties the key in that gap — the pane the re-add was supposed to
 * close would be unmounted first. A hash field is the same story under HSET and
 * HDEL. Whether a member was renamed is decided on its bytes, since the pane's
 * text is a form the server has never seen (see `writtenPayloadKey`).
 */
export function rowWriteOps(row: RowSubject, key: string, next: RowEdit): ValueWriteOp[] | null {
  // A stream entry is immutable in Redis; its pane is for reading only.
  if (row.kind === 'stream') {
    return null;
  }
  if (row.kind === 'list') {
    return [
      { kind: 'listSet', key, index: row.ordinal - 1, value: next.value, valueB64: next.valueB64 },
    ];
  }
  if (row.kind === 'hash') {
    const field = next.field ?? row.field ?? '';
    const write: ValueWriteOp = {
      kind: 'hashSet',
      key,
      field,
      value: next.value,
      valueB64: next.valueB64,
    };
    return field === row.field ? [write] : [{ kind: 'hashDelete', key, field: row.field ?? '' }, write];
  }
  const moved = writtenPayloadKey(next.value, next.valueB64) !== payloadKey(row.value, row.valueB64);
  if (row.kind === 'set') {
    if (!moved) {
      return null;
    }
    return [
      { kind: 'setRemove', key, member: row.value, memberB64: row.valueB64 },
      { kind: 'setAdd', key, member: next.value, memberB64: next.valueB64 },
    ];
  }
  if (!moved) {
    return [
      { kind: 'zsetAdd', key, member: row.value, memberB64: row.valueB64, score: next.score ?? 0 },
    ];
  }
  return [
    { kind: 'zsetRemove', key, member: row.value, memberB64: row.valueB64 },
    { kind: 'zsetAdd', key, member: next.value, memberB64: next.valueB64, score: next.score ?? 0 },
  ];
}
