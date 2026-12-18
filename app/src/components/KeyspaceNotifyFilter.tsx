import { Dropdown } from 'antd';
import { ChevronDown, ListFilter } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  NOTIFY_EVENT_NAMES,
  NOTIFY_SOURCES,
  toggleChoice,
  viewBreaks,
  type NotifySource,
  type NotifyView,
} from '../lib/keyspaceNotify';
import { DatabaseChoices, EventChoices, SourceChoices } from './KeyspaceNotifySettings';
import { dbLabel, eventLabel, scopeLabel } from './notifyLabels';
import { NOTIFY_GROUP_ICONS, NotifyPanel, type NotifyPanelTab } from './NotifyPanel';

const TABS = ['source', 'dbs', 'events'] as const;
type FilterTab = (typeof TABS)[number];

interface KeyspaceNotifyFilterProps {
  /** What the grid keeps, held by the panel that draws it. */
  view: NotifyView;
  /** The view after a tick. It narrows rows; it never touches the wire. */
  onChange: (view: NotifyView) => void;
  /** Every database the connection can hear. */
  databases: number[];
  /** Which of them the list opens on. */
  defaultDb: number;
}

/**
 * What the grid keeps, behind the rail's filter trigger.
 *
 * This is a reading of the transcript, not a decision about the wire: rows are
 * in the buffer because the subscription put them there, and these three lists
 * only take some of them away again. Nothing ticked here reaches `SUBSCRIBE`,
 * so filtering a busy feed costs nothing — while the gear at the rail's end,
 * which does decide the subscription, keeps its own copy of the same three
 * decisions. Two panels, one drawing, two different meanings.
 *
 * The rail carries one control for the view rather than three, and the count
 * beside the word says how many dimensions have moved off "everything" without
 * spelling any of them out.
 */
export function KeyspaceNotifyFilter({
  view,
  onChange,
  databases,
  defaultDb,
}: KeyspaceNotifyFilterProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<FilterTab>('source');

  const narrowed = viewBreaks(view);

  const tabs: NotifyPanelTab<FilterTab>[] = [
    {
      key: 'source',
      label: t('notify.group.source'),
      meta: scopeLabel(t, view.sources),
      icon: NOTIFY_GROUP_ICONS.source,
    },
    {
      key: 'dbs',
      label: t('notify.group.dbs'),
      meta: dbLabel(t, view.dbs),
      icon: NOTIFY_GROUP_ICONS.dbs,
    },
    {
      key: 'events',
      label: t('notify.group.events'),
      meta: eventLabel(t, view.picked),
      icon: NOTIFY_GROUP_ICONS.events,
    },
  ];

  /**
   * Both sides or neither are choices a view can make: a view of no side keeps
   * nothing, which is an honest answer for a filtered grid. The order is the
   * setting's own, so the panel reads the same whichever side is ticked first.
   */
  function toggleSource(source: NotifySource) {
    const next = view.sources.includes(source)
      ? view.sources.filter((entry) => entry !== source)
      : [...view.sources, source];
    onChange({ ...view, sources: NOTIFY_SOURCES.filter((entry) => next.includes(entry)) });
  }

  return (
    <Dropdown
      open={open}
      trigger={['click']}
      placement="bottomLeft"
      onOpenChange={setOpen}
      popupRender={() => (
        <NotifyPanel
          title={t('notify.filter')}
          tabs={tabs}
          active={tab}
          onTab={setTab}
          onClose={() => setOpen(false)}
        >
          {tab === 'source' ? (
            <SourceChoices sources={view.sources} onToggle={toggleSource} />
          ) : null}
          {tab === 'dbs' ? (
            <DatabaseChoices
              databases={databases}
              defaultDb={defaultDb}
              dbs={view.dbs}
              onAll={() => onChange({ ...view, dbs: view.dbs === null ? [] : null })}
              onToggle={(entry) =>
                onChange({ ...view, dbs: toggleChoice(databases, view.dbs, entry) })
              }
            />
          ) : null}
          {tab === 'events' ? (
            <EventChoices
              picked={view.picked}
              onAll={() => onChange({ ...view, picked: view.picked === null ? [] : null })}
              onToggle={(name) =>
                onChange({ ...view, picked: toggleChoice(NOTIFY_EVENT_NAMES, view.picked, name) })
              }
            />
          ) : null}
        </NotifyPanel>
      )}
    >
      <button
        type="button"
        className={`filter-btn ksn-filter${narrowed > 0 ? ' filter-btn--dirty' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('notify.filter')}
        data-tooltip={t('notify.filter')}
      >
        <span className="filter-btn__icon" aria-hidden="true">
          <ListFilter size={11} />
        </span>
        <span className="filter-btn__label">{t('notify.filter')}</span>
        {narrowed > 0 ? <span className="ksn-filter__count mono">{narrowed}</span> : null}
        <ChevronDown className="filter-btn__chev" size={11} aria-hidden="true" />
      </button>
    </Dropdown>
  );
}