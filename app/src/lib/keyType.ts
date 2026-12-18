import type { KeyType } from './types';

/**
 * One-letter glyphs for the type pill. They are chosen so that no two filtered
 * types share a letter — SET takes its last letter, STREAM its middle one — so
 * a single glyph identifies a type on its own.
 */
export const TYPE_GLYPHS: Partial<Record<KeyType, string>> = {
  string: 'S',
  hash: 'H',
  list: 'L',
  set: 'E',
  zset: 'Z',
  stream: 'M',
  json: 'J',
};

/** Glyph for any key type; the ones the filter never offers keep their initial. */
export function typeGlyph(type: KeyType): string {
  return TYPE_GLYPHS[type] ?? type.charAt(0).toUpperCase();
}
