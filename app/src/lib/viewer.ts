/**
 * Viewer formatting: apply display transformations to decoded text.
 *
 * These formats are orthogonal to the decoder layer — the decoder turns raw
 * bytes into readable text, and the viewer re-formats that text for a specific
 * presentation (pretty-printed JSON, hex dump, binary digits, etc.).
 *
 * YAML and XML pass through unchanged here; Monaco integration in batch 5 adds
 * syntax highlighting for those.
 */

export type ViewerFormat =
  | 'raw'
  | 'json'
  | 'unicodeJson'
  | 'yaml'
  | 'xml'
  | 'hex'
  | 'binary'
  | 'bitset';

/** All formats offered in the viewer dropdown. */
export const VIEWER_FORMATS: ViewerFormat[] = [
  'raw',
  'json',
  'unicodeJson',
  'yaml',
  'xml',
  'hex',
  'binary',
  'bitset',
];

/**
 * Format a text for display according to the chosen viewer mode.
 * Returns the formatted string, or the original if formatting cannot apply
 * (e.g., text is not valid JSON when viewer is 'json').
 */
export function formatForViewer(text: string, format: ViewerFormat): string {
  switch (format) {
    case 'raw':
    case 'yaml':
    case 'xml':
      return text;
    case 'json':
      return tryPrettyJson(text, 'readable');
    case 'unicodeJson':
      return tryPrettyJson(text, 'verbatim');
    case 'hex':
      return toHexDump(text);
    case 'binary':
      return toBinary(text);
    case 'bitset':
      return toBitSet(text);
  }
}

/**
 * Code points that take no room on screen and hide text rather than shape it:
 * zero-width spaces, the bidi controls that can reorder a line behind the
 * reader's back, soft hyphens, word joiners and a byte-order mark caught
 * mid-value. They are escaped in the readable JSON view, because hidden text
 * is exactly what a reader came here to see. ZWJ and ZWNJ stay out of this
 * set: emoji families and Persian or Devanagari spelling need them, so an
 * escape there would break text that is perfectly innocent.
 */
const INVISIBLE =
  /[\u00ad\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/gu;
/** Tag characters ride above the BMP, and hide just as well. */
const TAGS = /[\u{e0000}-\u{e007f}]/gu;

/** Write an invisible code point as the escape a JSON reader would survive. */
function asEscape(ch: string): string {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp > 0xffff) {
    // Astral code points have no single `\uXXXX` form; the surrogate pair is
    // what JSON itself spells them with.
    const offset = cp - 0x10000;
    const high = 0xd800 + (offset >> 10);
    const low = 0xdc00 + (offset & 0x3ff);
    return `\\u${high.toString(16)}\\u${low.toString(16)}`;
  }
  return `\\u${cp.toString(16).padStart(4, '0')}`;
}

/**
 * How the JSON view treats what it prints. `readable` leaves every visible
 * character as itself — 中文 reads as 中文 rather than as a page of code points
 * — and escapes only the characters that would otherwise be invisible.
 * `verbatim` hands the text back exactly as `JSON.stringify` writes it, for a
 * reader who wants the payload without even that much help.
 */
type JsonFlavor = 'readable' | 'verbatim';

function tryPrettyJson(text: string, flavor: JsonFlavor): string {
  try {
    const out = JSON.stringify(JSON.parse(text), null, 2);
    if (flavor === 'verbatim') {
      return out;
    }
    return out.replace(INVISIBLE, asEscape).replace(TAGS, asEscape);
  } catch {
    return text;
  }
}

/** Convert text bytes to a hex dump (16 bytes per line, with offsets). */
function toHexDump(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const offset = i.toString(16).padStart(8, '0');
    const hex: string[] = [];
    for (let j = 0; j < 16; j += 1) {
      hex.push(j < bytes.length - i ? bytes[i + j].toString(16).padStart(2, '0') : '  ');
      if (j === 7) hex.push(' ');
    }
    lines.push(`${offset}  ${hex.join(' ')}`);
  }
  return lines.join('\n') || '';
}

/** Convert text bytes to binary (8-bit groups, 8 bytes per line). */
function toBinary(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 8) {
    const group: string[] = [];
    for (let j = 0; j < 8 && i + j < bytes.length; j += 1) {
      group.push(bytes[i + j].toString(2).padStart(8, '0'));
    }
    lines.push(group.join(' '));
  }
  return lines.join('\n') || '';
}

/** Represent text as a flat bit sequence (LSB first per byte). */
function toBitSet(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bits: string[] = [];
  for (const b of bytes) {
    for (let i = 7; i >= 0; i -= 1) {
      bits.push(String((b >> i) & 1));
    }
  }
  // Group by 8 bits separated by spaces.
  const groups: string[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    groups.push(bits.slice(i, i + 8).join(''));
  }
  return groups.join(' ') || '';
}
