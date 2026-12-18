import { Network } from 'lucide-react';
import { useMemo, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import type { ConnectionGroup, ConnectionProfile } from '../lib/types';
import { buildGroupTree, type GroupNode } from '../store/groups';
import { FilterMenu, MenuDivider, MenuItem, MenuSection, MenuScroll } from './FilterMenu';
import { FolderMark } from './FolderMark';
import { Caret } from './ui';

interface ConnectionFilterMenuProps {
  profiles: ConnectionProfile[];
  groups: ConnectionGroup[];
  /** Connection id currently filtered to, or null for every connection. */
  value: string | null;
  onChange: (value: string | null) => void;
}

/**
 * Connection filter shaped like the sidebar's group tree: folders hold the
 * structure and can be folded, only connections (and "all") are choices.
 */
export function ConnectionFilterMenu({
  profiles,
  groups,
  value,
  onChange,
}: ConnectionFilterMenuProps) {
  const { t } = useTranslation();
  const tree = useMemo(() => buildGroupTree(groups, profiles), [groups, profiles]);
  // Folders start open, so the whole list is reachable in one glance.
  const [folded, setFolded] = useState<string[]>([]);

  const chosen = value ? profiles.find((profile) => profile.id === value) : null;
  const current = value ? (chosen?.name ?? t('history.deletedConn')) : t('history.scopeAll');

  function toggle(id: string) {
    setFolded((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]));
  }

  function renderNode(node: GroupNode) {
    const open = !folded.includes(node.group.id);
    return (
      <div className="fmenu__branch" key={node.group.id}>
        <button
          type="button"
          className="fmenu__folder-row"
          aria-expanded={open}
          aria-label={node.group.name}
          onClick={() => toggle(node.group.id)}
        >
          <Caret open={open} />
          {/* The menu line is tighter than a sidebar row, so it keeps its own
              12px measure — the picture is the one the connection list holds. */}
          <FolderMark scope="connections" size={12} />
          <span className="fmenu__name">{node.group.name}</span>
          {node.connections.length > 0 ? (
            <span className="fmenu__count mono">{node.connections.length}</span>
          ) : null}
        </button>
        {open ? (
          <div className="fmenu__children">
            {node.connections.map((profile) => renderLeaf(profile))}
            {node.children.map(renderNode)}
          </div>
        ) : null}
      </div>
    );
  }

  function renderLeaf(profile: ConnectionProfile) {
    return (
      <MenuItem
        key={profile.id}
        selected={value === profile.id}
        onSelect={() => onChange(profile.id)}
        icon={
          <span
            className="fmenu__dot"
            style={{ '--conn-color': profile.color } as CSSProperties}
          />
        }
      >
        {profile.name}
      </MenuItem>
    );
  }

  return (
    <FilterMenu
      label={t('history.filterConn')}
      current={current}
      icon={<Network size={12} />}
      dirty={value !== null}
      triggerClassName="filter-btn--conn"
    >
      <MenuItem
        selected={value === null}
        onSelect={() => onChange(null)}
        icon={<Network size={11} />}
      >
        {t('history.scopeAll')}
      </MenuItem>
      {tree.roots.length > 0 || tree.ungrouped.length > 0 ? (
        <>
          <MenuDivider />
          <MenuScroll>
            {tree.roots.map(renderNode)}
            {tree.ungrouped.length > 0 ? (
              <>
                <MenuSection label={t('connections.ungrouped')} />
                {tree.ungrouped.map(renderLeaf)}
              </>
            ) : null}
          </MenuScroll>
        </>
      ) : null}
    </FilterMenu>
  );
}
