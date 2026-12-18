/**
 * Decode pipeline: given a `ValuePage` and a decoder id, extract the raw base64
 * payloads, call the backend's `codec_decode_many` once, and return decoded text
 * positionally aligned with the original page items.
 *
 * When the decoder is `none` (or absent), the function returns `null` so callers
 * can skip the IPC round-trip entirely and display the server's text directly.
 *
 * `cellDisplay` closes the pipeline for the collection grids: raw bytes →
 * decoder → text → viewer, one cell at a time. `decodeValue` runs the same
 * pipeline for the single row a detail pane is editing, which decodes under a
 * choice of its own rather than under the panel's.
 */

import { api } from './ipc';
import { formatForViewer, type ViewerFormat } from './viewer';
import type { CustomDecoder, ValuePage } from './types';

export interface DecodedResult {
  /** One decoded text per page item, in order. */
  texts: string[];
  /** Error message per item; null when that item decoded successfully. */
  errors: (string | null)[];
}

/**
 * Extract the base64 payloads from a ValuePage that the decoder should process.
 * Returns null for kinds that don't participate in the decode pipeline (bitmap,
 * hll, json, binary, empty).
 */
export function rawSamples(page: ValuePage): string[] | null {
  switch (page.kind) {
    case 'string':
      return [page.dataB64];
    case 'list':
    case 'set':
      return page.itemsB64;
    case 'hash':
      return page.items.map((e) => e.valueB64 ?? '');
    case 'zset':
      return page.items.map((e) => e.memberB64 ?? '');
    case 'stream':
      return page.entries.flatMap((entry) => entry.fields.map((f) => f.valueB64 ?? ''));
    default:
      return null;
  }
}

/** Split base64 into the bytes it holds. */
function b64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** Convert a base64 string to a UTF-8 text string. */
function b64ToText(b64: string): string {
  return new TextDecoder().decode(b64ToBytes(b64));
}

/**
 * Whether stored bytes have no text form. The backend gives a payload's text as
 * UTF-8 where it can and as bare hex where it cannot, so the hex rendering is
 * what the pane would edit — and writing that back literally would replace the
 * bytes with the characters spelling them. Anything the pane decodes into text
 * is editable again, which is why this only answers for the bytes themselves.
 */
export function isBinaryPayload(b64: string | null | undefined): boolean {
  if (!b64) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b64ToBytes(b64));
    return false;
  } catch {
    return true;
  }
}

/**
 * Decode a page's raw bytes through the backend. Returns null when the decoder
 * is `none`/undefined (caller should display the original text), or when the
 * page kind doesn't support decoding.
 */
export async function decodePage(
  page: ValuePage,
  decoderId: string | undefined,
): Promise<DecodedResult | null> {
  const itemsB64 = rawSamples(page);
  if (!itemsB64 || itemsB64.length === 0) return null;
  return decodeB64(decoderId, itemsB64);
}

/**
 * Decode one stored payload on its own — what the row detail does while the
 * page it came from is decoded by the panel's own decoder. Same backend call and
 * same per-item answer, so a row reads identically in the pane and in its cell.
 */
export function decodeValue(
  decoderId: string | undefined,
  b64: string | null | undefined,
): Promise<DecodedResult | null> {
  return decodeB64(decoderId, b64 ? [b64] : []);
}

/**
 * The shared half of both: one `codec_decode_many` round trip, results kept in
 * the order they were sent. Nothing is sent for `none`, which costs the round
 * trip the panel would otherwise pay on every keystroke-free render.
 */
async function decodeB64(
  decoderId: string | undefined,
  itemsB64: string[],
): Promise<DecodedResult | null> {
  if (!decoderId || decoderId === 'none') return null;
  if (itemsB64.length === 0) return null;

  const response = await api.codecDecodeMany(decoderId, itemsB64);

  const texts: string[] = [];
  const errors: (string | null)[] = [];

  for (const item of response.results) {
    if (item.ok && item.decodedB64) {
      texts.push(b64ToText(item.decodedB64));
      errors.push(null);
    } else {
      texts.push('');
      errors.push(item.error ?? 'decode failed');
    }
  }

  return { texts, errors };
}

/**
 * Return a display-friendly representation for one decoded item: its text if
 * decode succeeded, or a fallback original string if it didn't. An index the
 * result never covered counts as a failure — the page and the payloads are
 * supposed to be positionally aligned, and the stored text beats handing
 * `undefined` on to whatever formats the cell.
 */
export function decodedOrFallback(
  result: DecodedResult | null,
  index: number,
  original: string,
): string {
  if (!result) return original;
  const text = result.texts[index];
  return result.errors[index] || text === undefined ? original : text;
}

/**
 * What one cell of a collection grid shows: the row's decoded text where the
 * decoder produced one, its stored text everywhere else, and the viewer having
 * the last word in every case.
 *
 * Letting the viewer ride on a successful decode instead would leave it dead for
 * the rows a decoder rejects — a plaintext JSON member sitting among base64 ones
 * — and for the whole collection whenever no decoder is picked at all, which is
 * the common case. The two choices are orthogonal, so they are applied here one
 * after the other rather than one standing in for the other.
 */
export function cellDisplay(
  result: DecodedResult | null,
  index: number,
  original: string,
  viewer: ViewerFormat,
): string {
  return formatForViewer(decodedOrFallback(result, index, original), viewer);
}

/**
 * Built-in decoders that run backwards: base64 and the four compressors. The
 * two serialisers decode into a re-serialised JSON view that no encoder can
 * turn back into struct bytes.
 */
const ENCODABLE = new Set(['none', 'base64', 'gzip', 'deflate', 'zstd', 'lz4', 'brotli']);

/**
 * Whether a decoder can pack edited text back into the form the key stores. A
 * custom decoder only qualifies when it names an encode program — the same row
 * carries both directions, and one that only decodes stays read-only.
 */
export function isEncodableDecoder(decoderId: string, custom: CustomDecoder[]): boolean {
  if (ENCODABLE.has(decoderId)) return true;
  return custom.some((decoder) => decoder.id === decoderId && decoder.encodePath.trim() !== '');
}

/**
 * Encode edited text through the decoder's inverse, answering base64 — the form
 * `ValueWriteOp::SetBinary` takes. Throws the backend's `IpcError` when the
 * decoder has no encoder or the encoder rejects the text.
 */
export function encodeText(decoderId: string, text: string): Promise<string> {
  return api.codecEncode(decoderId, text);
}
