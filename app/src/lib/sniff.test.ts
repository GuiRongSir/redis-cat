import { describe, expect, it } from 'vitest';

import { pageTextSample, sniffDecoder, sniffViewer } from './sniff';
import type { ValuePage } from './types';

/** Base64 of a byte run, the shape the value page hands the panel. */
function raw(bytes: number[] | string): string {
  const binary =
    typeof bytes === 'string' ? bytes : String.fromCharCode(...bytes);
  return btoa(binary);
}

describe('decoder sniffing', () => {
  it('recognises a base64 envelope whose payload is text', () => {
    // A page's sample is the stored bytes; the stored bytes here spell base64.
    expect(sniffDecoder([raw(btoa('hello decoded world'))])).toBe('base64');
  });

  it('recognises container headers', () => {
    expect(sniffDecoder([raw([0x1f, 0x8b, 0x08, 0x00])])).toBe('gzip');
    expect(sniffDecoder([raw([0x28, 0xb5, 0x2f, 0xfd, 0x00])])).toBe('zstd');
    expect(sniffDecoder([raw([0x04, 0x22, 0x4d, 0x18, 0x00])])).toBe('lz4');
    expect(sniffDecoder([raw([0x78, 0x9c, 0x03])])).toBe('deflate');
    expect(sniffDecoder([raw([0x80, 0x04, 0x95])])).toBe('pickle');
    expect(sniffDecoder([raw([0x83, 0xa1, 0x61])])).toBe('msgpack');
  });

  it('leaves ordinary text alone', () => {
    expect(sniffDecoder([raw('plain text value')])).toBeNull();
    // "x^" is the letter x followed by a caret, not a zlib level byte.
    expect(sniffDecoder([raw('x^abc')])).toBeNull();
    // Hex is base64's alphabet but not its shape, and decodes to binary.
    expect(sniffDecoder([raw('deadbeef')])).toBeNull();
  });

  it('agrees across a collection only when every item matches', () => {
    expect(sniffDecoder([raw(btoa('first payload')), raw(btoa('second payload'))])).toBe('base64');
    expect(sniffDecoder([raw(btoa('first payload')), raw('plain item')])).toBeNull();
    expect(sniffDecoder([raw([0x1f, 0x8b]), raw('plain item')])).toBeNull();
  });

  it('says nothing for a page with no payload', () => {
    expect(sniffDecoder([])).toBeNull();
    expect(sniffDecoder([''])).toBeNull();
  });
});

describe('viewer sniffing', () => {
  it('picks JSON for a parseable document', () => {
    expect(sniffViewer('{"a":1}')).toBe('json');
    expect(sniffViewer('[\n  1,\n  2\n]')).toBe('json');
    // A brace that does not parse is just text.
    expect(sniffViewer('{oops')).toBe('raw');
  });

  it('picks XML for a tag-shaped document', () => {
    expect(sniffViewer('<?xml version="1.0"?><root/>')).toBe('xml');
    expect(sniffViewer('<root><a/></root>')).toBe('xml');
  });

  it('falls back to raw, or hex for binary', () => {
    expect(sniffViewer('hello')).toBe('raw');
    expect(sniffViewer('')).toBe('raw');
    expect(sniffViewer('ab\u0000cd')).toBe('hex');
  });
});

describe('page text sample', () => {
  it('reads the value side of every page', () => {
    expect(pageTextSample({ kind: 'string', data: 'x' } as ValuePage)).toBe('x');
    expect(
      pageTextSample({ kind: 'list', items: ['first'], itemsB64: [''] } as ValuePage),
    ).toBe('first');
    expect(
      pageTextSample({ kind: 'hash', items: [{ field: 'f', value: 'v' }] } as ValuePage),
    ).toBe('v');
    expect(
      pageTextSample({ kind: 'zset', items: [{ member: 'm', score: 1 }] } as ValuePage),
    ).toBe('m');
    expect(
      pageTextSample({
        kind: 'stream',
        entries: [{ id: '1-1', fields: [{ field: 'f', value: 's' }] }],
        nextId: '1-1',
      } as ValuePage),
    ).toBe('s');
    expect(pageTextSample({ kind: 'json', raw: '{}', path: '$' } as ValuePage)).toBe('{}');
    expect(pageTextSample({ kind: 'empty' } as ValuePage)).toBe('');
  });
});
