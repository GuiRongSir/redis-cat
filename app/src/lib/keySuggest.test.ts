import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from './ipc';
import type { KeySearchPage, KeySummary } from './types';
import { escapeGlob, searchKeyNames } from './keySuggest';

vi.mock('./ipc', () => ({
  api: {
    keyspaceSearch: vi.fn(),
  },
}));

function summary(key: string, keyType: KeySummary['keyType'] = 'string'): KeySummary {
  return { key, keyType, ttlMs: null, memoryBytes: null };
}

function page(overrides: Partial<KeySearchPage> = {}): KeySearchPage {
  return { items: [], cursor: 0, exhausted: true, db: 0, ...overrides };
}

const searched = () => vi.mocked(api.keyspaceSearch).mock.calls;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('escapeGlob', () => {
  it('makes the characters a key name may carry literal into a glob argument', () => {
    expect(escapeGlob('user{1}*a?b[c]\\d')).toBe('user{1}\\*a\\?b\\[c\\]\\\\d');
  });

  it('leaves an ordinary name alone', () => {
    expect(escapeGlob('demo:777')).toBe('demo:777');
  });
});

describe('searchKeyNames', () => {
  it('asks the live keyspace for the needle, escaped', async () => {
    vi.mocked(api.keyspaceSearch).mockResolvedValue(page({ items: [summary('demo:777')] }));

    const found = await searchKeyNames('a', 3, 'demo:7');

    expect(api.keyspaceSearch).toHaveBeenCalledWith('a', 3, 'demo:7', null, 0, 1000);
    expect(found.needle).toBe('demo:7');
    expect(found.items).toEqual([{ key: 'demo:777', keyType: 'string' }]);
    expect(found.partial).toBe(false);
  });

  it('follows the cursor until the server says the walk is done', async () => {
    vi.mocked(api.keyspaceSearch)
      .mockResolvedValueOnce(page({ items: [summary('demo:a')], cursor: 17, exhausted: false }))
      .mockResolvedValueOnce(page({ items: [summary('demo:b')], cursor: 0 }));

    const found = await searchKeyNames('a', 0, 'demo:');

    expect(searched().map((call) => call[4])).toEqual([0, 17]);
    expect(found.items.map((candidate) => candidate.key)).toEqual(['demo:a', 'demo:b']);
    expect(found.partial).toBe(false);
  });

  it('sorts the names it collected, so the list does not reshuffle between keystrokes', async () => {
    vi.mocked(api.keyspaceSearch).mockResolvedValue(
      page({ items: [summary('demo:z'), summary('demo:m', 'hash'), summary('demo:a')] }),
    );

    const found = await searchKeyNames('a', 0, 'demo');

    expect(found.items.map((candidate) => candidate.key)).toEqual(['demo:a', 'demo:m', 'demo:z']);
    expect(found.items[1]).toEqual({ key: 'demo:m', keyType: 'hash' });
  });

  it('lists a name once however often the cursor met it', async () => {
    vi.mocked(api.keyspaceSearch)
      .mockResolvedValueOnce(page({ items: [summary('demo:a'), summary('demo:a')], cursor: 5, exhausted: false }))
      .mockResolvedValueOnce(page({ items: [summary('demo:a')] }));

    const found = await searchKeyNames('a', 0, 'demo');

    expect(found.items.map((candidate) => candidate.key)).toEqual(['demo:a']);
  });

  it('gives up on a needle that matches nothing instead of sweeping the database', async () => {
    let cursor = 1;
    vi.mocked(api.keyspaceSearch).mockImplementation(() => {
      cursor += 1;
      return Promise.resolve(page({ items: [], cursor, exhausted: false }));
    });

    const found = await searchKeyNames('a', 0, 'zz');

    expect(searched()).toHaveLength(40);
    expect(found.partial).toBe(true);
  });

  it('stops as soon as the tip list is full, and says the walk was cut short', async () => {
    const many = Array.from({ length: 100 }, (_unused, index) => summary(`demo:${index}`));
    vi.mocked(api.keyspaceSearch)
      .mockResolvedValueOnce(page({ items: many, cursor: 9, exhausted: false }))
      .mockResolvedValueOnce(page({ items: [summary('never-reached')] }));

    const found = await searchKeyNames('a', 0, 'demo');

    expect(searched()).toHaveLength(1);
    expect(found.items).toHaveLength(100);
    expect(found.partial).toBe(true);
  });
});
