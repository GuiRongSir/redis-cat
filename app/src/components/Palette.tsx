import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from 'antd';
import {
  Activity,
  BellRing,
  Clock,
  Database,
  FileSearch,
  GitCompare,
  Languages,
  ListFilter,
  Moon,
  PanelLeftClose,
  Plus,
  Radar,
  Radio,
  ScanLine,
  Server,
  Settings,
  ShieldCheck,
  Sun,
  TerminalSquare,
  Timer,
  Waypoints,
} from 'lucide-react';

import { defaultDb } from '../lib/cluster';
import type { ConnectionMode, ConnectionProfile } from '../lib/types';
import { formatProfileEndpoint } from '../lib/format';
import { useUiStore } from '../store/ui';
import type { ActivePanel } from '../store/ui';
import { useWorkspaceStore } from '../store/workspace';
import type { TabView } from '../store/workspace';
import { Modal } from './ui';

type PaletteGroup = 'actions' | 'views' | 'panels' | 'connections';

interface PaletteAction {
  id: string;
  group: PaletteGroup;
  label: string;
  hint: string | null;
  icon: ReactNode;
  run: () => void;
}

interface PaletteProps {
  open: boolean;
  onClose: () => void;
  profiles: ConnectionProfile[];
  hasSession: boolean;
  activeMode: ConnectionMode | null;
  onCreate: () => void;
  onOpenConnection: (profile: ConnectionProfile) => void;
}

/** How many rows the list ever shows; the rest stay behind the query. */
const MAX_ROWS = 16;

/** Connection sub-pages, in the same order as the tab strip. */
const VIEWS: { id: TabView; icon: typeof Activity; session: boolean; only?: ConnectionMode[] }[] = [
  { id: 'info', icon: Server, session: false },
  { id: 'status', icon: Activity, session: true },
  { id: 'keys', icon: Database, session: true },
  { id: 'console', icon: TerminalSquare, session: true },
  { id: 'pubsub', icon: Radio, session: true },
  { id: 'notify', icon: BellRing, session: true },
  { id: 'monitor', icon: ScanLine, session: true },
  { id: 'slowlog', icon: Timer, session: true },
  { id: 'acl', icon: ShieldCheck, session: true, only: ['standalone', 'sentinel'] },
  { id: 'cluster', icon: Waypoints, session: true, only: ['cluster'] },
  { id: 'sentinel', icon: Radar, session: true, only: ['sentinel'] },
];

/** Sidebar modules, matching the activity rail. */
const PANELS: { id: ActivePanel; icon: typeof Activity }[] = [
  { id: 'history', icon: Clock },
  { id: 'tasks', icon: ListFilter },
  { id: 'rdb', icon: FileSearch },
  { id: 'compare', icon: GitCompare },
];

/**
 * ⌘K palette: a single keyboard entry point for connections, connection pages,
 * sidebar modules and global actions. Rows are rendered directly rather than
 * through a menu so every entry always shows its title beside the icon.
 */
