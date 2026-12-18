import { Checkbox, Dropdown, Radio } from 'antd';
import {
  Activity,
  CalendarDays,
  ChevronDown,
  ListFilter,
  Server,
  Tags,
} from 'lucide-react';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  KIND_FAMILIES,
  TIME_RANGES,
  EMPTY_HISTORY_FILTER,
  formatRangeLabel,
  type HistoryFilter as HistoryFilterValue,
} from '../lib/history';
import type { ConnectionGroup, ConnectionProfile, OperationStatus } from '../lib/types';
import { buildGroupTree, type GroupNode } from '../store/groups';
import { CustomRange } from './CustomRange';
import { MenuScroll, MenuSection } from './FilterMenu';
import { NotifyPanel, type NotifyPanelTab } from './NotifyPanel';

type FilterTab = 'conn' | 'kind' | 'status' | 'time';

interface HistoryFilterProps {
  /** What the page's controls hold right now. */
  filter: HistoryFilterValue;
  profiles: ConnectionProfile[];
  groups: ConnectionGroup[];
  /** Takes the whole draft. The page's search button still runs the query. */
  onApply: (filter: HistoryFilterValue) => void;
}

/** One ticked-or-not line, drawn like the task centre's filter rows. */
function Choice({
  checked,
  onToggle,
  children,
  meta,
  radio = false,
  dot,
}: {
  checked: boolean;
  onToggle: () => void;
  children: ReactNode;
  meta?: string;
  radio?: boolean;
  dot?: string;
}) {
  const control = radio ? (
    <Radio className="ksn-set__choice" checked={checked} onChange={onToggle}>
      <span className="ksn-set__choice-name">{children}</span>
    </Radio>
  ) : (
    <Checkbox className="ksn-set__choice" checked={checked} onChange={onToggle}>
      <span className="ksn-set__choice-name">{children}</span>
    </Checkbox>
  );
  return (
    <div className="ksn-set__choice-row">
      {dot ? (
        <span className="fmenu__dot" style={{ '--conn-color': dot } as CSSProperties} />
      ) : null}
      {control}
      {meta ? <span className="ksn-set__choice-meta">{meta}</span> : null}
    </div>
  );
}

/**
 * The history page's four filters behind one trigger.
 *
 * The panel edits a draft; the page only queries when its search button runs.
 * That keeps the trigger consistent with the other controls in the head, where
 * choosing a filter and asking for rows are two separate acts.
 */
