import { BellRing, Bolt, Database, Layers, Server, X } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { IconButton } from './ui';

/**
 * The glyph each group of the subscription carries.
 *
 * The rail of a panel and the tab that opens it are the same groups, so the
 * marks belong to the group rather than to whichever panel is drawing it.
 */
export const NOTIFY_GROUP_ICONS: Record<
  'source' | 'dbs' | 'events' | 'server' | 'buffer',
  ReactNode
> = {
  source: <BellRing size={13} aria-hidden="true" />,
  dbs: <Database size={13} aria-hidden="true" />,
  events: <Bolt size={13} aria-hidden="true" />,
  server: <Server size={13} aria-hidden="true" />,
  buffer: <Layers size={13} aria-hidden="true" />,
};

/** One entry on a panel's rail: the group, and what it currently stands at. */
export interface NotifyPanelTab<K extends string> {
  key: K;
  label: string;
  /** Optional line under the name, so the rail answers without opening a group. */
  meta?: string;
  icon: ReactNode;
}

interface NotifyPanelProps<K extends string> {
  title: string;
  tabs: NotifyPanelTab<K>[];
  active: K;
  onTab: (key: K) => void;
  onClose: () => void;
  /** The chosen group's controls. */
  children: ReactNode;
  /** What the panel commits with, drawn at its foot — a panel of controls that
   *  are only drafts has nowhere else to put them. */
  footer?: ReactNode;
}

/**
 * The shell both subscription panels wear: a title, a rail of groups on the
 * left, the chosen group on the right.
 *
 * The settings gear and the rail's filter ask about the same three decisions,
 * so they are read the same way — off a rail, one group at a time, the shape
 * the connection form uses. Only the groups differ: the settings panel adds the
 * server's setting and the size of the record, the filter stops at the three.
 *
 * Escape is claimed here rather than by either caller: the popup is mounted
 * only while it is open, so a listener that lives as long as the mount is a
 * listener that lives as long as the panel — and claiming the key keeps the
 * module page behind from closing with it.
 */
export function NotifyPanel<K extends string>({
  title,
  tabs,
  active,
  onTab,
  onClose,
  children,
  footer,
}: NotifyPanelProps<K>) {
  const { t } = useTranslation();
  const current = tabs.find((entry) => entry.key === active) ?? tabs[0];

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div className="ksn-set" role="dialog" aria-label={title}>
      <div className="ksn-set__head">
        <span className="ksn-set__title">{title}</span>
        <IconButton label={t('common.close')} onClick={onClose}>
          <X size={13} aria-hidden="true" />
        </IconButton>
      </div>

      <div className="ksn-set__split">
        <nav className="ksn-set__nav" role="tablist" aria-label={title}>
          {tabs.map((entry) => (
            <button
              key={entry.key}
              type="button"
              role="tab"
              aria-selected={entry.key === active}
              className={`ksn-set__nav-item${entry.key === active ? ' is-active' : ''}`}
              onClick={() => onTab(entry.key)}
            >
              <span className="ksn-set__nav-label">
                <span className="ksn-set__nav-icon">{entry.icon}</span>
                {entry.label}
              </span>
              {entry.meta ? <span className="ksn-set__nav-meta">{entry.meta}</span> : null}
            </button>
          ))}
        </nav>

        <div
          className="ksn-set__pane"
          role="tabpanel"
          aria-label={current ? current.label : title}
        >
          {children}
        </div>
      </div>

      {footer ? <div className="ksn-set__foot">{footer}</div> : null}
    </div>
  );
}
