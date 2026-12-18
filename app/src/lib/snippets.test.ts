import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readSnippets, snippetPreview, writeSnippets } from './snippets';

function installStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  });
}

describe('snippet storage', () => {
  beforeEach(installStorage);
  afterEach(() => vi.unstubAllGlobals());

  it('round-trips saved snippets', () => {
    writeSnippets([{ id: 'a', name: 'Count', body: 'EVAL "return 1" 0' }]);
    expect(readSnippets()).toEqual([{ id: 'a', name: 'Count', body: 'EVAL "return 1" 0' }]);
  });

  it('drops entries that are not snippets', () => {
    localStorage.setItem('rediscat.console.snippets', JSON.stringify([{ id: 'a' }, 'nope']));
    expect(readSnippets()).toEqual([]);
  });

  it('survives unreadable storage', () => {
    localStorage.setItem('rediscat.console.snippets', '{');
    expect(readSnippets()).toEqual([]);
  });

  it('keeps the newest 40 snippets', () => {
    const items = Array.from({ length: 45 }, (_, index) => ({
      id: `s${index}`,
      name: `s${index}`,
      body: 'PING',
    }));
    writeSnippets(items);
    expect(readSnippets()).toHaveLength(40);
    expect(readSnippets()[0].id).toBe('s0');
  });
});

describe('snippetPreview', () => {
  it('takes the first non-blank line', () => {
    expect(snippetPreview('\n\n  EVAL "return 1" 0  \nnext')).toBe('EVAL "return 1" 0');
  });

  it('clips long lines with an ellipsis', () => {
    const preview = snippetPreview('x'.repeat(30), 10);
    expect(preview).toHaveLength(10);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('returns an empty string for a blank body', () => {
    expect(snippetPreview('   \n\n')).toBe('');
  });
});