export function HistoryFilter({ filter, profiles, groups, onApply }: HistoryFilterProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<FilterTab>('kind');
  const [draft, setDraft] = useState(filter);

  const tree = buildGroupTree(groups, profiles);
  const chosen = filter.connId ? profiles.find((p) => p.id === filter.connId) : null;
  const timeLabel =
    draft.range === 'custom'
      ? formatRangeLabel(draft.customFrom, draft.customTo) || t('history.time.custom')
      : t(`history.time.${draft.range}`);
  const touched =
    (draft.connId !== null ? 1 : 0) +
    (draft.kinds.length > 0 ? 1 : 0) +
    (draft.status !== null ? 1 : 0) +
    (draft.range !== 'all' ? 1 : 0);

  function patch(next: Partial<HistoryFilterValue>) {
    setDraft((current) => ({ ...current, ...next }));
  }

  function openPanel(next: boolean) {
    if (next) {
      setDraft(filter);
    }
    setOpen(next);
  }

  function apply() {
    onApply(draft);
    setOpen(false);
  }

  function toggleKind(kind: string) {
    patch({
      kinds: draft.kinds.includes(kind)
        ? draft.kinds.filter((item) => item !== kind)
        : [...draft.kinds, kind],
    });
  }

  function renderConnection(profile: ConnectionProfile) {
    return (
      <Choice
        key={profile.id}
        checked={draft.connId === profile.id}
        radio
        dot={profile.color ?? undefined}
        onToggle={() => patch({ connId: profile.id })}
      >
        {profile.name}
      </Choice>
    );
  }

  function renderGroup(node: GroupNode): ReactNode {
    return (
      <div key={node.group.id}>
        <MenuSection label={node.group.name} />
        {node.connections.map(renderConnection)}
        {node.children.map(renderGroup)}
      </div>
    );
  }

  const tabs: NotifyPanelTab<FilterTab>[] = [
    {
      key: 'kind',
      label: t('history.colKind'),
      meta: draft.kinds.length > 0 ? t('history.kindCount', { total: draft.kinds.length }) : t('history.allKinds'),
      icon: <Tags size={13} />,
    },
    {
      key: 'status',
      label: t('history.colStatus'),
      meta:
        draft.status === null
          ? t('history.statusAll')
          : draft.status === 'ok'
            ? t('history.statusOk')
            : t('history.statusError'),
      icon: <Activity size={13} />,
    },
    {
      key: 'conn',
      label: t('history.colConn'),
      meta: chosen?.name ?? (filter.connId ? t('history.deletedConn') : t('history.scopeAll')),
      icon: <Server size={13} />,
    },
    {
      key: 'time',
      label: t('history.colTime'),
      meta: timeLabel,
      icon: <CalendarDays size={13} />,
    },
  ];

  return (
    <Dropdown
      open={open}
      trigger={['click']}
      placement="bottomLeft"
      onOpenChange={openPanel}
      popupRender={() => (
        <div className="task-filter">
          <NotifyPanel
            title={t('history.filter')}
            tabs={tabs}
            active={tab}
            onTab={setTab}
            onClose={() => setOpen(false)}
            footer={
              <>
                <button
                  type="button"
                  className="module__ghost"
                  onClick={() => setDraft(EMPTY_HISTORY_FILTER)}
                >
                  {t('history.filterReset')}
                </button>
                <button type="button" className="ksn-set__apply" onClick={apply}>
                  {t('history.filterApply')}
                </button>
              </>
            }
          >
            {tab === 'kind' ? (
              <MenuScroll>
                <Choice
                  checked={draft.kinds.length === 0}
                  radio
                  onToggle={() => patch({ kinds: [] })}
                >
                  {t('history.allKinds')}
                </Choice>
                {KIND_FAMILIES.map((family) => (
                  <div key={family.label}>
                    <MenuSection label={family.label} />
                    {family.kinds.map((kind) => (
                      <Choice
                        key={kind}
                        checked={draft.kinds.includes(kind)}
                        onToggle={() => toggleKind(kind)}
                      >
                        {t(`history.kind.${kind}`)}
                      </Choice>
                    ))}
                  </div>
                ))}
              </MenuScroll>
            ) : null}
            {tab === 'status' ? (
              <div className="ksn-set__checks ksn-set__checks--one">
                {([null, 'ok', 'error'] as (OperationStatus | null)[]).map((status) => (
                  <Choice
                    key={status ?? 'all'}
                    checked={draft.status === status}
                    radio
                    onToggle={() => patch({ status })}
                  >
                    {status === null
                      ? t('history.statusAll')
                      : status === 'ok'
                        ? t('history.statusOk')
                        : t('history.statusError')}
                  </Choice>
                ))}
              </div>
            ) : null}
            {tab === 'conn' ? (
              <MenuScroll>
                <Choice checked={draft.connId === null} radio onToggle={() => patch({ connId: null })}>
                  {t('history.scopeAll')}
                </Choice>
                {tree.roots.map(renderGroup)}
                {tree.ungrouped.length > 0 ? (
                  <MenuSection label={t('connections.ungrouped')} />
                ) : null}
                {tree.ungrouped.map(renderConnection)}
              </MenuScroll>
            ) : null}
            {tab === 'time' ? (
              <>
                <div className="ksn-set__checks ksn-set__checks--one">
                  {TIME_RANGES.map((range) => (
                    <Choice
                      key={range}
                      checked={draft.range === range}
                      radio
                      onToggle={() => patch({ range, customFrom: null, customTo: null })}
                    >
                      {t(`history.time.${range}`)}
                    </Choice>
                  ))}
                  <Choice
                    checked={draft.range === 'custom'}
                    radio
                    onToggle={() => patch({ range: 'custom' })}
                  >
                    {t('history.time.custom')}
                  </Choice>
                </div>
                <CustomRange
                  from={draft.customFrom}
                  to={draft.customTo}
                  className="ksn-set__custom"
                  onApply={(customFrom, customTo) => patch({ range: 'custom', customFrom, customTo })}
                  onClear={() => patch({ range: 'all', customFrom: null, customTo: null })}
                />
              </>
            ) : null}
          </NotifyPanel>
        </div>
      )}
    >
      <button
        type="button"
        className={`filter-btn${touched > 0 ? ' filter-btn--dirty' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('history.filter')}
        data-tooltip={t('history.filter')}
      >
        <span className="filter-btn__icon" aria-hidden="true">
          <ListFilter size={11} />
        </span>
        <span className="filter-btn__label">{t('history.filter')}</span>
        {touched > 0 ? <span className="ksn-filter__count mono">{touched}</span> : null}
        <ChevronDown className="filter-btn__chev" size={11} aria-hidden="true" />
      </button>
    </Dropdown>
  );
}
