import type { StreamEntry, ValueEnvelope } from './types';

/** Single-quote for a POSIX shell, closing and reopening around a literal `'`. */
function quoteText(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The raw bytes behind a base64 field, one byte per code point 0..255. */
function bytesOf(base64: string): Uint8Array {
  const binary = atob(base64);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** ANSI-C quoting, so Redis receives the original bytes even when binary. */
function quoteBytes(base64: string): string {
  const bytes = [...bytesOf(base64)];
  if (bytes.every((byte) => byte >= 0x20 && byte <= 0x7e)) {
    return quoteText(bytes.map((byte) => String.fromCharCode(byte)).join(''));
  }
  const body = bytes
    .map((byte) => {
      if (byte === 0x27) return "\\'";
      if (byte === 0x5c) return '\\\\';
      if (byte >= 0x20 && byte <= 0x7e) return String.fromCharCode(byte);
      return `\\x${byte.toString(16).padStart(2, '0')}`;
    })
    .join('');
  return `$'${body}'`;
}

/** Prefer raw bytes when the reader kept them; otherwise quote the text. */
function arg(text: string, base64?: string | null): string {
  return base64 ? quoteBytes(base64) : quoteText(text);
}

/**
 * A shell-ready write command for the value the inspector is showing.
 *
 * The line is deliberately bare — no `redis-cli`, host, port or database — so
 * it can be pasted into whichever client the reader already has open. A string
 * becomes `SET`; other types get their own write command. Null means the type
 * cannot be rebuilt from the page (an HLL only carries a count), and the caller
 * says so instead of copying a command that would lose data.
 */
export function redisWriteCommand(envelope: ValueEnvelope): string | null {
  const key = quoteText(envelope.key);
  const page = envelope.page;
  switch (page.kind) {
    case 'string':
      return `SET ${key} ${arg(page.data, page.dataB64)}`;
    case 'binary':
      return `SET ${key} ${quoteBytes(page.dataB64)}`;
    case 'bitmap':
      return `SET ${key} ${quoteBytes(page.dataB64)}`;
    case 'json':
      return `JSON.SET ${key} ${quoteText(page.path || '.')} ${quoteText(page.raw)}`;
    case 'empty':
      return `DEL ${key}`;
    case 'hash': {
      if (page.items.length === 0) return `DEL ${key}`;
      const pairs = page.items.flatMap((row) => [quoteText(row.field), arg(row.value, row.valueB64)]);
      return `HSET ${key} ${pairs.join(' ')}`;
    }
    case 'list': {
      if (page.items.length === 0) return `DEL ${key}`;
      const items = page.items.map((item, index) => arg(item, page.itemsB64[index]));
      return `RPUSH ${key} ${items.join(' ')}`;
    }
    case 'set': {
      if (page.items.length === 0) return `DEL ${key}`;
      const items = page.items.map((item, index) => arg(item, page.itemsB64[index]));
      return `SADD ${key} ${items.join(' ')}`;
    }
    case 'zset': {
      if (page.items.length === 0) return `DEL ${key}`;
      const items = page.items.flatMap((row) => [
        String(row.score),
        arg(row.member, row.memberB64),
      ]);
      return `ZADD ${key} ${items.join(' ')}`;
    }
    case 'stream': {
      if (page.entries.length === 0) return `DEL ${key}`;
      return page.entries
        .map((entry) => {
          const fields = entry.fields.flatMap((row) => [
            quoteText(row.field),
            arg(row.value, row.valueB64),
          ]);
          return `XADD ${key} ${quoteText(entry.id)} ${fields.join(' ')}`;
        })
        .join('\n');
    }
    case 'hll':
      return null;
  }
}

/** The `XADD` line that rebuilds one stream entry at its original ID. */
export function redisStreamEntryCommand(key: string, entry: StreamEntry): string {
  const fields = entry.fields.flatMap((row) => [quoteText(row.field), arg(row.value, row.valueB64)]);
  return `XADD ${quoteText(key)} ${quoteText(entry.id)} ${fields.join(' ')}`;
}

/** One row of a value grid, in the shape a single-row write command needs. */
export type RowCommand =
  | { kind: 'hash'; key: string; field: string; value: string; valueB64?: string | null }
  | { kind: 'list'; key: string; index: number; value: string; valueB64?: string | null }
  | { kind: 'set'; key: string; member: string; memberB64?: string | null }
  | { kind: 'zset'; key: string; score: number; member: string; memberB64?: string | null };

/**
 * A shell-ready command that writes just one row. `LSET` for a list replaces
 * the element at its absolute index; the other types name the one member or
 * field they touch.
 */
export function redisRowCommand(row: RowCommand): string {
  const key = quoteText(row.key);
  switch (row.kind) {
    case 'hash':
      return `HSET ${key} ${quoteText(row.field)} ${arg(row.value, row.valueB64)}`;
    case 'list':
      return `LSET ${key} ${row.index} ${arg(row.value, row.valueB64)}`;
    case 'set':
      return `SADD ${key} ${arg(row.member, row.memberB64)}`;
    case 'zset':
      return `ZADD ${key} ${String(row.score)} ${arg(row.member, row.memberB64)}`;
  }
}
