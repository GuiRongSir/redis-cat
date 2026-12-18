import { describe, expect, it } from 'vitest';

import {
  applyRenameRule,
  buildRenamePairs,
  countRenameChanges,
  duplicateTargets,
  type RenameRule,
} from './rename';

const rule = (over: Partial<RenameRule>): RenameRule => ({
  mode: 'replace',
  find: '',
  replace: '',
  text: '',
  ...over,
});

describe('applyRenameRule', () => {
  it('replaces every occurrence of the literal find', () => {
    expect(applyRenameRule('user:1:name', rule({ find: ':', replace: '-' }))).toBe('user-1-name');
  });

  it('treats an empty find as a no-op instead of exploding the string', () => {
    expect(applyRenameRule('user:1', rule({ find: '', replace: 'x' }))).toBe('user:1');
  });

  it('prepends and appends text', () => {
    expect(applyRenameRule('user:1', rule({ mode: 'prefix', text: 'tmp:' }))).toBe('tmp:user:1');
    expect(applyRenameRule('user:1', rule({ mode: 'suffix', text: ':old' }))).toBe('user:1:old');
  });

  it('appends an empty suffix unchanged', () => {
    expect(applyRenameRule('k', rule({ mode: 'suffix', text: '' }))).toBe('k');
  });
});

describe('buildRenamePairs', () => {
  it('keeps only the keys the rule actually changes', () => {
    const pairs = buildRenamePairs(['a:1', 'b', 'a:2'], rule({ find: 'a', replace: 'z' }));
    expect(pairs).toEqual([
      { from: 'a:1', to: 'z:1' },
      { from: 'a:2', to: 'z:2' },
    ]);
  });

  it('returns nothing when the rule is empty', () => {
    expect(buildRenamePairs(['a', 'b'], rule({}))).toEqual([]);
  });

  it('keeps key order stable for the preview', () => {
    const pairs = buildRenamePairs(['c', 'a', 'b'], rule({ mode: 'prefix', text: 'p:' }));
    expect(pairs.map((p) => p.from)).toEqual(['c', 'a', 'b']);
  });
});

describe('countRenameChanges', () => {
  it('counts the names the rule would change, not the selection', async () => {
    const keys = ['ha_test:1', 'other', 'ha_test:2'];
    expect(await countRenameChanges(keys, rule({ find: 'ha_test', replace: 'test' }))).toBe(2);
  });

  it('walks a long selection in slices without losing a name', async () => {
    const keys = Array.from({ length: 7 }, (_, index) => `k${index}`);
    expect(await countRenameChanges(keys, rule({ mode: 'prefix', text: 'p:' }), 3)).toBe(7);
  });

  it('counts nothing for a rule that cannot rename anything', async () => {
    expect(await countRenameChanges(['a', 'b'], rule({ replace: 'x' }))).toBe(0);
    expect(await countRenameChanges(['a'], rule({ mode: 'suffix', text: '' }))).toBe(0);
  });

  it('answers zero for an empty selection', async () => {
    expect(await countRenameChanges([], rule({ mode: 'prefix', text: 'p:' }))).toBe(0);
  });
});

describe('duplicateTargets', () => {
  it('flags targets claimed by more than one source', () => {
    const dupes = duplicateTargets([
      { from: 'a:1', to: 'x' },
      { from: 'a:2', to: 'x' },
      { from: 'b', to: 'y' },
    ]);
    expect([...dupes]).toEqual(['x']);
  });

  it('is empty when every target is distinct', () => {
    expect(duplicateTargets([{ from: 'a', to: 'b' }]).size).toBe(0);
  });
});