export function Palette({
  open,
  onClose,
  profiles,
  hasSession,
  activeMode,
  onCreate,
  onOpenConnection,
}: PaletteProps) {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const toggleTheme = useUiStore((state) => state.toggleTheme);
  const toggleLocale = useUiStore((state) => state.toggleLocale);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const setActivePanel = useUiStore((state) => state.setActivePanel);
  const showWorkspace = useUiStore((state) => state.showWorkspace);
  const activeId = useWorkspaceStore((state) => state.activeId);
  const openView = useWorkspaceStore((state) => state.openView);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const openPage = useCallback(
    (view: TabView) => {
      if (!activeId) return;
      showWorkspace();
      openView(activeId, view);
    },
    [activeId, openView, showWorkspace],
  );

  const actions = useMemo<PaletteAction[]>(() => {
    const globalActions: PaletteAction[] = [
      {
        id: 'new-connection',
        group: 'actions',
        label: t('palette.newConnection'),
        hint: '⌘N',
        icon: <Plus size={15} aria-hidden="true" />,
        run: onCreate,
      },
      {
        id: 'settings',
        group: 'actions',
        label: t('palette.openSettings'),
        hint: null,
        icon: <Settings size={15} aria-hidden="true" />,
        run: () => setActivePanel('settings'),
      },
      {
        id: 'theme',
        group: 'actions',
        label: theme === 'dark' ? t('palette.lightMode') : t('palette.darkMode'),
        hint: null,
        icon: theme === 'dark' ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />,
        run: toggleTheme,
      },
      {
        id: 'locale',
        group: 'actions',
        label: t('palette.switchLanguage'),
        hint: null,
        icon: <Languages size={15} aria-hidden="true" />,
        run: toggleLocale,
      },
      {
        id: 'sidebar',
        group: 'actions',
        label: t('palette.toggleSidebar'),
        hint: null,
        icon: <PanelLeftClose size={15} aria-hidden="true" />,
        run: toggleSidebar,
      },
    ];

    const viewActions: PaletteAction[] = VIEWS.filter(
      (view) => (!view.session || hasSession) && (!view.only || (activeMode && view.only.includes(activeMode))),
    ).map((view) => ({
      id: `view-${view.id}`,
      group: 'views',
      label: t('palette.openView', { name: t(`subTabs.${view.id}`) }),
      hint: null,
      icon: <view.icon size={15} aria-hidden="true" />,
      run: () => openPage(view.id),
    }));

    const panelActions: PaletteAction[] = PANELS.map((panel) => ({
      id: `panel-${panel.id}`,
      group: 'panels',
      label: t('palette.openPanel', { name: t(`rail.${panel.id}`) }),
      hint: null,
      icon: <panel.icon size={15} aria-hidden="true" />,
      run: () => setActivePanel(panel.id),
    }));

    const connectionActions: PaletteAction[] = profiles.map((profile) => ({
      id: `conn-${profile.id}`,
      group: 'connections',
      label: profile.name,
      hint: formatProfileEndpoint(profile, defaultDb(profile.mode, profile.db)),
      icon: <Database size={15} aria-hidden="true" />,
      run: () => onOpenConnection(profile),
    }));

    return [...globalActions, ...viewActions, ...panelActions, ...connectionActions];
  }, [
    t,
    theme,
    hasSession,
    activeMode,
    profiles,
    onCreate,
    toggleTheme,
    toggleLocale,
    toggleSidebar,
    setActivePanel,
    onOpenConnection,
    openPage,
  ]);

  const needle = query.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      (
        needle
          ? actions.filter((action) => `${action.label} ${action.hint ?? ''}`.toLocaleLowerCase().includes(needle))
          : actions
      ).slice(0, MAX_ROWS),
    [actions, needle],
  );

  useEffect(() => {
    setCursor(0);
  }, [needle]);

  const current = visible[Math.min(cursor, Math.max(visible.length - 1, 0))];

  const move = useCallback(
    (step: number) => {
      setCursor((index) => (visible.length === 0 ? 0 : (index + step + visible.length) % visible.length));
    },
    [visible.length],
  );

  useEffect(() => {
    listRef.current?.querySelector('.palette__row--active')?.scrollIntoView({ block: 'nearest' });
  }, [current?.id]);

  function execute(action: PaletteAction | undefined) {
    if (!action) return;
    onClose();
    setQuery('');
    action.run();
  }

  const groupTitles: Record<PaletteGroup, string> = {
    actions: t('palette.groupActions'),
    views: t('palette.groupViews'),
    panels: t('palette.groupPanels'),
    connections: t('palette.groupConnections'),
  };
  const groupOrder: PaletteGroup[] = ['actions', 'views', 'panels', 'connections'];

  return (
    <Modal open={open} onClose={onClose} labelledBy="palette-title" className="palette">
      <div className="modal__panel">
        <h2 id="palette-title" className="sr-only">
          {t('palette.title')}
        </h2>
        <div className="palette__search">
          <Input.Search
            data-autofocus
            variant="borderless"
            value={query}
            placeholder={t('palette.placeholder')}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('palette.title')}
            onChange={(event) => setQuery(event.target.value)}
            onSearch={() => execute(current)}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                move(1);
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                move(-1);
              }
            }}
          />
        </div>
        <div className="palette__list" ref={listRef}>
          {visible.length > 0 ? (
            groupOrder.map((group) => {
              const rows = visible.filter((action) => action.group === group);
              if (rows.length === 0) return null;
              return (
                <div className="palette__group" key={group}>
                  <div className="palette__group-title">{groupTitles[group]}</div>
                  {rows.map((action) => {
                    const index = visible.indexOf(action);
                    return (
                      <button
                        type="button"
                        key={action.id}
                        className={`palette__row${current?.id === action.id ? ' palette__row--active' : ''}`}
                        onMouseEnter={() => setCursor(index)}
                        onClick={() => execute(action)}
                      >
                        <span className="palette__icon">{action.icon}</span>
                        <span className="palette__text">{action.label}</span>
                        {action.hint ? <span className="palette__hint mono">{action.hint}</span> : null}
                      </button>
                    );
                  })}
                </div>
              );
            })
          ) : (
            <p className="palette__empty">{t('palette.noMatches')}</p>
          )}
        </div>
      </div>
    </Modal>
  );
}
