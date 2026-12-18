import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearSession, readSession, writeSession } from './session';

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

describe('saved session', () => {
  let map: Map<string, string>;

  beforeEach(() => {
    map = installStorage();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('round-trips tabs, the active tab and views', () => {
    writeSession({ tabs: ['a', 'b'], active: 'b', views: { a: 'console' } });
    expect(readSession()).toEqual({ tabs: ['a', 'b'], active: 'b', views: { a: 'console' } });
  });

  it('restores the ACL page as a known view', () => {
    writeSession({ tabs: ['a'], active: 'a', views: { a: 'acl' } });
    expect(readSession()).toEqual({ tabs: ['a'], active: 'a', views: { a: 'acl' } });
  });

  it('returns null without a stored session', () => {
    expect(readSession()).toBeNull();
  });

  it('drops unknown views and unknown active tabs', () => {
    map.set(
      'rediscat.session',
      JSON.stringify({ tabs: ['a', 'b'], active: 'zzz', views: { a: 'nope', b: 'slowlog', z: 'keys' } }),
    );
    expect(readSession()).toEqual({ tabs: ['a', 'b'], active: 'a', views: { b: 'slowlog' } });
  });

  it('returns null for an empty or corrupt payload', () => {
    map.set('rediscat.session', JSON.stringify({ tabs: [] }));
    expect(readSession()).toBeNull();
    map.set('rediscat.session', '{');
    expect(readSession()).toBeNull();
  });

  it('clears the record', () => {
    writeSession({ tabs: ['a'], active: 'a', views: {} });
    clearSession();
    expect(readSession()).toBeNull();
  });
});
