import { beforeEach, describe, expect, it } from 'vitest';

import { EVENT_LIMIT_MAX, NOTIFY_EVENT_NAMES } from './keyspaceNotify';
import { dropNotifyScope, readNotifyScopes, saveNotifyScope } from './notifyScope';

const STORE_KEY = 'rediscat.notify.scope';

describe('the remembered scope', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('reads back what was written, in the order the page holds it', () => {
    saveNotifyScope('a', {
      dbs: [2, 1],
      sources: ['keyevent', 'keyspace'],
      picked: ['set', 'del'],
      limit: 900,
    });
    expect(readNotifyScopes()).toEqual({
      a: { dbs: [1, 2], sources: ['keyspace', 'keyevent'], picked: ['del', 'set'], limit: 900 },
    });
  });

  it('keeps "every database" and "no database" apart', () => {
    saveNotifyScope('a', { dbs: null });
    saveNotifyScope('b', { dbs: [] });
    expect(readNotifyScopes().a?.dbs).toBeNull();
    expect(readNotifyScopes().b?.dbs).toEqual([]);
  });

  it('folds a full event selection back into every event', () => {
    saveNotifyScope('a', { picked: NOTIFY_EVENT_NAMES });
    expect(readNotifyScopes().a?.picked).toBeNull();
  });

  it('drops names this build no longer publishes', () => {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({
        a: {
          dbs: [-1, 1.5, 3],
          sources: ['keyevent', 'nonsense'],
          picked: ['keymiss', 'retired'],
          limit: 'big',
        },
      }),
    );
    // A list filtered down to nothing was never a decision, so the field is
    // left out and the page falls back to its own default.
    expect(readNotifyScopes().a).toEqual({
      dbs: [3],
      sources: ['keyevent'],
      picked: ['keymiss'],
    });
  });

  it('holds the limit to the store bounds', () => {
    saveNotifyScope('a', { limit: 0 });
    saveNotifyScope('b', { limit: EVENT_LIMIT_MAX + 1 });
    saveNotifyScope('c', { limit: 12_000 });
    const scopes = readNotifyScopes();
    expect(scopes.a?.limit).toBe(1);
    expect(scopes.b?.limit).toBe(EVENT_LIMIT_MAX);
    expect(scopes.c?.limit).toBe(12_000);
  });

  it('forgets one connection and keeps the rest', () => {
    saveNotifyScope('a', { limit: 100 });
    saveNotifyScope('b', { limit: 200 });
    dropNotifyScope('a');
    expect(Object.keys(readNotifyScopes())).toEqual(['b']);
  });

  it('reads a corrupt store as no scope at all', () => {
    localStorage.setItem(STORE_KEY, '{not json');
    expect(readNotifyScopes()).toEqual({});
  });

  it('moves the tail an older build wrote down to the one this build keeps', () => {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({ a: { limit: 500 }, b: { limit: 12_000 } }),
    );
    // 500 was the old default, written down beside every other decision rather
    // than chosen, so the page opens on the lengthened default instead.
    expect(readNotifyScopes()).toEqual({ a: {}, b: { limit: 12_000 } });
    // A figure typed after the move is a choice, whatever it is.
    saveNotifyScope('a', { limit: 500 });
    expect(readNotifyScopes().a?.limit).toBe(500);
  });
});
