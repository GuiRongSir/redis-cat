/** Entries per stream window. Keep in step with `PAGE` in redis-core/value.rs. */
export const STREAM_PAGE_SIZE = 200;

const pad = (value: number, width: number) => String(value).padStart(width, '0');

/**
 * A Redis stream ID is `<milliseconds>-<sequence>`. Read the first part as a
 * clock and write it in the reader's local time, to milliseconds — the form the
 * ID itself encodes. Unparsable IDs stay blank; the raw ID is always shown
 * beside the reading.
 */
export function formatStreamTime(id: string): string {
  const ms = Number(id.split('-', 1)[0]);
  if (!Number.isFinite(ms) || ms < 0) {
    return '';
  }
  const date = new Date(ms);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1, 2)}-${pad(date.getDate(), 2)} ` +
    `${pad(date.getHours(), 2)}:${pad(date.getMinutes(), 2)}:${pad(date.getSeconds(), 2)}.` +
    pad(date.getMilliseconds(), 3)
  );
}

/**
 * A stream entry's fields as one JSON object string. The object is built by
 * hand so repeated field names survive — Redis allows them, `Object.fromEntries`
 * would keep only the last. Values come from the decoded page, so the string is
 * also what "copy value" should put on the clipboard.
 */
export function streamFieldsJson(fields: readonly { field: string; value: string }[]): string {
  const pairs = fields.map(
    ({ field, value }) => `${JSON.stringify(field)}:${JSON.stringify(value)}`,
  );
  return `{${pairs.join(',')}}`;
}

/** The same object, indented for a read-only detail pane. */
export function streamFieldsPrettyJson(fields: readonly { field: string; value: string }[]): string {
  if (fields.length === 0) {
    return '{}';
  }
  const body = fields
    .map(
      ({ field, value }) =>
        `  ${JSON.stringify(field)}: ${JSON.stringify(value)}`,
    )
    .join(',\n');
  return `{\n${body}\n}`;
}

/**
 * A fixed-width string that sorts in ID order. Keeping it a string matters:
 * a millisecond clock times a sequence no longer fits in a safe integer.
 */
export function streamIdKey(id: string): string {
  const [msPart, seqPart = '0'] = id.split('-');
  const ms = Number(msPart);
  const seq = Number(seqPart);
  if (!Number.isFinite(ms) || ms < 0) {
    return '';
  }
  const millis = ms.toString().padStart(15, '0');
  const sequence = (Number.isFinite(seq) && seq >= 0 ? seq : 0).toString().padStart(10, '0');
  return `${millis}-${sequence}`;
}
