import { describe, expect, it } from 'vitest';

import {
  cellDisplay,
  decodeValue,
  decodedOrFallback,
  isBinaryPayload,
  isEncodableDecoder,
  type DecodedResult,
} from './decode';
import type { CustomDecoder } from './types';

// Minimal encode helper to produce valid base64 in tests.
function textToB64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function bytesToB64(bytes: number[]): string {
  return btoa(String.fromCharCode(...bytes));
}

describe('decodedOrFallback', () => {
  it('returns original when result is null (no decode)', () => {
    expect(decodedOrFallback(null, 0, 'hello')).toBe('hello');
  });

  it('returns decoded text when no error', () => {
    const result: DecodedResult = { texts: ['decoded'], errors: [null] };
    expect(decodedOrFallback(result, 0, 'original')).toBe('decoded');
  });

  it('returns original when item had an error', () => {
    const result: DecodedResult = { texts: [''], errors: ['bad gzip'] };
    expect(decodedOrFallback(result, 0, 'original')).toBe('original');
  });

  it('handles multiple items by index', () => {
    const result: DecodedResult = { texts: ['first', 'second'], errors: [null, null] };
    expect(decodedOrFallback(result, 0, 'a')).toBe('first');
    expect(decodedOrFallback(result, 1, 'b')).toBe('second');
  });

  it('falls back when the result never covers the index', () => {
    const result: DecodedResult = { texts: [], errors: [] };
    expect(decodedOrFallback(result, 3, 'original')).toBe('original');
  });
});

describe('cellDisplay', () => {
  const decoded: DecodedResult = {
    texts: ['{"a":1}', ''],
    errors: [null, 'not base64'],
  };

  it('formats the stored text when no decoder ran at all', () => {
    // The common case: a collection of plaintext JSON members, decoder set to
    // none. The viewer still has to reach the cell.
    expect(cellDisplay(null, 0, '{"a":1}', 'json')).toBe('{\n  "a": 1\n}');
  });

  it('formats a row the decoder rejected, from its stored text', () => {
    // A mixed collection: one member decodes, its neighbour is plaintext that
    // the decoder chokes on. Neither may lose its viewer.
    expect(cellDisplay(decoded, 1, '{"b":2}', 'json')).toBe('{\n  "b": 2\n}');
  });

  it('formats the decoded text of a row the decoder accepted', () => {
    expect(cellDisplay(decoded, 0, 'eyJhIjoxfQ==', 'json')).toBe('{\n  "a": 1\n}');
  });

  it('leaves the text alone under the raw viewer', () => {
    expect(cellDisplay(decoded, 0, 'eyJhIjoxfQ==', 'raw')).toBe('{"a":1}');
    expect(cellDisplay(null, 0, '{"a":1}', 'raw')).toBe('{"a":1}');
  });

  it('reaches byte views too, decoded or not', () => {
    expect(cellDisplay(null, 0, 'ABC', 'hex')).toMatch(/^00000000 {2}41 42 43/);
    expect(cellDisplay(decoded, 1, 'ABC', 'hex')).toMatch(/^00000000 {2}41 42 43/);
  });
});

describe('b64ToText correctness (indirect)', () => {
  it('round-trips UTF-8 through base64', () => {
    const original = '你好世界 hello 🎉';
    const b64 = textToB64(original);
    // Simulate the internal b64ToText: atob + TextDecoder.
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const decoded = new TextDecoder().decode(bytes);
    expect(decoded).toBe(original);
  });
});

function decoder(over: Partial<CustomDecoder>): CustomDecoder {
  return {
    id: 'custom',
    name: 'custom',
    decodePath: '/bin/decode',
    decodeArgs: [],
    encodePath: '',
    encodeArgs: [],
    autoDecode: false,
    sort: 0,
    ...over,
  };
}

describe('isEncodableDecoder', () => {
  it('runs base64 and the compressors backwards', () => {
    for (const id of ['none', 'base64', 'gzip', 'deflate', 'zstd', 'lz4', 'brotli']) {
      expect(isEncodableDecoder(id, []), id).toBe(true);
    }
  });

  it('rejects the serialisers, which have no inverse', () => {
    expect(isEncodableDecoder('msgpack', [])).toBe(false);
    expect(isEncodableDecoder('pickle', [])).toBe(false);
  });

  it('needs an encode program on a custom decoder', () => {
    expect(isEncodableDecoder('custom', [decoder({})])).toBe(false);
    expect(isEncodableDecoder('custom', [decoder({ encodePath: '/bin/encode' })])).toBe(true);
  });
});

describe('decodeValue', () => {
  it('sends nothing for the decoder that decodes nothing', async () => {
    // The row pane asks for this on every row it opens; `none` must stay the
    // answer it computes for itself rather than a round trip returning nothing.
    await expect(decodeValue('none', textToB64('x'))).resolves.toBeNull();
    await expect(decodeValue(undefined, textToB64('x'))).resolves.toBeNull();
  });

  it('sends nothing for a row that carries no bytes', async () => {
    await expect(decodeValue('base64', null)).resolves.toBeNull();
    await expect(decodeValue('base64', undefined)).resolves.toBeNull();
  });
});

describe('isBinaryPayload', () => {
  it('passes a payload that is text', () => {
    expect(isBinaryPayload(textToB64('{"a":1}'))).toBe(false);
    expect(isBinaryPayload(textToB64(''))).toBe(false);
  });

  it('flags bytes that have no text form', () => {
    // A gzip header, which the backend hands to the UI spelled as hex. Editing
    // that hex as text would store the characters instead of the bytes.
    expect(isBinaryPayload(bytesToB64([0x1f, 0x8b, 0x08, 0xff]))).toBe(true);
  });

  it('leaves a row without bytes to its text', () => {
    expect(isBinaryPayload(null)).toBe(false);
    expect(isBinaryPayload(undefined)).toBe(false);
  });
});
