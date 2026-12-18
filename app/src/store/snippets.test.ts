import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSnippetStore } from './snippets';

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
  return map;
}

describe('snippet store', () => {
  let map: Map<string, string>;

  beforeEach(() => {
    map = installStorage();
    useSnippetStore.setState({ items: [] });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('saves a trimmed snippet at the top and persists it', () => {
    expect(useSnippetStore.getState().save('  Count  ', '  EVAL "return 1" 0  ')).toBe(true);
    const items = useSnippetStore.getState().items;
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('Count');
    expect(items[0].body).toBe('EVAL "return 1" 0');
    expect(JSON.parse(map.get('rediscat.console.snippets') ?? '[]')).toHaveLength(1);
  });

  it('refuses blank fields', () => {
    expect(useSnippetStore.getState().save('  ', 'PING')).toBe(false);
    expect(useSnippetStore.getState().save('name', '   ')).toBe(false);
    expect(useSnippetStore.getState().items).toHaveLength(0);
  });

  it('overwrites a snippet with the same name instead of duplicating', () => {
    const { save } = useSnippetStore.getState();
    save('Ping', 'PING');
    save('ping', 'PING one');
    const items = useSnippetStore.getState().items;
    expect(items).toHaveLength(1);
    expect(items[0].name).toBe('ping');
    expect(items[0].body).toBe('PING one');
  });

  it('removes by id', () => {
    const { save } = useSnippetStore.getState();
    save('a', 'PING');
    save('b', 'INFO');
    const first = useSnippetStore.getState().items[0];
    useSnippetStore.getState().remove(first.id);
    expect(useSnippetStore.getState().items.map((item) => item.name)).toEqual(['a']);
  });
});
