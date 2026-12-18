import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/ipc';
import type { ConnectionGroup, ConnectionProfile } from '../lib/types';
import { emptyProfile } from '../lib/types';
import { useConnectionStore } from './connections';
import {
  buildGroupTree,
  flattenGroupIds,
  isDescendant,
  pruneGroupTree,
  useGroupStore,
} from './groups';

vi.mock('../lib/ipc', () => ({
  api: {
    listGroups: vi.fn(),
    createGroup: vi.fn(),
    renameGroup: vi.fn(),
    moveGroup: vi.fn(),
    deleteGroup: vi.fn(),
    setConnectionGroup: vi.fn(),
    listConnections: vi.fn(),
  },
  toIpcError: (error: unknown) => ({
    code: 'internal',
    message: String(error),
    detail: null,
    retryable: false,
  }),
  isIpcError: () => false,
}));

function groupFixture(
  id: string,
  name: string,
  parentId: string | null,
  sort = 0,
): ConnectionGroup {
  return { id, name, parentId, sort };
}

function profileFixture(id: string, group: string | null): ConnectionProfile {
  return { ...emptyProfile(), id, name: id.toUpperCase(), group };
}

describe('buildGroupTree', () => {
  it('nests groups by parentId and files connections under their group', () => {
    const groups = [
      groupFixture('root', 'Root', null),
      groupFixture('child', 'Child', 'root'),
    ];
    const profiles = [profileFixture('a', 'root'), profileFixture('b', 'child')];

    const { roots, ungrouped } = buildGroupTree(groups, profiles);

    expect(ungrouped).toEqual([]);
    expect(roots).toHaveLength(1);
    expect(roots[0].group.id).toBe('root');
    expect(roots[0].connections.map((p) => p.id)).toEqual(['a']);
    expect(roots[0].children).toHaveLength(1);
    expect(roots[0].children[0].group.id).toBe('child');
    expect(roots[0].children[0].connections.map((p) => p.id)).toEqual(['b']);
  });

  it('routes unknown or null group ids to the ungrouped bucket', () => {
    const groups = [groupFixture('root', 'Root', null)];
    const profiles = [profileFixture('a', null), profileFixture('b', 'ghost')];

    const { roots, ungrouped } = buildGroupTree(groups, profiles);

    expect(roots).toHaveLength(1);
    expect(roots[0].connections).toEqual([]);
    expect(ungrouped.map((p) => p.id)).toEqual(['a', 'b']);
  });

  it('orders siblings by sort then name', () => {
    const groups = [
      groupFixture('b', 'Beta', null, 2),
      groupFixture('a', 'Alpha', null, 1),
      groupFixture('z', 'AAA', null, 1),
    ];

    const { roots } = buildGroupTree(groups, []);

    expect(roots.map((node) => node.group.id)).toEqual(['z', 'a', 'b']);
  });
});

describe('pruneGroupTree', () => {
  it('keeps the branch a connection sits on and drops the rest', () => {
    const groups = [
      groupFixture('root', 'Root', null),
      groupFixture('child', 'Child', 'root'),
      groupFixture('empty', 'Empty', null),
    ];
    const tree = buildGroupTree(groups, [profileFixture('a', 'root')]);

    const pruned = pruneGroupTree(tree);

    expect(pruned.roots.map((node) => node.group.id)).toEqual(['root']);
    expect(pruned.roots[0].connections.map((p) => p.id)).toEqual(['a']);
    expect(pruned.roots[0].children).toEqual([]);
  });

  it('keeps the ancestors of a match and hands the ungrouped bucket on', () => {
    const groups = [
      groupFixture('root', 'Root', null),
      groupFixture('child', 'Child', 'root'),
      groupFixture('other', 'Other', null),
    ];
    const tree = buildGroupTree(groups, [
      profileFixture('deep', 'child'),
      profileFixture('loose', null),
    ]);

    const pruned = pruneGroupTree(tree);

    expect(pruned.roots.map((node) => node.group.id)).toEqual(['root']);
    expect(pruned.roots[0].children.map((node) => node.group.id)).toEqual(['child']);
    expect(pruned.roots[0].children[0].connections.map((p) => p.id)).toEqual(['deep']);
    expect(pruned.ungrouped.map((p) => p.id)).toEqual(['loose']);
  });
});

