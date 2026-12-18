import { create } from 'zustand';

import { api } from '../lib/ipc';
import type { ConnectionGroup, ConnectionProfile } from '../lib/types';
import { useConnectionStore } from './connections';

/**
 * The connection group tree. Groups are first-class, self-referential nodes
 * (unbounded nesting); a connection's `group` field holds the id of the node
 * it sits under. Mutations refresh the store from the backend, and anything
 * that changes group membership (`move`, `remove`, `assign`) also reloads the
 * connection list so the sidebar and dialogs stay consistent.
 */
interface GroupState {
  groups: ConnectionGroup[];
  loading: boolean;
  load: () => Promise<void>;
  create: (name: string, parentId: string | null) => Promise<ConnectionGroup>;
  rename: (id: string, name: string) => Promise<void>;
  /** Reparent a group; refuses moves that would create a cycle. */
  move: (id: string, parentId: string | null) => Promise<void>;
  /** Delete a group, promoting children to its parent and un-grouping its connections. */
  remove: (id: string) => Promise<void>;
  assign: (connectionId: string, groupId: string | null) => Promise<void>;
}

export const useGroupStore = create<GroupState>((set, get) => ({
  groups: [],
  loading: true,
  load: async () => {
    set({ loading: true });
    try {
      const groups = await api.listGroups();
      set({ groups, loading: false });
    } catch {
      set({ loading: false });
    }
  },
  create: async (name, parentId) => {
    const group = await api.createGroup({ name, parentId });
    await get().load();
    return group;
  },
  rename: async (id, name) => {
    await api.renameGroup(id, name);
    await get().load();
  },
  move: async (id, parentId) => {
    if (parentId && isDescendant(get().groups, id, parentId)) {
      throw new Error('cannot move a group into its own subtree');
    }
    await api.moveGroup(id, parentId);
    await Promise.all([get().load(), useConnectionStore.getState().load()]);
  },
  remove: async (id) => {
    await api.deleteGroup(id);
    await Promise.all([get().load(), useConnectionStore.getState().load()]);
  },
  assign: async (connectionId, groupId) => {
    await api.setConnectionGroup(connectionId, groupId);
    await useConnectionStore.getState().load();
  },
}));

/** A resolved subtree node: a group plus its child groups and direct connections. */
export interface GroupNode {
  group: ConnectionGroup;
  children: GroupNode[];
  connections: ConnectionProfile[];
}

export interface GroupedConnections {
  roots: GroupNode[];
  ungrouped: ConnectionProfile[];
}

/** Attach connections to their group node and nest groups by `parentId`. */
export function buildGroupTree(
  groups: ConnectionGroup[],
  profiles: ConnectionProfile[],
): GroupedConnections {
  const nodes = new Map<string, GroupNode>();
  for (const group of groups) {
    nodes.set(group.id, { group, children: [], connections: [] });
  }
  const byId = new Map(groups.map((group) => [group.id, group]));
  const roots: GroupNode[] = [];
  const ungrouped: ConnectionProfile[] = [];

  for (const profile of profiles) {
    const owner = profile.group && byId.has(profile.group) ? profile.group : null;
    if (owner) {
      nodes.get(owner)!.connections.push(profile);
    } else {
      ungrouped.push(profile);
    }
  }

  for (const group of groups) {
    const node = nodes.get(group.id)!;
    const parent = group.parentId ? nodes.get(group.parentId) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sort = (list: GroupNode[]) => {
    list.sort((a, b) => a.group.sort - b.group.sort || a.group.name.localeCompare(b.group.name));
    list.forEach((entry) => sort(entry.children));
  };
  sort(roots);

  return { roots, ungrouped };
}

/* The filter above leaves every group in place, whether or not anything was
   filed under it. A filtered view — a search over the rail — wants the other
   shape: only the branches a match actually sits on, with no empty leaf left
   hanging off them. */
export function pruneGroupTree(tree: GroupedConnections): GroupedConnections {
  const keep = (node: GroupNode): GroupNode | null => {
    const children = node.children.map(keep).filter((child): child is GroupNode => child !== null);
    if (node.connections.length === 0 && children.length === 0) {
      return null;
    }
    return { group: node.group, children, connections: node.connections };
  };
  return {
    roots: tree.roots.map(keep).filter((node): node is GroupNode => node !== null),
    ungrouped: tree.ungrouped,
  };
}

/** True when `candidateId` is `ancestorId` itself or lives inside its subtree. */
export function isDescendant(
  groups: ConnectionGroup[],
  ancestorId: string,
  candidateId: string,
): boolean {
  const parentOf = new Map(groups.map((group) => [group.id, group.parentId]));
  let cursor: string | null | undefined = candidateId;
  while (cursor) {
    if (cursor === ancestorId) {
      return true;
    }
    cursor = parentOf.get(cursor) ?? null;
  }
  return false;
}

/** Depth-first order of every group id, for defaulting the expanded set. */
export function flattenGroupIds(roots: GroupNode[]): string[] {
  const ids: string[] = [];
  const walk = (list: GroupNode[]) => {
    for (const node of list) {
      ids.push(node.group.id);
      walk(node.children);
    }
  };
  walk(roots);
  return ids;
}
