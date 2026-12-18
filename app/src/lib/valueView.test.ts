import { afterEach, describe, expect, it, vi } from 'vitest';

import { readValueView, VALUE_VIEW_STORAGE_KEY, writeValueView } from './valueView';

/** A `Storage` stand-in the tests can seed and inspect. */
function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
    clear: () => data.clear(),
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  } as unknown as Storage & { data: Map<string, string> };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('value view memory', () => {
  it('survives having no storage at all', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(readValueView('a')).toEqual({});
    expect(() => writeValueView('a', { viewer: 'bitset' })).not.toThrow();
  });

  it('remembers a non-default viewer per key', () => {
    vi.stubGlobal('localStorage', memoryStorage());
    writeValueView('sniff:dense', { viewer: 'bitset' });
    writeValueView('other', { viewer: 'json' });
    expect(readValueView('sniff:dense').viewer).toBe('bitset');
    expect(readValueView('other').viewer).toBe('json');
    expect(readValueView('unseen').viewer).toBeUndefined();
  });

  it('drops the default viewer instead of storing it', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    writeValueView('a', { viewer: 'bitset' });
    writeValueView('a', { viewer: 'raw' });
    expect(readValueView('a')).toEqual({});
    expect(JSON.parse(storage.data.get(VALUE_VIEW_STORAGE_KEY) ?? '{}')).toEqual({});
  });

  it('reads a legacy plain-string entry as viewer', () => {
    const storage = memoryStorage();
    storage.data.set(VALUE_VIEW_STORAGE_KEY, JSON.stringify({ 'legacy:key': 'bitmap' }));
    vi.stubGlobal('localStorage', storage);
    // The retired bitmap mode became the bitset viewer.
    expect(readValueView('legacy:key').viewer).toBe('bitset');
  });

  it('folds the retired text mode into the default', () => {
    const storage = memoryStorage();
    storage.data.set(VALUE_VIEW_STORAGE_KEY, JSON.stringify({ a: 'text' }));
    vi.stubGlobal('localStorage', storage);
    // `text` became `raw`, which is the default and so not a remembered choice.
    expect(readValueView('a')).toEqual({});
  });

  it('treats stored defaults as no choice at all', () => {
    const storage = memoryStorage();
    storage.data.set(
      VALUE_VIEW_STORAGE_KEY,
      JSON.stringify({ 'old:key': { decoder: 'none', viewer: 'raw' } }),
    );
    vi.stubGlobal('localStorage', storage);
    // An older build may have written these; holding them would stop the panel
    // from guessing a presentation for a key nobody chose for.
    expect(readValueView('old:key')).toEqual({});
  });

  it('ignores a legacy unknown string', () => {
    const storage = memoryStorage();
    storage.data.set(VALUE_VIEW_STORAGE_KEY, JSON.stringify({ a: 'bogus' }));
    vi.stubGlobal('localStorage', storage);
    expect(readValueView('a')).toEqual({});
  });

  it('stores decoder independently', () => {
    vi.stubGlobal('localStorage', memoryStorage());
    writeValueView('k', { decoder: 'gzip' });
    writeValueView('k', { viewer: 'json' });
    const state = readValueView('k');
    expect(state.decoder).toBe('gzip');
    expect(state.viewer).toBe('json');
  });

  it('drops decoder "none" as default', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    writeValueView('k', { decoder: 'gzip' });
    writeValueView('k', { decoder: 'none' });
    expect(readValueView('k').decoder).toBeUndefined();
  });

  it('ignores a payload it cannot read', () => {
    const storage = memoryStorage();
    storage.data.set(VALUE_VIEW_STORAGE_KEY, 'not json');
    vi.stubGlobal('localStorage', storage);
    expect(readValueView('a')).toEqual({});
  });

  it('keeps the map bounded', () => {
    const storage = memoryStorage();
    vi.stubGlobal('localStorage', storage);
    for (let index = 0; index < 205; index += 1) {
      writeValueView(`key-${index}`, { viewer: 'bitset' });
    }
    const stored = JSON.parse(storage.data.get(VALUE_VIEW_STORAGE_KEY) ?? '{}');
    expect(Object.keys(stored)).toHaveLength(200);
    // The oldest entries are the ones dropped.
    expect(readValueView('key-0').viewer).toBeUndefined();
    expect(readValueView('key-204').viewer).toBe('bitset');
  });
});