describe('isDescendant', () => {
  const groups = [
    groupFixture('root', 'Root', null),
    groupFixture('child', 'Child', 'root'),
    groupFixture('grand', 'Grand', 'child'),
  ];

  it('treats a node as its own descendant (guards self-drop)', () => {
    expect(isDescendant(groups, 'root', 'root')).toBe(true);
  });

  it('walks up the parent chain to find the ancestor', () => {
    expect(isDescendant(groups, 'root', 'grand')).toBe(true);
    expect(isDescendant(groups, 'grand', 'root')).toBe(false);
  });
});

describe('flattenGroupIds', () => {
  it('lists every id depth-first', () => {
    const groups = [
      groupFixture('root', 'Root', null),
      groupFixture('child', 'Child', 'root'),
      groupFixture('other', 'Other', null),
    ];

    const ids = flattenGroupIds(buildGroupTree(groups, []).roots);

    // Roots share sort 0, so they order by name: "Other" before "Root".
    expect(ids).toEqual(['other', 'root', 'child']);
  });
});

describe('group store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useGroupStore.setState({ groups: [], loading: false });
    useConnectionStore.setState({ profiles: [], runtimes: {}, loading: false, error: null });
    vi.mocked(api.listConnections).mockResolvedValue([]);
  });

  it('load pulls the group list from the backend', async () => {
    vi.mocked(api.listGroups).mockResolvedValue([groupFixture('root', 'Root', null)]);

    await useGroupStore.getState().load();

    expect(api.listGroups).toHaveBeenCalled();
    expect(useGroupStore.getState().groups.map((g) => g.id)).toEqual(['root']);
  });

  it('create posts the payload then refreshes the tree', async () => {
    const created = groupFixture('new', 'New', 'parent');
    vi.mocked(api.createGroup).mockResolvedValue(created);
    vi.mocked(api.listGroups).mockResolvedValue([created]);

    const result = await useGroupStore.getState().create('New', 'parent');

    expect(api.createGroup).toHaveBeenCalledWith({ name: 'New', parentId: 'parent' });
    expect(api.listGroups).toHaveBeenCalled();
    expect(result.id).toBe('new');
    expect(useGroupStore.getState().groups.map((g) => g.id)).toEqual(['new']);
  });

  it('move refuses a cycle locally without hitting the backend', async () => {
    useGroupStore.setState({
      groups: [
        groupFixture('root', 'Root', null),
        groupFixture('child', 'Child', 'root'),
      ],
    });

    await expect(useGroupStore.getState().move('root', 'child')).rejects.toBeDefined();
    expect(api.moveGroup).not.toHaveBeenCalled();
  });

  it('move reparents and reloads both groups and connections', async () => {
    useGroupStore.setState({ groups: [groupFixture('root', 'Root', null)] });
    vi.mocked(api.moveGroup).mockResolvedValue(true);
    vi.mocked(api.listGroups).mockResolvedValue([groupFixture('root', 'Root', 'target')]);

    await useGroupStore.getState().move('root', 'target');

    expect(api.moveGroup).toHaveBeenCalledWith('root', 'target');
    expect(api.listGroups).toHaveBeenCalled();
    expect(api.listConnections).toHaveBeenCalled();
  });

  it('remove drops the group and reloads connections (promotes contents)', async () => {
    vi.mocked(api.deleteGroup).mockResolvedValue(true);
    vi.mocked(api.listGroups).mockResolvedValue([]);

    await useGroupStore.getState().remove('root');

    expect(api.deleteGroup).toHaveBeenCalledWith('root');
    expect(api.listConnections).toHaveBeenCalled();
  });

  it('assign files a connection and reloads the connection list', async () => {
    vi.mocked(api.setConnectionGroup).mockResolvedValue(true);

    await useGroupStore.getState().assign('conn-1', 'group-1');

    expect(api.setConnectionGroup).toHaveBeenCalledWith('conn-1', 'group-1');
    expect(api.listConnections).toHaveBeenCalled();
  });
});
