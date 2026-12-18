import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_STRIP, DEFAULT_VIEW, useWorkspaceStore } from './workspace';

function installStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
  };
  vi.stubGlobal('localStorage', storage);
  return storage;
}

describe('workspace tabs', () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      tabIds: [],
      activeId: null,
      views: {},
      strips: {},
      pages: {},
      visited: {},
      refreshes: {},
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens a tab and activates it', () => {
    useWorkspaceStore.getState().openTab('a');
    useWorkspaceStore.getState().openTab('b');
    const state = useWorkspaceStore.getState();
    expect(state.tabIds).toEqual(['a', 'b']);
    expect(state.activeId).toBe('b');

    state.openTab('a');
    expect(useWorkspaceStore.getState().tabIds).toEqual(['a', 'b']);
    expect(useWorkspaceStore.getState().activeId).toBe('a');
  });

  it('falls back to the neighbouring tab when closing the active one', () => {
    useWorkspaceStore.setState({ tabIds: ['a', 'b', 'c'], activeId: 'b' });
    useWorkspaceStore.getState().closeTab('b');
    const state = useWorkspaceStore.getState();
    expect(state.tabIds).toEqual(['a', 'c']);
    expect(state.activeId).toBe('c');
  });

  it('clears the active tab when the last one closes', () => {
    useWorkspaceStore.setState({ tabIds: ['a'], activeId: 'a' });
    useWorkspaceStore.getState().closeTab('a');
    expect(useWorkspaceStore.getState()).toMatchObject({ tabIds: [], activeId: null });
  });

  it('syncTabs drops vanished sessions and re-picks the active tab', () => {
    useWorkspaceStore.setState({ tabIds: ['a', 'b', 'c'], activeId: 'c' });
    useWorkspaceStore.getState().syncTabs(['a', 'b']);
    const state = useWorkspaceStore.getState();
    expect(state.tabIds).toEqual(['a', 'b']);
    expect(state.activeId).toBe('b');
  });

  it('syncTabs keeps a still-alive active tab', () => {
    useWorkspaceStore.setState({ tabIds: ['a', 'b'], activeId: 'a' });
    useWorkspaceStore.getState().syncTabs(['a']);
    expect(useWorkspaceStore.getState()).toMatchObject({ tabIds: ['a'], activeId: 'a' });
  });

  it('remembers the per-tab view and prunes it when the tab closes', () => {
    useWorkspaceStore.getState().openTab('a');
    useWorkspaceStore.getState().setView('a', 'console');
    expect(useWorkspaceStore.getState().views.a).toBe('console');

    useWorkspaceStore.getState().closeTab('a');
    expect(useWorkspaceStore.getState().views).toEqual({});
  });

  it('records every page a tab has visited, in visit order', () => {
    const store = useWorkspaceStore.getState();
    store.openTab('a');
    store.setView('a', 'status');
    store.setView('a', 'keys');
    // Re-visiting an already mounted page keeps the list as it was.
    store.setView('a', 'status');
    expect(useWorkspaceStore.getState().visited.a).toEqual(['status', 'keys']);

    store.closeTab('a');
    expect(useWorkspaceStore.getState().visited).toEqual({});
  });

  it('bumps only the page asked to refresh and prunes it with the tab', () => {
    const store = useWorkspaceStore.getState();
    store.openTab('a');
    store.requestRefresh('a', 'status');
    store.requestRefresh('a', 'status');
    store.requestRefresh('a', 'keys');
    // The other pages of the same tab are untouched, so they never reload.
    expect(useWorkspaceStore.getState().refreshes.a).toEqual({ status: 2, keys: 1 });

    store.closeTab('a');
    expect(useWorkspaceStore.getState().refreshes).toEqual({});
  });

  it('syncTabs drops views of vanished sessions', () => {
    useWorkspaceStore.setState({
      tabIds: ['a', 'b'],
      activeId: 'a',
      views: { a: 'console', b: 'keys' },
      visited: { a: ['info', 'console'], b: ['keys'] },
    });
    useWorkspaceStore.getState().syncTabs(['b']);
    expect(useWorkspaceStore.getState().views).toEqual({ b: 'keys' });
    expect(useWorkspaceStore.getState().visited).toEqual({ b: ['keys'] });
  });

  it('moveTab reorders the strip without changing the active tab', () => {
    useWorkspaceStore.setState({ tabIds: ['a', 'b', 'c'], activeId: 'b', views: {} });
    useWorkspaceStore.getState().moveTab('a', 2);
    expect(useWorkspaceStore.getState().tabIds).toEqual(['b', 'c', 'a']);
    expect(useWorkspaceStore.getState().activeId).toBe('b');
  });

  it('moveTab clamps out-of-range targets', () => {
    useWorkspaceStore.setState({ tabIds: ['a', 'b'], activeId: 'a', views: {} });
    useWorkspaceStore.getState().moveTab('b', -1);
    expect(useWorkspaceStore.getState().tabIds).toEqual(['b', 'a']);
  });

  it('starts a connection on four pages, the server readings among them', () => {
    expect(DEFAULT_STRIP).toEqual(['info', 'status', 'keys', 'console']);
    expect(DEFAULT_STRIP).toContain(DEFAULT_VIEW);
    expect(DEFAULT_VIEW).toBe('status');
  });

  it('opens a page onto the strip and brings it to the front', () => {
    useWorkspaceStore.getState().openView('a', 'monitor');
    const state = useWorkspaceStore.getState();
    expect(state.strips.a).toEqual([...DEFAULT_STRIP, 'monitor']);
    expect(state.views.a).toBe('monitor');
    // Opening a page mounts it, the way switching to it does.
    expect(state.visited.a).toEqual(['monitor']);

    // Opening a page already on the strip only moves the front.
    useWorkspaceStore.getState().openView('a', 'monitor');
    expect(useWorkspaceStore.getState().strips.a).toEqual([...DEFAULT_STRIP, 'monitor']);
  });

  it('takes a page off the strip and steps back when it was in front', () => {
    const store = useWorkspaceStore.getState();
    store.openView('a', 'console');
    store.closeView('a', 'console');
    const state = useWorkspaceStore.getState();
    expect(state.strips.a).toEqual(['info', 'status', 'keys']);
    expect(state.views.a).toBe('info');
  });

  it('keeps the last page on the strip even when it is in front', () => {
    useWorkspaceStore.setState({ strips: { a: ['keys'] }, views: { a: 'keys' } });
    useWorkspaceStore.getState().closeView('a', 'keys');
    expect(useWorkspaceStore.getState().strips.a).toEqual(['keys']);
    expect(useWorkspaceStore.getState().views.a).toBe('keys');
  });

  it('takes every other page off the strip and keeps the one in front', () => {
    const store = useWorkspaceStore.getState();
    store.openView('a', 'monitor');
    store.closeOtherViews('a', 'monitor');
    const state = useWorkspaceStore.getState();
    expect(state.strips.a).toEqual(['monitor']);
    expect(state.views.a).toBe('monitor');
    // The closed pages stay mounted, so coming back to one shows what it held.
    expect(state.visited.a).toEqual(['monitor']);
  });

  it('leaves a strip that already holds only that page untouched', () => {
    useWorkspaceStore.setState({ strips: { a: ['keys'] }, views: { a: 'keys' } });
    const before = useWorkspaceStore.getState().strips;
    useWorkspaceStore.getState().closeOtherViews('a', 'keys');
    expect(useWorkspaceStore.getState().strips).toBe(before);
  });

  it('moves a page within the strip and keeps the rest in place', () => {
    useWorkspaceStore.setState({ strips: { a: ['info', 'keys', 'console'] } });
    useWorkspaceStore.getState().moveView('a', 'console', 0);
    expect(useWorkspaceStore.getState().strips.a).toEqual(['console', 'info', 'keys']);

    // A target past the end lands at the end, and a page off the strip is left
    // where it is.
    useWorkspaceStore.getState().moveView('a', 'console', 99);
    expect(useWorkspaceStore.getState().strips.a).toEqual(['info', 'keys', 'console']);
    useWorkspaceStore.getState().moveView('a', 'monitor', 0);
    expect(useWorkspaceStore.getState().strips.a).toEqual(['info', 'keys', 'console']);
  });

  it('remembers a strip across launches and drops pages it cannot read', async () => {
    const storage = installStorage();
    vi.resetModules();
    const first = await import('./workspace');
    first.useWorkspaceStore.getState().openView('a', 'slowlog');
    expect(JSON.parse(storage.getItem('rediscat.subTabStrips') ?? '')).toEqual({
      a: [...DEFAULT_STRIP, 'slowlog'],
    });

    storage.setItem(
      'rediscat.subTabStrips',
      JSON.stringify({ a: ['keys', 'nope', 'keys'], b: 'x', c: [] }),
    );
    vi.resetModules();
    const stored = await import('./workspace');
    expect(stored.useWorkspaceStore.getState().strips).toEqual({ a: ['keys'] });
  });

  it('resumes the page a connection was left on when its tab opens again', () => {
    const store = useWorkspaceStore.getState();
    store.openTab('a');
    store.setView('a', 'slowlog');
    store.closeTab('a');
    // The page outlives the tab, so the store still knows where it was left.
    expect(useWorkspaceStore.getState().pages.a).toBe('slowlog');

    useWorkspaceStore.getState().openTab('a');
    expect(useWorkspaceStore.getState().views.a).toBe('slowlog');
  });

  it('writes down the page in front when the tab closes', () => {
    // A tab can be shown on a page its store never saw set — the page it was
    // re-seeded on. Closing it is still what fixes the page for the next open.
    useWorkspaceStore.setState({ tabIds: ['a'], activeId: 'a', views: { a: 'monitor' } });
    useWorkspaceStore.getState().closeTab('a');
    expect(useWorkspaceStore.getState().pages.a).toBe('monitor');

    useWorkspaceStore.getState().openTab('a');
    expect(useWorkspaceStore.getState().views.a).toBe('monitor');
  });

  it('never remembers the info page, which every idle tab shows', () => {
    const store = useWorkspaceStore.getState();
    store.openTab('a');
    store.setView('a', 'info');
    expect(useWorkspaceStore.getState().pages.a).toBeUndefined();

    // A visit to info leaves the page the reader actually worked on in place.
    store.setView('a', 'monitor');
    store.setView('a', 'info');
    store.closeTab('a');
    expect(useWorkspaceStore.getState().pages.a).toBe('monitor');
  });

  it('remembers the page per connection across launches and drops unreadable entries', async () => {
    const storage = installStorage();
    vi.resetModules();
    const first = await import('./workspace');
    first.useWorkspaceStore.getState().setView('a', 'console');
    expect(JSON.parse(storage.getItem('rediscat.subTabPages') ?? '')).toEqual({ a: 'console' });

    storage.setItem(
      'rediscat.subTabPages',
      JSON.stringify({ a: 'console', b: 'nope', c: 7, d: 'info' }),
    );
    vi.resetModules();
    const stored = await import('./workspace');
    expect(stored.useWorkspaceStore.getState().pages).toEqual({ a: 'console' });
  });
});
