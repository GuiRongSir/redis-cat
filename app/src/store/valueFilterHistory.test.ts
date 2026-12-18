import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  readValueFilterHistory,
  useValueFilterHistoryStore,
  VALUE_FILTER_HISTORY_KEY,
} from './valueFilterHistory';

type StorageStub = Storage & {
  map: Map<string, string>;
};

function fakeStorage(): StorageStub {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    clear: vi.fn(() => map.clear()),
    getItem: vi.fn((key: string) => map.get(key) ?? null),
    key: vi.fn((index: number) => [...map.keys()][index] ?? null),
    removeItem: vi.fn((key: string) => {
      map.delete(key);
    }),
    setItem: vi.fn((key: string, value: string) => {
      map.set(key, String(value));
    }),
  };
}

let storage: StorageStub;

beforeEach(() => {
  storage = fakeStorage();
  vi.stubGlobal('localStorage', storage);
  useValueFilterHistoryStore.setState({ entries: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('value filter history', () => {
  it('remembers the whole search and keeps the newest one first', () => {
    const store = useValueFilterHistoryStore.getState();
    store.remember('hash', { text: ' User ', mode: 'equals', scope: 'field', range: null });
    store.remember('hash', { text: 'value', mode: 'contains', scope: 'value', range: null });
    store.remember('hash', { text: 'user', mode: 'contains', scope: 'field', range: null });
    store.remember('hash', { text: 'User', mode: 'equals', scope: 'field', range: null });
    store.remember('hash', { text: '   ', mode: 'contains', scope: 'any', range: null });

    expect(useValueFilterHistoryStore.getState().entries.hash).toEqual([
      { text: 'User', mode: 'equals', scope: 'field', range: null },
      { text: 'user', mode: 'contains', scope: 'field', range: null },
      { text: 'value', mode: 'contains', scope: 'value', range: null },
    ]);
    expect(JSON.parse(storage.getItem(VALUE_FILTER_HISTORY_KEY) ?? '{}')).toEqual({
      hash: [
        { text: 'User', mode: 'equals', scope: 'field', range: null },
        { text: 'user', mode: 'contains', scope: 'field', range: null },
        { text: 'value', mode: 'contains', scope: 'value', range: null },
      ],
    });
  });

  it('keeps the window a search ran in', () => {
    const store = useValueFilterHistoryStore.getState();
    store.remember('list', {
      text: 'a',
      mode: 'contains',
      scope: 'any',
      range: { kind: 'index', from: 2, to: 8 },
    });
    store.remember('zset', {
      text: '',
      mode: 'contains',
      scope: 'any',
      range: { kind: 'score', mode: 'greaterThan', from: 5, to: null },
    });

    expect(useValueFilterHistoryStore.getState().entries.list).toEqual([
      { text: 'a', mode: 'contains', scope: 'any', range: { kind: 'index', from: 2, to: 8 } },
    ]);
    expect(useValueFilterHistoryStore.getState().entries.zset).toEqual([
      {
        text: '',
        mode: 'contains',
        scope: 'any',
        range: { kind: 'score', mode: 'greaterThan', from: 5, to: null },
      },
    ]);
  });

  it('keeps the same term under another window as another search', () => {
    const store = useValueFilterHistoryStore.getState();
    store.remember('list', {
      text: 'a',
      mode: 'contains',
      scope: 'any',
      range: { kind: 'index', from: 1, to: 2 },
    });
    store.remember('list', {
      text: 'a',
      mode: 'contains',
      scope: 'any',
      range: { kind: 'index', from: 1, to: 3 },
    });
    store.remember('list', { text: 'a', mode: 'contains', scope: 'any', range: null });

    expect(useValueFilterHistoryStore.getState().entries.list).toHaveLength(3);
  });

  it('keeps the same term under another mode as another search', () => {
    const store = useValueFilterHistoryStore.getState();
    store.remember('hash', { text: 'a', mode: 'contains', scope: 'field', range: null });
    store.remember('hash', { text: 'a', mode: 'equals', scope: 'field', range: null });
    store.remember('hash', { text: 'a', mode: 'contains', scope: 'value', range: null });

    expect(useValueFilterHistoryStore.getState().entries.hash).toHaveLength(3);
  });

  it('keeps the 20 most recent searches of each scope', () => {
    const store = useValueFilterHistoryStore.getState();
    for (let i = 0; i < 25; i += 1) {
      store.remember('list', { text: `term-${i}`, mode: 'contains', scope: 'any', range: null });
    }
    store.remember('set', { text: 'other', mode: 'contains', scope: 'any', range: null });
    const { entries } = useValueFilterHistoryStore.getState();
    expect(entries.list).toHaveLength(20);
    expect(entries.list[0]).toEqual({
      text: 'term-24',
      mode: 'contains',
      scope: 'any',
      range: null,
    });
    expect(entries.list[19]).toEqual({
      text: 'term-5',
      mode: 'contains',
      scope: 'any',
      range: null,
    });
    expect(entries.set).toEqual([
      { text: 'other', mode: 'contains', scope: 'any', range: null },
    ]);
  });

  it('forgets one search and clears a whole scope without touching the others', () => {
    const store = useValueFilterHistoryStore.getState();
    store.remember('hash', { text: 'a', mode: 'contains', scope: 'field', range: null });
    store.remember('hash', { text: 'a', mode: 'equals', scope: 'field', range: null });
    store.remember('hash', { text: 'b', mode: 'contains', scope: 'field', range: null });
    store.remember('zset', { text: 'a', mode: 'contains', scope: 'any', range: null });

    useValueFilterHistoryStore
      .getState()
      .forget('hash', { text: ' a ', mode: 'contains', scope: 'field', range: null });
    expect(useValueFilterHistoryStore.getState().entries).toEqual({
      hash: [
        { text: 'b', mode: 'contains', scope: 'field', range: null },
        { text: 'a', mode: 'equals', scope: 'field', range: null },
      ],
      zset: [{ text: 'a', mode: 'contains', scope: 'any', range: null }],
    });

    useValueFilterHistoryStore.getState().clear('hash');
    expect(useValueFilterHistoryStore.getState().entries).toEqual({
      zset: [{ text: 'a', mode: 'contains', scope: 'any', range: null }],
    });
    expect(JSON.parse(storage.getItem(VALUE_FILTER_HISTORY_KEY) ?? '{}')).toEqual({
      zset: [{ text: 'a', mode: 'contains', scope: 'any', range: null }],
    });
    expect(() => useValueFilterHistoryStore.getState().clear('missing')).not.toThrow();
  });

  it('forgets a search by its window as well', () => {
    const store = useValueFilterHistoryStore.getState();
    const window = { kind: 'index' as const, from: 1, to: 2 };
    store.remember('list', { text: 'a', mode: 'contains', scope: 'any', range: window });
    store.remember('list', { text: 'a', mode: 'contains', scope: 'any', range: null });

    useValueFilterHistoryStore
      .getState()
      .forget('list', { text: 'a', mode: 'contains', scope: 'any', range: window });
    expect(useValueFilterHistoryStore.getState().entries.list).toEqual([
      { text: 'a', mode: 'contains', scope: 'any', range: null },
    ]);
  });

  it('reads back persisted searches and migrates the bare terms of older versions', () => {
    storage.map.set(
      VALUE_FILTER_HISTORY_KEY,
      JSON.stringify({
        hash: [
          'a',
          { text: 'b', mode: 'equals', scope: 'field' },
          3,
          'a',
          { text: 'c', mode: 'nope', scope: 'field' },
          { text: '   ', mode: 'contains', scope: 'any' },
        ],
        list: [
          {
            text: 'a',
            mode: 'contains',
            scope: 'any',
            range: { kind: 'index', from: 2, to: 8 },
          },
          { text: 'b', mode: 'contains', scope: 'any', range: { kind: 'index', from: 'x', to: 8 } },
        ],
        broken: 'nope',
      }),
    );
    expect(readValueFilterHistory()).toEqual({
      hash: [
        { text: 'a', mode: 'contains', scope: 'any', range: null },
        { text: 'b', mode: 'equals', scope: 'field', range: null },
      ],
      list: [
        {
          text: 'a',
          mode: 'contains',
          scope: 'any',
          range: { kind: 'index', from: 2, to: 8 },
        },
      ],
    });

    storage.map.set(VALUE_FILTER_HISTORY_KEY, '{not json');
    expect(readValueFilterHistory()).toEqual({});
  });

  it('degrades silently when storage refuses to read or write', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('full');
      },
    });
    expect(readValueFilterHistory()).toEqual({});
    expect(() =>
      useValueFilterHistoryStore
        .getState()
        .remember('hash', { text: 'term', mode: 'contains', scope: 'field', range: null }),
    ).not.toThrow();
    expect(useValueFilterHistoryStore.getState().entries.hash).toEqual([
      { text: 'term', mode: 'contains', scope: 'field', range: null },
    ]);
  });
});
