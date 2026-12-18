import { DatePicker, Input, InputNumber, Radio } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { FilterX, Info, RotateCcw, Search, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  emptyValueFilter,
  isValueFilterActive,
  validateValueFilter,
  valueFilterFromEntry,
  valueFilterModeKey,
  valueFilterRangeLabelKey,
  valueFilterRangeText,
  valueFilterScopeKey,
  valueFilterSearchEntry,
  valueFilterSearchKey,
  type ValueFilterKind,
  type ValueFilterSearchEntry,
} from '../lib/valueFilter';
import type {
  ValueFilter,
  ValueFilterScope,
  ValueMatchMode,
  ValueScoreRangeKind,
  ValueStreamRangeKind,
} from '../lib/types';
import { useValueFilterHistoryStore } from '../store/valueFilterHistory';
import { Button, IconButton } from './ui';

const EMPTY_HISTORY: ValueFilterSearchEntry[] = [];

function popupHost(trigger: HTMLElement): HTMLElement {
  return trigger.closest('.value-filter__popup') ?? document.body;
}

function picked(value: number | null): Dayjs | null {
  return value == null ? null : dayjs(value);
}

interface ValueFilterBarProps {
  kind: ValueFilterKind;
  /** Filter currently applied by the store, or null for an unfiltered key. */
  filter: ValueFilter | null;
  /** Original key length, used to validate Redis-style list indexes. */
  total: number;
  /** localStorage scope, normally one entry id plus the value kind. */
  historyScope: string;
  onApply: (filter: ValueFilter | null) => void;
}

/**
 * Structured filter for one value grid: a normal search field with Enter to
 * apply, plus a panel holding the type-specific rules and, under them, the
 * searches already run with them. Picking a recent search fills the panel
 * rather than running it, so the reader can adjust it before applying. The
 * panel only edits a draft; nothing reaches Redis until Apply or Enter.
 */
