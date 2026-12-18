import {
  ClipboardCheck,
  Clock,
  Database,
  FileSearch,
  GitCompare,
  Settings,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useUiStore, type ActivePanel } from '../store/ui';

interface RailEntry {
  panel: ActivePanel;
  icon: LucideIcon;
  labelKey: string;
}

const TOP_ENTRIES: RailEntry[] = [
  { panel: 'connections', icon: Database, labelKey: 'rail.connections' },
  { panel: 'history', icon: Clock, labelKey: 'rail.history' },
  { panel: 'tasks', icon: ClipboardCheck, labelKey: 'rail.tasks' },
  { panel: 'rdb', icon: FileSearch, labelKey: 'rail.rdb' },
  { panel: 'compare', icon: GitCompare, labelKey: 'rail.compare' },
];

const BOTTOM_ENTRIES: RailEntry[] = [
  { panel: 'settings', icon: Settings, labelKey: 'rail.settings' },
];

/**
 * Persistent icon rail pinned to the far left. Each entry switches the panel
 * shown beside it; the workspace to the right never changes with the rail.
 */
export function ActivityRail() {
  const { t } = useTranslation();
  const activePanel = useUiStore((state) => state.activePanel);
  const setActivePanel = useUiStore((state) => state.setActivePanel);

  function renderItem(entry: RailEntry) {
    const Icon = entry.icon;
    const active = activePanel === entry.panel;
    const label = t(entry.labelKey);
    return (
      <button
        key={entry.panel}
        type="button"
        className={`rail__item${active ? ' rail__item--active' : ''}`}
        aria-label={label}
        data-tooltip={label}
        aria-current={active ? 'page' : undefined}
        onClick={() => setActivePanel(entry.panel)}
      >
        <Icon size={18} aria-hidden="true" />
      </button>
    );
  }

  return (
    <nav className="rail" aria-label={t('rail.label')} data-tauri-drag-region="deep">
      <div className="rail__group">{TOP_ENTRIES.map(renderItem)}</div>
      <div className="rail__group rail__group--bottom">{BOTTOM_ENTRIES.map(renderItem)}</div>
    </nav>
  );
}
