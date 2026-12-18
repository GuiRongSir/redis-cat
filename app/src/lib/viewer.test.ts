import { describe, expect, it } from 'vitest';

import { formatForViewer } from './viewer';

describe('formatForViewer', () => {
  it('raw passes text through unchanged', () => {
    expect(formatForViewer('  hello\n', 'raw')).toBe('  hello\n');
  });

  it('json keeps visible characters as themselves', () => {
    const out = formatForViewer('{"a":1,"b":"你"}', 'json');
    expect(out).toContain('"a": 1');
    expect(out).toContain('"b": "你"');
  });

  it('json escapes the characters that would otherwise be invisible', () => {
    const out = formatForViewer('{"a":"x\\u200by"}', 'json');
    expect(out).toContain('\\u200b');
    expect(out).not.toContain('\u200b');
  });

  it('json leaves astral characters alone rather than inventing a \\u{…} escape', () => {
    const out = formatForViewer('{"e":"🚀"}', 'json');
    expect(out).toContain('🚀');
    expect(out).not.toContain('\\u{');
  });

  it('json escapes tag characters as the surrogate pair JSON allows', () => {
    const out = formatForViewer('{"a":"x\\udb40\\udc01y"}', 'json');
    expect(out).toContain('\\udb40\\udc01');
  });

  it('json stays parseable after escaping', () => {
    const out = formatForViewer('{"a":"x\\u200by"}', 'json');
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it('json leaves the joiners that hold emoji and spelling together', () => {
    const out = formatForViewer('{"a":"👨\\u200d👩"}', 'json');
    expect(out).toContain('\u200d');
  });

  it('unicodeJson keeps non-ASCII characters', () => {
    const out = formatForViewer('{"b":"你"}', 'unicodeJson');
    expect(out).toContain('你');
  });

  it('unicodeJson keeps even the invisible characters', () => {
    const out = formatForViewer('{"a":"x\\u200by"}', 'unicodeJson');
    expect(out).toContain('\u200b');
  });

  it('json falls back to the original text when parsing fails', () => {
    expect(formatForViewer('not json', 'json')).toBe('not json');
  });

  it('yaml and xml pass through', () => {
    expect(formatForViewer('a: 1', 'yaml')).toBe('a: 1');
    expect(formatForViewer('<a/>', 'xml')).toBe('<a/>');
  });

  it('hex renders an offset-prefixed dump', () => {
    const out = formatForViewer('ABC', 'hex');
    expect(out).toMatch(/^00000000 {2}41 42 43/);
  });

  it('binary renders space-separated 8-bit groups', () => {
    expect(formatForViewer('A', 'binary')).toBe('01000001');
  });

  it('bitset renders one grouped byte per token', () => {
    expect(formatForViewer('A', 'bitset')).toBe('01000001');
  });

  it('empty input renders empty output for byte views', () => {
    expect(formatForViewer('', 'hex')).toBe('');
    expect(formatForViewer('', 'binary')).toBe('');
    expect(formatForViewer('', 'bitset')).toBe('');
  });
});