export function ValueFilterBar({
  kind,
  filter,
  total,
  historyScope,
  onApply,
}: ValueFilterBarProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ValueFilter>(() => filter ?? emptyValueFilter(kind));
  const [errorKey, setErrorKey] = useState<string | null>(null);
  const history = useValueFilterHistoryStore(
    (state) => state.entries[historyScope] ?? EMPTY_HISTORY,
  );
  const remember = useValueFilterHistoryStore((state) => state.remember);
  const forget = useValueFilterHistoryStore((state) => state.forget);
  const clearHistory = useValueFilterHistoryStore((state) => state.clear);
  const applied = isValueFilterActive(filter);
  const rootRef = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);

  // The panel is inline now, so it has to dismiss itself on an outside click.
  useEffect(() => {
    if (!open) {
      return;
    }
    function dismiss(event: PointerEvent) {
      const target = event.target as Node;
      if (rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  // The panel answers Escape from anywhere inside it, the way the other
  // attached menus do. The search field claims the key first and resets.
  useEffect(() => {
    if (!open) {
      return;
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  // The shell draws one outline around the field and its panel, so it needs
  // the panel's live height: the painted margin it keeps below the field has
  // to end where the panel does, not short of it or past it.
  useEffect(() => {
    const popup = popupRef.current;
    const root = rootRef.current;
    if (!open || !popup || !root) {
      return;
    }
    function syncHeight() {
      if (popup && root) {
        root.style.setProperty('--value-filter-popup-height', `${popup.offsetHeight}px`);
      }
    }
    syncHeight();
    const observer = new ResizeObserver(syncHeight);
    observer.observe(popup);
    return () => observer.disconnect();
  }, [open]);

  useEffect(() => {
    setDraft(filter ?? emptyValueFilter(kind));
    setErrorKey(null);
  }, [filter, kind]);

  function patch(next: Partial<ValueFilter>) {
    setDraft((current) => ({ ...current, ...next }));
    setErrorKey(null);
  }

  function apply(next: ValueFilter = draft) {
    const problem = validateValueFilter(kind, next, total);
    if (problem) {
      setErrorKey(problem);
      setOpen(true);
      return;
    }
    const chosen = isValueFilterActive(next) ? next : null;
    onApply(chosen);
    const entry = valueFilterSearchEntry(kind, next);
    if (entry) {
      remember(historyScope, entry);
    }
    setErrorKey(null);
    setOpen(false);
  }

  function clearText() {
    patch({ text: '' });
  }

  function reset() {
    setDraft(emptyValueFilter(kind));
    setErrorKey(null);
    onApply(null);
  }

  // A recent search is a set of conditions, not a command: it fills the panel
  // and leaves applying to the reader, who may want to tweak one rule first.
  function fillFromHistory(entry: ValueFilterSearchEntry) {
    setDraft(valueFilterFromEntry(kind, entry));
    setErrorKey(null);
  }

  function renderConditions() {
    return (
      <>
        {(kind === 'hash' || kind === 'stream') && (
          <label className="fmenu__field">
            <span>{t('value.filter.scope')}</span>
            <Radio.Group
              className="value-filter__segments"
              size="small"
              value={draft.scope}
              onChange={(event) => patch({ scope: event.target.value as ValueFilterScope })}
            >
              {kind === 'hash' ? (
                <>
                  <Radio.Button value="field">{t('value.filter.scopeField')}</Radio.Button>
                  <Radio.Button value="value">{t('value.filter.scopeValue')}</Radio.Button>
                  <Radio.Button value="any">{t('value.filter.scopeAny')}</Radio.Button>
                </>
              ) : (
                <>
                  <Radio.Button value="any">{t('value.filter.scopeAny')}</Radio.Button>
                  <Radio.Button value="field">{t('value.filter.scopeField')}</Radio.Button>
                  <Radio.Button value="value">{t('value.filter.scopeValue')}</Radio.Button>
                </>
              )}
            </Radio.Group>
          </label>
        )}

        <label className="fmenu__field">
          <span>{t('value.filter.mode')}</span>
          <Radio.Group
            className="value-filter__segments"
            size="small"
            value={draft.mode}
            onChange={(event) => patch({ mode: event.target.value as ValueMatchMode })}
          >
            <Radio.Button value="contains">{t('value.filter.modeContains')}</Radio.Button>
            <Radio.Button value="equals">{t('value.filter.modeEquals')}</Radio.Button>
            <Radio.Button value="startsWith">{t('value.filter.modeStartsWith')}</Radio.Button>
            <Radio.Button value="endsWith">{t('value.filter.modeEndsWith')}</Radio.Button>
            <Radio.Button value="glob">{t('value.filter.modeGlob')}</Radio.Button>
          </Radio.Group>
        </label>

        {kind === 'list' ? (
          <div className="value-filter__range">
            <span className="filter-menu__section">{t('value.filter.indexRange')}</span>
            <div className="value-filter__pair">
              <label className="fmenu__field">
                <InputNumber
                  className="value-filter__number mono"
                  size="small"
                  aria-label={t('value.filter.indexFrom')}
                  value={draft.indexFrom}
                  onChange={(value) => patch({ indexFrom: value })}
                />
              </label>
              <span className="value-filter__dash">—</span>
              <label className="fmenu__field">
                <InputNumber
                  className="value-filter__number mono"
                  size="small"
                  aria-label={t('value.filter.indexTo')}
                  value={draft.indexTo}
                  onChange={(value) => patch({ indexTo: value })}
                />
              </label>
            </div>
            <p className="value-filter__hint">{t('value.filter.indexHint')}</p>
          </div>
        ) : null}

        {kind === 'zset' ? (
          <div className="value-filter__range">
            <span className="filter-menu__section">{t('value.filter.scoreRange')}</span>
            <Radio.Group
              className="value-filter__segments"
              size="small"
              value={draft.score.kind}
              onChange={(event) =>
                patch({ score: { ...draft.score, kind: event.target.value as ValueScoreRangeKind } })
              }
            >
              <Radio.Button value="all">{t('value.filter.scoreAll')}</Radio.Button>
              <Radio.Button value="between">{t('value.filter.scoreBetween')}</Radio.Button>
              <Radio.Button value="greaterThan">{t('value.filter.scoreGreaterThan')}</Radio.Button>
              <Radio.Button value="lessThan">{t('value.filter.scoreLessThan')}</Radio.Button>
            </Radio.Group>
            {draft.score.kind === 'between' ? (
              <div className="value-filter__pair">
                <label className="fmenu__field">
                  <span>{t('value.filter.scoreFrom')}</span>
                  <InputNumber
                    className="value-filter__number mono"
                    size="small"
                    value={draft.score.from}
                    onChange={(value) =>
                      patch({ score: { ...draft.score, from: value } })
                    }
                  />
                </label>
                <span className="value-filter__dash">—</span>
                <label className="fmenu__field">
                  <span>{t('value.filter.scoreTo')}</span>
                  <InputNumber
                    className="value-filter__number mono"
                    size="small"
                    value={draft.score.to}
                    onChange={(value) => patch({ score: { ...draft.score, to: value } })}
                  />
                </label>
              </div>
            ) : null}
            {draft.score.kind === 'greaterThan' ? (
              <label className="fmenu__field">
                <span>{t('value.filter.scoreFrom')}</span>
                <InputNumber
                  className="value-filter__number mono"
                  size="small"
                  value={draft.score.from}
                  onChange={(value) => patch({ score: { ...draft.score, from: value } })}
                />
              </label>
            ) : null}
            {draft.score.kind === 'lessThan' ? (
              <label className="fmenu__field">
                <span>{t('value.filter.scoreTo')}</span>
                <InputNumber
                  className="value-filter__number mono"
                  size="small"
                  value={draft.score.to}
                  onChange={(value) => patch({ score: { ...draft.score, to: value } })}
                />
              </label>
            ) : null}
          </div>
        ) : null}

        {kind === 'stream' ? (
          <div className="value-filter__range">
            <span className="filter-menu__section">{t('value.filter.timeRange')}</span>
            <Radio.Group
              className="value-filter__segments"
              size="small"
              value={draft.stream.kind}
              onChange={(event) =>
                patch({
                  stream: { ...draft.stream, kind: event.target.value as ValueStreamRangeKind },
                })
              }
            >
              <Radio.Button value="all">{t('value.filter.timeAll')}</Radio.Button>
              <Radio.Button value="time">{t('value.filter.timeByTime')}</Radio.Button>
              <Radio.Button value="id">{t('value.filter.timeById')}</Radio.Button>
            </Radio.Group>
            {draft.stream.kind === 'time' ? (
              <div className="value-filter__pair">
                <label className="fmenu__field">
                  <span>{t('value.filter.timeFrom')}</span>
                  <DatePicker
                    className="filter-input"
                    size="small"
                    showTime={{ format: 'HH:mm:ss' }}
                    format="YYYY-MM-DD HH:mm:ss"
                    allowClear
                    value={picked(draft.stream.fromTime)}
                    getPopupContainer={popupHost}
                    onChange={(value) =>
                      patch({
                        stream: { ...draft.stream, fromTime: value?.valueOf() ?? null },
                      })
                    }
                  />
                </label>
                <span className="value-filter__dash">—</span>
                <label className="fmenu__field">
                  <span>{t('value.filter.timeTo')}</span>
                  <DatePicker
                    className="filter-input"
                    size="small"
                    showTime={{ format: 'HH:mm:ss' }}
                    format="YYYY-MM-DD HH:mm:ss"
                    allowClear
                    value={picked(draft.stream.toTime)}
                    getPopupContainer={popupHost}
                    onChange={(value) =>
                      patch({ stream: { ...draft.stream, toTime: value?.valueOf() ?? null } })
                    }
                  />
                </label>
              </div>
            ) : null}
            {draft.stream.kind === 'id' ? (
              <div className="value-filter__pair">
                <label className="fmenu__field">
                  <span>{t('value.filter.idFrom')}</span>
                  <Input
                    className="filter-input mono"
                    size="small"
                    value={draft.stream.fromId}
                    placeholder="1526984818136-0"
                    onChange={(event) =>
                      patch({ stream: { ...draft.stream, fromId: event.target.value } })
                    }
                  />
                </label>
                <span className="value-filter__dash">—</span>
                <label className="fmenu__field">
                  <span>{t('value.filter.idTo')}</span>
                  <Input
                    className="filter-input mono"
                    size="small"
                    value={draft.stream.toId}
                    placeholder="1526984818136-0"
                    onChange={(event) =>
                      patch({ stream: { ...draft.stream, toId: event.target.value } })
                    }
                  />
                </label>
              </div>
            ) : null}
          </div>
        ) : null}

        {errorKey ? <p className="value-filter__error">{t(errorKey)}</p> : null}
      </>
    );
  }

  // A recent search reads as the conditions it holds: where it looked, how it
  // matched, and the term — or the window, when the search was a window only.
  function historyChips(entry: ValueFilterSearchEntry): { key: string; label: string }[] {
    const chips: { key: string; label: string }[] = [];
    if (kind === 'hash' || kind === 'stream') {
      chips.push({ key: 'scope', label: t(valueFilterScopeKey(entry.scope)) });
    }
    chips.push({ key: 'mode', label: t(valueFilterModeKey(entry.mode)) });
    if (entry.range) {
      chips.push({
        key: 'range',
        label: `${t(valueFilterRangeLabelKey(entry.range))} ${valueFilterRangeText(entry.range)}`,
      });
    }
    return chips;
  }

  // With nothing remembered the section is not there at all: an empty shelf
  // under a hairline would name a feature and then say nothing about it.
  function renderHistory() {
    if (history.length === 0) {
      return null;
    }
    return (
      <div className="value-filter__history">
        <div className="value-filter__history-head">
          <span className="value-filter__group-title">{t('value.filter.history')}</span>
          <IconButton
            label={t('value.filter.historyClear')}
            onClick={() => clearHistory(historyScope)}
          >
            <Trash2 size={12} />
          </IconButton>
        </div>
        <div className="value-filter__history-list">
          {history.map((entry) => (
            <div key={valueFilterSearchKey(entry)} className="value-filter__history-row">
              <button
                type="button"
                className="value-filter__history-term"
                title={t('value.filter.historyApply')}
                onClick={() => fillFromHistory(entry)}
              >
                {historyChips(entry).map((chip) => (
                  <span key={chip.key} className="value-filter__chip">
                    {chip.label}
                  </span>
                ))}
                <span className="value-filter__history-text">
                  {entry.text || (entry.range ? valueFilterRangeText(entry.range) : '')}
                </span>
              </button>
              <IconButton
                className="value-filter__history-remove"
                label={t('value.filter.historyRemove')}
                onClick={() => forget(historyScope, entry)}
              >
                <Trash2 size={11} />
              </IconButton>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className={`value-filter${open ? ' value-filter--open' : ''}`}>
      <div className="value-filter__outline" aria-hidden="true" />
      <Search className="value-filter__icon" size={12} aria-hidden="true" />
      <Input
        className="input value-filter__search mono"
        variant="borderless"
        type="text"
        value={draft.text}
        spellCheck={false}
        autoComplete="off"
        placeholder={t('value.filter.searchPlaceholder')}
        aria-label={t('value.filter.search')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        onChange={(event) => patch({ text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            apply();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            reset();
          }
        }}
      />
      {/* Once the search has run, the reset trigger beside it already clears the
          field and the filter in one step; a second cross would only repeat it. */}
      {draft.text && !applied ? (
        <IconButton
          className="collection__clear"
          label={t('value.clearSearch')}
          onClick={clearText}
        >
          <X size={11} />
        </IconButton>
      ) : null}
      {applied ? (
        <button
          type="button"
          className="value-filter__trigger value-filter__trigger--on"
          aria-label={t('value.filter.reset')}
          data-tooltip={t('value.filter.reset')}
          onClick={reset}
        >
          <FilterX size={13} aria-hidden="true" />
        </button>
      ) : null}
      {open ? (
        <div ref={popupRef} className="value-filter__popup">
          <div className="value-filter__panel">
            <div className="value-filter__body">
              {renderConditions()}
              {renderHistory()}
            </div>
            <div className="value-filter__foot">
              <span className="value-filter__foot-note">
                <Info size={11} aria-hidden="true" />
                <span className="value-filter__foot-text">{t('value.filter.rawNote')}</span>
              </span>
              <button type="button" className="module__ghost" onClick={reset}>
                <RotateCcw size={11} aria-hidden="true" />
                {t('value.filter.reset')}
              </button>
              <Button
                small
                variant="primary"
                icon={<Search size={12} aria-hidden="true" />}
                onClick={() => apply()}
              >
                {t('value.filter.apply')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
