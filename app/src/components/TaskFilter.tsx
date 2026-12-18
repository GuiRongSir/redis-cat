import { Checkbox, Dropdown, Input, Radio } from 'antd';
import {
  Activity,
  CalendarCheck,
  CalendarClock,
  ChevronDown,
  Gauge,
  Layers,
  ListFilter,
  Server,
  Type,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { toggleChoice } from '../lib/choices';
import { TIME_RANGES, formatRangeLabel } from '../lib/history';
import type { JobKind, JobStatus } from '../lib/types';
import {
  ALL_JOBS,
  PROGRESS_BANDS,
  filterTouched,
  type JobFilter,
  type JobRange,
  type ProgressBand,
} from '../store/jobs';
import { CustomRange } from './CustomRange';
import { NotifyPanel, type NotifyPanelTab } from './NotifyPanel';

/** Every kind the centre can record, in the order the menu names them. */
const KINDS: JobKind[] = [
  'delete',
  'ttl',
  'copy',
  'move',
  'rename',
  'export',
  'import',
  'restore',
  'migrate',
];

/** Every state a record can be in, the ones still moving first. */
const STATUSES: JobStatus[] = [
  'queued',
  'running',
  'paused',
  'succeeded',
  'partial',
  'failed',
  'cancelled',
  'interrupted',
];

const TABS = ['kind', 'status', 'conn', 'title', 'progress', 'started', 'finished'] as const;
type FilterTab = (typeof TABS)[number];

interface TaskFilterProps {
  /** What the list is narrowed to right now. */
  filter: JobFilter;
  /** The connections the list can narrow to, named the way it names them. */
  conns: { id: string; name: string }[];
  /** Takes the whole draft at once: the panel is a form, not a live control. */
  onApply: (filter: JobFilter) => void;
}

interface ChoiceItem {
  key: string;
  label: string;
}

/** One ticked-or-not line, the same row the subscription panel draws. */
function Choice({
  checked,
  onToggle,
  children,
  meta,
  mono = false,
}: {
  checked: boolean;
  onToggle: () => void;
  children: ReactNode;
  meta?: string;
  mono?: boolean;
}) {
  return (
    <Checkbox className="ksn-set__choice" checked={checked} onChange={() => onToggle()}>
      <span className={mono ? 'ksn-set__choice-name mono' : 'ksn-set__choice-name'}>
        {children}
      </span>
      {meta ? <span className="ksn-set__choice-meta">{meta}</span> : null}
    </Checkbox>
  );
}

/** One row of a group only a single choice can be in — a radio, drawn on the
 *  same line as a tick so the two read as one panel. */
function Pick({
  checked,
  onToggle,
  children,
}: {
  checked: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <Radio className="ksn-set__choice" checked={checked} onChange={() => onToggle()}>
      <span className="ksn-set__choice-name">{children}</span>
    </Radio>
  );
}

/** One dimension's ticks: an "all" row, then every value the group names. */
function Choices({
  items,
  picked,
  allLabel,
  onAll,
  onPick,
  mono = false,
}: {
  items: ChoiceItem[];
  /** Null keeps every value; an empty list keeps none of them. */
  picked: string[] | null;
  allLabel: string;
  onAll: () => void;
  onPick: (key: string) => void;
  mono?: boolean;
}) {
  // The "all" row reads as ticked only while nothing is narrowed. A set that
  // grew back to every value is folded to null by the toggle, so the row and
  // the list cannot disagree about it.
  const all = picked === null;

  return (
    <div className="ksn-set__checks">
      <div className="ksn-set__checks-full">
        <Choice checked={all} meta={String(items.length)} onToggle={onAll}>
          {allLabel}
        </Choice>
      </div>
      {items.map((item) => (
        <Choice
          key={item.key}
          checked={all || picked.includes(item.key)}
          mono={mono}
          onToggle={() => onPick(item.key)}
        >
          {item.label}
        </Choice>
      ))}
    </div>
  );
}

/** One window out of the presets, then the pair typed under them: only one is
 *  ever in force, so the presets are discs and the typed pair is the escape
 *  hatch a preset cannot spell. */
function Ranges({
  value,
  from,
  to,
  onPreset,
  onCustom,
  onClear,
}: {
  value: JobRange;
  from: number | null;
  to: number | null;
  onPreset: (range: Exclude<JobRange, 'custom'>) => void;
  onCustom: (from: number | null, to: number | null) => void;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="ksn-set__checks ksn-set__checks--one">
        {TIME_RANGES.map((range) => (
          <Pick key={range} checked={value === range} onToggle={() => onPreset(range)}>
            {t(`history.time.${range}`)}
          </Pick>
        ))}
      </div>
      <CustomRange
        from={from}
        to={to}
        className="ksn-set__custom"
        onApply={onCustom}
        onClear={onClear}
      />
    </>
  );
}

/**
 * What the list keeps, behind one trigger.
 *
 * Seven dimensions narrow the same rows, so they are read off one panel the way
 * the subscription's own filter is: a rail of groups, and the ticks of the
 * chosen group beside them. Every dimension starts with nothing narrowed — its
 * "all" row is the one that reads as chosen then — while a group the reader
 * emptied is a real answer of its own: it keeps no record at all.
 *
 * The panel edits a draft. Nothing narrows the list and nothing is queried
 * until the foot's apply button is pressed; resetting clears the draft rather
 * than the list behind it, so a change of mind costs either one click or none.
 */
export function TaskFilter({ filter, conns, onApply }: TaskFilterProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<FilterTab>('kind');
  const [draft, setDraft] = useState<JobFilter>(filter);

  const touched = filterTouched(filter);
  const connIds = conns.map((conn) => conn.id);

  // Ticks are a set, and the list keeps the order the panel names them in.
  const meta = (picked: string[] | null) =>
    picked === null ? t('jobs.filterAll') : t('jobs.chosen', { n: picked.length });

  // A custom window reads as the pair it was typed with, so the rail answers
  // what is in force without the group being opened.
  const rangeMeta = (range: JobRange, from: number | null, to: number | null) =>
    range === 'custom'
      ? formatRangeLabel(from, to) || t('history.time.custom')
      : t(`history.time.${range}`);

  // Each opening starts from what the list is actually narrowed to, so a draft
  // abandoned by closing the panel never leaks into the next one.
  function openPanel(next: boolean) {
    if (next) {
      setDraft(filter);
    }
    setOpen(next);
  }

  function patch(changes: Partial<JobFilter>) {
    setDraft((current) => ({ ...current, ...changes }));
  }

  function apply() {
    onApply(draft);
    setOpen(false);
  }

  const tabs: NotifyPanelTab<FilterTab>[] = [
    {
      key: 'kind',
      label: t('jobs.colKind'),
      meta: meta(draft.kinds),
      icon: <Layers size={13} />,
    },
    {
      key: 'status',
      label: t('jobs.colStatus'),
      meta: meta(draft.statuses),
      icon: <Activity size={13} />,
    },
    {
      key: 'conn',
      label: t('jobs.colConn'),
      meta: meta(draft.conns),
      icon: <Server size={13} />,
    },
    {
      key: 'title',
      label: t('jobs.filterTitle'),
      meta: draft.title.trim() || t('jobs.filterAll'),
      icon: <Type size={13} />,
    },
    {
      key: 'progress',
      label: t('jobs.colProgress'),
      meta: meta(draft.progress),
      icon: <Gauge size={13} />,
    },
    {
      key: 'started',
      label: t('jobs.colTime'),
      meta: rangeMeta(draft.started, draft.startedFrom, draft.startedTo),
      icon: <CalendarClock size={13} />,
    },
    {
      key: 'finished',
      label: t('jobs.colEnd'),
      meta: rangeMeta(draft.finished, draft.finishedFrom, draft.finishedTo),
      icon: <CalendarCheck size={13} />,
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
            title={t('jobs.filter')}
            tabs={tabs}
            active={tab}
            onTab={setTab}
            onClose={() => setOpen(false)}
            footer={
              <>
                <button
                  type="button"
                  className="module__ghost"
                  onClick={() => setDraft(ALL_JOBS)}
                >
                  {t('jobs.filterReset')}
                </button>
                <button type="button" className="ksn-set__apply" onClick={apply}>
                  {t('jobs.filterApply')}
                </button>
              </>
            }
          >
            {tab === 'kind' ? (
              <Choices
                items={KINDS.map((kind) => ({ key: kind, label: t(`jobs.kind.${kind}`) }))}
                picked={draft.kinds}
                allLabel={t('jobs.filterAll')}
                onAll={() => patch({ kinds: draft.kinds === null ? [] : null })}
                onPick={(key) => patch({ kinds: toggleChoice(KINDS, draft.kinds, key as JobKind) })}
              />
            ) : null}
            {tab === 'status' ? (
              <Choices
                items={STATUSES.map((status) => ({
                  key: status,
                  label: t(`jobs.status.${status}`),
                }))}
                picked={draft.statuses}
                allLabel={t('jobs.filterAll')}
                onAll={() => patch({ statuses: draft.statuses === null ? [] : null })}
                onPick={(key) =>
                  patch({ statuses: toggleChoice(STATUSES, draft.statuses, key as JobStatus) })
                }
              />
            ) : null}
            {tab === 'conn' ? (
              <Choices
                items={conns.map((conn) => ({ key: conn.id, label: conn.name }))}
                picked={draft.conns}
                allLabel={t('jobs.filterAll')}
                mono
                onAll={() => patch({ conns: draft.conns === null ? [] : null })}
                onPick={(key) => patch({ conns: toggleChoice(connIds, draft.conns, key) })}
              />
            ) : null}
            {tab === 'title' ? (
              <div className="ksn-set__field">
                <Input
                  className="filter-input"
                  size="small"
                  value={draft.title}
                  aria-label={t('jobs.filterTitle')}
                  placeholder={t('jobs.titleFilterHint')}
                  allowClear
                  onChange={(event) => patch({ title: event.target.value })}
                />
              </div>
            ) : null}
            {tab === 'progress' ? (
              <Choices
                items={PROGRESS_BANDS.map((band) => ({ key: band, label: t(`jobs.band.${band}`) }))}
                picked={draft.progress}
                allLabel={t('jobs.filterAll')}
                onAll={() => patch({ progress: draft.progress === null ? [] : null })}
                onPick={(key) =>
                  patch({
                    progress: toggleChoice(PROGRESS_BANDS, draft.progress, key as ProgressBand),
                  })
                }
              />
            ) : null}
            {tab === 'started' ? (
              <Ranges
                value={draft.started}
                from={draft.startedFrom}
                to={draft.startedTo}
                onPreset={(started) => patch({ started, startedFrom: null, startedTo: null })}
                onCustom={(startedFrom, startedTo) =>
                  patch({ started: 'custom', startedFrom, startedTo })
                }
                onClear={() => patch({ started: 'all', startedFrom: null, startedTo: null })}
              />
            ) : null}
            {tab === 'finished' ? (
              <Ranges
                value={draft.finished}
                from={draft.finishedFrom}
                to={draft.finishedTo}
                onPreset={(finished) => patch({ finished, finishedFrom: null, finishedTo: null })}
                onCustom={(finishedFrom, finishedTo) =>
                  patch({ finished: 'custom', finishedFrom, finishedTo })
                }
                onClear={() => patch({ finished: 'all', finishedFrom: null, finishedTo: null })}
              />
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
        aria-label={t('jobs.filter')}
        data-tooltip={t('jobs.filter')}
      >
        <span className="filter-btn__icon" aria-hidden="true">
          <ListFilter size={11} />
        </span>
        <span className="filter-btn__label">{t('jobs.filter')}</span>
        {touched > 0 ? <span className="ksn-filter__count mono">{touched}</span> : null}
        <ChevronDown className="filter-btn__chev" size={11} aria-hidden="true" />
      </button>
    </Dropdown>
  );
}
