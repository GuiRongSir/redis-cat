import { beforeEach, describe, expect, it } from 'vitest';

import { useInspectorStore } from './inspector';
import { useKeyspaceStore } from './keyspace';
import { useUiStore } from './ui';
import { useValueStore } from './value';

/** Seed an entry so `forgetEntry` has something to drop. */
function seedEntry(connectionId: string, db: number, key: string) {
  const id = `${connectionId}\u0000${db}\u0000${key}`;
  useValueStore.setState((state) => ({
    entries: {
      ...state.entries,
      [id]: {
        connectionId,
        key,
        db,
        envelope: null,
        loading: false,
        saving: false,
        error: null,
      },
    },
  }));
  return id;
}

const tabsOf = (connectionId = 'a') =>
  useInspectorStore.getState().byConn[connectionId]?.tabs.map((tab) => tab.key) ?? [];
const activeKey = (connectionId = 'a') => {
  const state = useInspectorStore.getState().byConn[connectionId];
  return state?.tabs.find((tab) => tab.id === state.activeId)?.key ?? null;
};

describe('inspector store', () => {
  beforeEach(() => {
    useInspectorStore.setState({ byConn: {}, unsaved: {} });
    useValueStore.setState({ entries: {} });
    useKeyspaceStore.setState({ conns: {}, dbs: {} });
    useUiStore.setState({ inspectorTabLimit: 16, inspectorUnlimited: false });
    useKeyspaceStore.getState().ensureConn('a', 0);
  });

  it('opens a tab and focuses it', () => {
    const result = useInspectorStore.getState().open('a', 0, 'one');
    expect(result.status).toBe('opened');
    expect(tabsOf()).toEqual(['one']);
    expect(activeKey()).toBe('one');
  });

  it('focuses the existing tab instead of opening the same key twice', () => {
    const { open } = useInspectorStore.getState();
    open('a', 0, 'one');
    open('a', 0, 'two');
    const again = open('a', 0, 'one');
    expect(again.status).toBe('focused');
    expect(tabsOf()).toEqual(['one', 'two']);
    expect(activeKey()).toBe('one');
  });

  it('treats the same key in another db as its own tab', () => {
    const { open } = useInspectorStore.getState();
    open('a', 0, 'shared');
    open('a', 3, 'shared');
    expect(tabsOf()).toEqual(['shared', 'shared']);
    expect(useInspectorStore.getState().byConn.a.tabs.map((tab) => tab.db)).toEqual([0, 3]);
  });

  it('refuses to open past the cap and keeps the current tab in front', () => {
    const limit = 3;
    useUiStore.setState({ inspectorTabLimit: limit });
    const { open } = useInspectorStore.getState();
    for (let index = 0; index < limit; index += 1) {
      open('a', 0, `k${index}`);
    }
    const overflow = open('a', 0, 'overflow');
    expect(overflow.status).toBe('limit');
    expect(overflow.status === 'limit' && overflow.limit).toBe(limit);
    expect(overflow.status === 'limit' && overflow.active?.key).toBe(`k${limit - 1}`);
    expect(tabsOf()).toHaveLength(limit);
  });

  it('lets a cap of one hold a single tab', () => {
    useUiStore.setState({ inspectorTabLimit: 1 });
    const { open } = useInspectorStore.getState();
    expect(open('a', 0, 'only').status).toBe('opened');
    expect(open('a', 0, 'second').status).toBe('limit');
    expect(tabsOf()).toEqual(['only']);
  });

  it('ignores the cap while the unlimited switch is on', () => {
    useUiStore.setState({ inspectorTabLimit: 1, inspectorUnlimited: true });
    const { open } = useInspectorStore.getState();
    for (let index = 0; index < 5; index += 1) {
      expect(open('a', 0, `k${index}`).status).toBe('opened');
    }
    expect(tabsOf()).toHaveLength(5);
  });

  it('closes the active tab onto its left neighbour', () => {
    const { open, close } = useInspectorStore.getState();
    open('a', 0, 'one');
    open('a', 0, 'two');
    const last = open('a', 0, 'three');
    if (last.status === 'limit') {
      throw new Error('unexpected cap');
    }
    close('a', last.tab.id);
    expect(tabsOf()).toEqual(['one', 'two']);
    expect(activeKey()).toBe('two');
    expect(useKeyspaceStore.getState().conns.a?.selectedKey?.key).toBe('two');
  });

  it('closes the leftmost active tab onto its right neighbour', () => {
    const { open, close } = useInspectorStore.getState();
    const first = open('a', 0, 'one');
    open('a', 0, 'two');
    if (first.status === 'limit') {
      throw new Error('unexpected cap');
    }
    close('a', first.tab.id);
    expect(tabsOf()).toEqual(['two']);
    expect(activeKey()).toBe('two');
  });

  it('drops the selection when the last tab closes', () => {
    const { open, close } = useInspectorStore.getState();
    const only = open('a', 0, 'solo');
    if (only.status === 'limit') {
      throw new Error('unexpected cap');
    }
    close('a', only.tab.id);
    expect(tabsOf()).toEqual([]);
    expect(useInspectorStore.getState().byConn.a?.activeId).toBeNull();
    expect(useKeyspaceStore.getState().conns.a?.selectedKey).toBeNull();
  });

  it('closing a background tab leaves the active one and the highlight alone', () => {
    const { open, close } = useInspectorStore.getState();
    open('a', 0, 'one');
    const second = open('a', 0, 'two');
    open('a', 0, 'three');
    useKeyspaceStore.getState().selectKey('a', 0, 'three');
    if (second.status === 'limit') {
      throw new Error('unexpected cap');
    }
    close('a', second.tab.id);
    expect(activeKey()).toBe('three');
    expect(useKeyspaceStore.getState().conns.a?.selectedKey?.key).toBe('three');
  });

  it('close drops the cached value of the tab it closes only', () => {
    const { open, close } = useInspectorStore.getState();
    const first = open('a', 0, 'one');
    const second = open('a', 0, 'two');
    const firstId = seedEntry('a', 0, 'one');
    const secondId = seedEntry('a', 0, 'two');
    if (first.status === 'limit' || second.status === 'limit') {
      throw new Error('unexpected cap');
    }
    close('a', first.tab.id);
    expect(useValueStore.getState().entries[firstId]).toBeUndefined();
    expect(useValueStore.getState().entries[secondId]).toBeDefined();
  });

  it('closeKey closes the matching tab by key and db', () => {
    const { open, closeKey } = useInspectorStore.getState();
    open('a', 0, 'keep');
    open('a', 2, 'gone');
    closeKey('a', 2, 'gone');
    expect(tabsOf()).toEqual(['keep']);
    expect(useValueStore.getState().entries['a\u00002\u0000gone']).toBeUndefined();
  });

  it('closeKey without a tab clears the selection', () => {
    useInspectorStore.getState().closeKey('a', 0, 'never-opened');
    expect(tabsOf()).toEqual([]);
    expect(useKeyspaceStore.getState().conns.a?.selectedKey).toBeNull();
  });

  it('closeOthers keeps one tab and drops every other cached value', () => {
    const { open, closeOthers } = useInspectorStore.getState();
    open('a', 0, 'one');
    const keep = open('a', 0, 'two');
    open('a', 0, 'three');
    const oneId = seedEntry('a', 0, 'one');
    const twoId = seedEntry('a', 0, 'two');
    if (keep.status === 'limit') {
      throw new Error('unexpected cap');
    }
    closeOthers('a', keep.tab.id);
    expect(tabsOf()).toEqual(['two']);
    expect(activeKey()).toBe('two');
    expect(useValueStore.getState().entries[oneId]).toBeUndefined();
    expect(useValueStore.getState().entries[twoId]).toBeDefined();
  });

  it('closeAll empties the strip and the selection', () => {
    const { open, closeAll } = useInspectorStore.getState();
    open('a', 0, 'one');
    open('a', 1, 'two');
    const oneId = seedEntry('a', 0, 'one');
    closeAll('a');
    expect(tabsOf()).toEqual([]);
    expect(useValueStore.getState().entries[oneId]).toBeUndefined();
    expect(useKeyspaceStore.getState().conns.a?.selectedKey).toBeNull();
  });

  it('moves a tab forward to the seat it was dropped on', () => {
    const { open, move } = useInspectorStore.getState();
    const first = open('a', 0, 'one');
    open('a', 0, 'two');
    open('a', 0, 'three');
    if (first.status === 'limit') {
      throw new Error('unexpected cap');
    }
    // The index counts the tabs that stay, so the carried one is already out.
    move('a', first.tab.id, 2);
    expect(tabsOf()).toEqual(['two', 'three', 'one']);
  });

  it('moves a tab backward without shifting the others', () => {
    const { open, move } = useInspectorStore.getState();
    open('a', 0, 'one');
    open('a', 0, 'two');
    const last = open('a', 0, 'three');
    if (last.status === 'limit') {
      throw new Error('unexpected cap');
    }
    move('a', last.tab.id, 0);
    expect(tabsOf()).toEqual(['three', 'one', 'two']);
  });

  it('clamps a move to the ends of the strip', () => {
    const { open, move } = useInspectorStore.getState();
    const first = open('a', 0, 'one');
    open('a', 0, 'two');
    const last = open('a', 0, 'three');
    if (first.status === 'limit' || last.status === 'limit') {
      throw new Error('unexpected cap');
    }
    move('a', last.tab.id, 99);
    expect(tabsOf()).toEqual(['one', 'two', 'three']);
    move('a', first.tab.id, -4);
    expect(tabsOf()).toEqual(['one', 'two', 'three']);
    move('a', first.tab.id, 99);
    expect(tabsOf()).toEqual(['two', 'three', 'one']);
  });

  it('a move leaves the tab in front and its draft alone', () => {
    const { open, move, setUnsaved } = useInspectorStore.getState();
    const first = open('a', 0, 'one');
    const second = open('a', 0, 'two');
    if (first.status === 'limit' || second.status === 'limit') {
      throw new Error('unexpected cap');
    }
    setUnsaved(second.tab.id, true);
    move('a', first.tab.id, 1);
    expect(tabsOf()).toEqual(['two', 'one']);
    expect(activeKey()).toBe('two');
    expect(useInspectorStore.getState().unsaved).toEqual({ [second.tab.id]: true });
  });

  it('ignores a move for a tab or connection it cannot find', () => {
    const { open, move } = useInspectorStore.getState();
    open('a', 0, 'one');
    open('a', 0, 'two');
    move('a', 'missing', 0);
    move('nobody', 'missing', 0);
    expect(tabsOf()).toEqual(['one', 'two']);
    expect(useInspectorStore.getState().byConn.nobody).toBeUndefined();
  });

  it('retarget moves a tab to the renamed key in place', () => {
    const { open, retarget } = useInspectorStore.getState();
    const tab = open('a', 0, 'old');
    if (tab.status === 'limit') {
      throw new Error('unexpected cap');
    }
    retarget('a', tab.tab.id, 5, 'new');
    const stored = useInspectorStore.getState().byConn.a.tabs;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual({ id: tab.tab.id, db: 5, key: 'new' });
  });

  it('keeps one strip per connection', () => {
    const { open } = useInspectorStore.getState();
    open('a', 0, 'mine');
    open('b', 0, 'theirs');
    expect(tabsOf('a')).toEqual(['mine']);
    expect(tabsOf('b')).toEqual(['theirs']);
  });

  it('forget drops a whole connection without touching the others', () => {
    const { open, forget } = useInspectorStore.getState();
    open('a', 0, 'mine');
    open('b', 0, 'theirs');
    seedEntry('a', 0, 'mine');
    forget('a');
    expect(useInspectorStore.getState().byConn.a).toBeUndefined();
    expect(tabsOf('b')).toEqual(['theirs']);
    expect(useValueStore.getState().entries['a\u00000\u0000mine']).toBeUndefined();
  });

  it('records which tabs hold an unsaved draft, and only those', () => {
    const { open, setUnsaved } = useInspectorStore.getState();
    const first = open('a', 0, 'one');
    const second = open('a', 0, 'two');
    if (first.status === 'limit' || second.status === 'limit') {
      throw new Error('unexpected cap');
    }
    setUnsaved(first.tab.id, true);
    expect(useInspectorStore.getState().unsaved).toEqual({ [first.tab.id]: true });

    // Writing the draft ends the mark; the tab itself stays open.
    setUnsaved(first.tab.id, false);
    expect(useInspectorStore.getState().unsaved).toEqual({});
  });

  it('drops the mark with the tab that carried it', () => {
    const { open, setUnsaved, close } = useInspectorStore.getState();
    const opened = open('a', 0, 'one');
    if (opened.status === 'limit') {
      throw new Error('unexpected cap');
    }
    setUnsaved(opened.tab.id, true);
    close('a', opened.tab.id);
    expect(useInspectorStore.getState().unsaved).toEqual({});
  });

  it('clears every mark when the strip closes all', () => {
    const { open, setUnsaved, closeAll } = useInspectorStore.getState();
    const first = open('a', 0, 'one');
    const second = open('a', 0, 'two');
    if (first.status === 'limit' || second.status === 'limit') {
      throw new Error('unexpected cap');
    }
    setUnsaved(first.tab.id, true);
    setUnsaved(second.tab.id, true);
    closeAll('a');
    expect(useInspectorStore.getState().unsaved).toEqual({});
  });
});
