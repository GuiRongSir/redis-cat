import { describe, expect, it } from 'vitest';

import { en } from '../i18n/locales/en';
import { zh } from '../i18n/locales/zh';
import {
  EMPTY_HISTORY_FILTER,
  KIND_FAMILIES,
  TIME_RANGES,
  dayStamp,
  formatRangeLabel,
  formatShortTime,
  historyQuery,
  isFilterDirty,
  isFilterPending,
  kindLabelKey,
  pickedWindow,
  rangeWindow,
  timeWindow,
  toDateTimeInput,
  type HistoryFilter,
} from './history';

/** Local timestamps: every window here is measured against the user's clock. */
function at(day: number, hour = 9, minute = 5, second = 0): number {
  return new Date(2026, 9, day, hour, minute, second, 0).getTime();
}

function filter(patch: Partial<HistoryFilter> = {}): HistoryFilter {
  return { ...EMPTY_HISTORY_FILTER, ...patch };
}

describe('action kinds', () => {
  it('labels known kinds by their own tag and folds the rest into a write', () => {
    expect(kindLabelKey('zsetAdd')).toBe('zsetAdd');
    expect(kindLabelKey('somethingNew')).toBe('other');
  });

  it('lists each kind once, and names every one in both locales', () => {
    const flat = KIND_FAMILIES.flatMap((family) => family.kinds);
    expect(new Set(flat).size).toBe(flat.length);

    const labels = [en.history.kind, zh.history.kind] as Record<string, string>[];
    for (const kind of flat) {
      for (const dictionary of labels) {
        expect(dictionary[kind], `${kind} has no label`).toBeTruthy();
      }
    }
  });
});

describe('time windows', () => {
  const now = at(21, 12);

  it('offers every preset and leaves “all” unwindowed', () => {
    expect(TIME_RANGES).toEqual(['all', 'today', 'yesterday', 'week', 'month']);
    expect(rangeWindow('all', now)).toBeNull();
    expect(rangeWindow('today', now)!.from).toBe(dayStamp(now));
  });

  it('counts a week and a month in calendar days from today', () => {
    // “Last 7 days” starts at local midnight six days back, a month 29 days back.
    expect(rangeWindow('week', now)!.from).toBe(dayStamp(at(15, 0, 0)));
    expect(rangeWindow('month', now)!.from).toBe(dayStamp(at(-8, 0, 0)));
    // A preset that covers everything has no window to report.
    expect(timeWindow(filter({ range: 'all' }), now)).toEqual({ from: null, to: null });
  });

  it('treats a custom bound as inclusive from and exclusive to', () => {
    const picked = filter({ range: 'custom', customFrom: at(20, 8), customTo: at(21, 18) });
    // The second typed into the picker counts itself, so the edge moves past it.
    expect(timeWindow(picked, now)).toEqual({ from: at(20, 8), to: at(21, 18) + 1_000 });

    const open = filter({ range: 'custom', customFrom: at(20, 8), customTo: null });
    expect(timeWindow(open, now)).toEqual({ from: at(20, 8), to: null });
  });

  it('reads a custom pair with neither bound as no window at all', () => {
    expect(pickedWindow('custom', null, null, now)).toBeNull();
    expect(pickedWindow('all', null, null, now)).toBeNull();
    expect(pickedWindow('custom', at(20, 8), null, now)).toEqual({ from: at(20, 8), to: null });
  });

  it('writes a stamp in the shape a file name carries', () => {
    expect(toDateTimeInput(at(21, 9, 5))).toBe('2026-10-21T09:05');
  });

  it('summarises a range to the second, marking a missing bound', () => {
    expect(formatRangeLabel(null, null)).toBe('');
    expect(formatRangeLabel(at(21, 14, 30, 5), at(21, 18, 0))).toBe(
      '10/21 14:30:05 → 10/21 18:00:00',
    );
    // An open end still says which side is missing.
    expect(formatRangeLabel(at(21, 14, 30, 5), null)).toBe('10/21 14:30:05 → …');
    expect(formatRangeLabel(null, at(21, 18, 0))).toBe('… → 10/21 18:00:00');
  });
});

describe('filter state', () => {
  it('reads as clean until something is narrowed', () => {
    expect(isFilterDirty(filter())).toBe(false);
    // Whitespace typed into search is not a narrowing.
    expect(isFilterDirty(filter({ search: '   ' }))).toBe(false);
    expect(isFilterDirty(filter({ kinds: ['keyDelete'] }))).toBe(true);
    expect(isFilterDirty(filter({ range: 'today' }))).toBe(true);
  });

  it('tells a draft the grid has not caught up with apart from a settled one', () => {
    const applied = filter({ range: 'today' });
    expect(isFilterPending(applied, applied)).toBe(false);
    // Whitespace and the order kinds were ticked in make no difference.
    expect(isFilterPending(filter({ range: 'today', search: '  ' }), applied)).toBe(false);
    expect(
      isFilterPending(
        filter({ kinds: ['keyDelete', 'setString'] }),
        filter({ kinds: ['setString', 'keyDelete'] }),
      ),
    ).toBe(false);
    expect(isFilterPending(filter({ range: 'week' }), applied)).toBe(true);
    expect(isFilterPending(filter({ search: 'session' }), applied)).toBe(true);
  });
});

describe('grid query payload', () => {
  const now = at(21, 12);

  it('carries the filter, the sort and the page offset', () => {
    const query = historyQuery(
      filter({ connId: 'c9', kinds: ['keyDelete'], status: 'error', range: 'today', search: '  session  ' }),
      { id: 'key', desc: false },
      200,
      100,
      now,
    );

    expect(query).toEqual({
      connId: 'c9',
      kinds: ['keyDelete'],
      status: 'error',
      from: dayStamp(now),
      to: now + 1,
      search: 'session',
      sortBy: 'key',
      sortDesc: false,
      offset: 200,
      limit: 100,
    });
  });

  it('sends an empty search as null so SQLite skips the clause', () => {
    const query = historyQuery(filter({ range: 'all' }), { id: 'createdAt', desc: true }, 0, 50, now);
    expect(query.search).toBeNull();
    expect(query.from).toBeNull();
    expect(query.to).toBeNull();
  });

  it('sends a released sort as no column at all', () => {
    // Neither half of the order is pinned, which is how SQLite reads "newest
    // first" — the one order a reader can fall back to after sorting a column.
    expect(historyQuery(filter(), null, 0, 50, now)).toMatchObject({
      sortBy: null,
      sortDesc: null,
    });
  });
});

describe('grid time column', () => {
  it('keeps the date, the clock and the second, dropping only the year', () => {
    const label = formatShortTime(at(21, 14, 22, 7), 'en-US');
    expect(label).toContain('10/21');
    expect(label).toContain('2:22:07');
    expect(label).not.toContain('2026');
  });
});
