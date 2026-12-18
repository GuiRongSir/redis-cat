/**
 * What a payload most likely is, before the user says otherwise.
 *
 * A key with no remembered choice still has to open sensibly: first which
 * decoder the raw bytes announce (a gzip header, a base64 envelope), then which
 * viewer the resulting text suits (JSON, XML, a hex dump). Both are guesses —
 * the two dropdowns stay the authority, and any explicit choice outranks them.
 */

import type { ValuePage } from './types';
import type { ViewerFormat } from './viewer';

/** Control bytes, minus the whitespace a text payload may legitimately carry. */
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

/** Base64 as a whole payload: alphabet plus padding, nothing else. */
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decode a base64 payload into bytes; null when it is not base64 at all. */
function bytesOf(b64: string): Uint8Array | null {
  if (!b64) return null;
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return null;
  }
}

/** The text these bytes spell, when they are text and not a binary run. */
function textOf(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return CONTROLS.test(text) ? null : text;
  } catch {
    return null;
  }
}

/**
 * Container headers only a compressed or serialised payload starts with.
 *
 * Deliberately narrow: `0x78` alone is the letter `x`, so zlib also needs a
 * level byte a text file would not carry (`0x01`, `0x9c`, `0xda`), and `0x5e`
 * is left out because "x^…" is ordinary text.
 */
function headerDecoder(bytes: Uint8Array): string | null {
  const [first, second, third, fourth] = bytes;
  if (first === 0x1f && second === 0x8b) return 'gzip';
  if (first === 0x28 && second === 0xb5 && third === 0x2f && fourth === 0xfd) return 'zstd';
  if (first === 0x04 && second === 0x22 && third === 0x4d && fourth === 0x18) return 'lz4';
  if (first === 0x78 && (second === 0x01 || second === 0x9c || second === 0xda)) return 'deflate';
  // Pickle protocol 2–5 opens with PROTO; a msgpack map is 0x80–0x8f, so the
  // pickle check has to come first.
  if (first === 0x80 && second !== undefined && second >= 2 && second <= 5) return 'pickle';
  if ((first >= 0x80 && first <= 0x8f) || first === 0xde || first === 0xdf) return 'msgpack';
  return null;
}

/** The base64 text these bytes spell, when decoding them yields readable text. */
function base64Payload(bytes: Uint8Array): string | null {
  if (bytes.length < 8) return null;
  const text = textOf(bytes);
  if (text === null) return null;
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 8 || compact.length % 4 !== 0 || !BASE64_SHAPE.test(compact)) return null;
  const decoded = bytesOf(compact);
  return decoded !== null && textOf(decoded) !== null ? compact : null;
}

/**
 * The decoder a page's payloads announce, or null when they announce none or
 * disagree. A collection with one plain item stays plain: half-decoding a mixed
 * key would be worse than showing what Redis stored.
 */
export function sniffDecoder(samples: string[]): string | null {
  let agreed: string | null = null;
  let seen = 0;
  for (const sample of samples) {
    const bytes = bytesOf(sample);
    if (!bytes || bytes.length === 0) continue;
    const guess = headerDecoder(bytes) ?? (base64Payload(bytes) ? 'base64' : null);
    if (guess === null) return null;
    if (agreed !== null && agreed !== guess) return null;
    agreed = guess;
    seen += 1;
  }
  return seen > 0 ? agreed : null;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The viewer that suits a piece of text best. */
export function sniffViewer(text: string): ViewerFormat {
  const trimmed = text.trim();
  if (!trimmed) return 'raw';
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && isJson(trimmed)) return 'json';
  if (/^<\?xml|^<[A-Za-z][\w:.-]*(\s|\/?>)/.test(trimmed)) return 'xml';
  return CONTROLS.test(text) ? 'hex' : 'raw';
}

/** The text a page holds before any decoder runs, for viewer sniffing. */
export function pageTextSample(page: ValuePage): string {
  switch (page.kind) {
    case 'string':
      return page.data;
    case 'list':
    case 'set':
      return page.items[0] ?? '';
    case 'hash':
      return page.items[0]?.value ?? '';
    case 'zset':
      return page.items[0]?.member ?? '';
    case 'stream': {
      const entry = page.entries[0];
      return entry?.fields[0]?.value ?? '';
    }
    case 'json':
      return page.raw;
    default:
      return '';
  }
}
