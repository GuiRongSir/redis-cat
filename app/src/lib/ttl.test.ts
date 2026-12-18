import { describe, expect, it } from 'vitest';

import { clampTtlDraft, resolveTtl, TTL_NO_EXPIRY, TTL_UNITS } from './ttl';

const SEC = TTL_UNITS[0].ms;

describe('resolveTtl', () => {
  it('scales a positive count by its unit', () => {
    expect(resolveTtl('10', SEC)).toEqual({ valid: true, ms: 10_000 });
    expect(resolveTtl('2', TTL_UNITS[1].ms)).toEqual({ valid: true, ms: 120_000 });
    expect(resolveTtl('1', TTL_UNITS[3].ms)).toEqual({ valid: true, ms: 86_400_000 });
  });

  it('treats -1 and 0 as "never expires" regardless of unit', () => {
    expect(resolveTtl('-1', TTL_UNITS[3].ms)).toEqual({ valid: true, ms: null });
    expect(resolveTtl('0', SEC)).toEqual({ valid: true, ms: null });
  });

  it('rejects an empty or non-numeric field', () => {
    expect(resolveTtl('', SEC).valid).toBe(false);
    expect(resolveTtl('   ', SEC).valid).toBe(false);
    expect(resolveTtl('abc', SEC).valid).toBe(false);
  });

  it('rejects anything below the -1 floor', () => {
    expect(resolveTtl('-2', SEC).valid).toBe(false);
    expect(resolveTtl('-100', SEC).valid).toBe(false);
  });
});

describe('clampTtlDraft', () => {
  it('snaps values below the floor up to -1', () => {
    expect(clampTtlDraft('-5')).toBe(String(TTL_NO_EXPIRY));
    expect(clampTtlDraft('-999')).toBe('-1');
  });

  it('leaves legal and in-progress entries untouched', () => {
    expect(clampTtlDraft('30')).toBe('30');
    expect(clampTtlDraft('-1')).toBe('-1');
    expect(clampTtlDraft('')).toBe('');
    expect(clampTtlDraft('-')).toBe('-');
  });
});
