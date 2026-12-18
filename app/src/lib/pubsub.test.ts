import { describe, expect, it } from 'vitest';

import {
  anyMessageMatches,
  filterFeed,
  filterSubscriptions,
  firstLine,
  formatClock,
  formatExportClock,
  isMultiLine,
  messageJson,
  messageSheetRows,
  SUBSCRIPTIONS_PAGE_SIZE,
  takePage,
  type FeedRow,
} from './pubsub';
import type { PubSubSubscription } from './types';

/** Local timestamps: the feed is read against the clock on the wall. */
function at(day: number, hour = 9, minute = 5, second = 0, ms = 0): number {
  return new Date(2026, 9, day, hour, minute, second, ms).getTime();
}

function row(key: number, patch: Partial<FeedRow> = {}): FeedRow {
  return {
    key,
    at: at(21, 14, 22, 3, 45),
    channel: 'news',
    payload: `m${key}`,
    fromPattern: false,
    ...patch,
  };
}

describe('feed clock', () => {
  it('spells the moment to the millisecond, fixed width', () => {
    expect(formatClock(at(21, 14, 22, 3, 45))).toBe('14:22:03.045');
    expect(formatClock(at(21, 4, 5, 6, 7))).toBe('04:05:06.007');
  });

  it('keeps every entry the same length, which is what lets the column sort as text', () => {
    const widths = new Set([at(9, 8, 5, 3, 0), at(21, 14, 22, 3, 45)].map((time) => formatClock(time).length));
    expect(widths.size).toBe(1);
  });

  it('adds the day for a file, where the clock alone would not place a message', () => {
    expect(formatExportClock(at(21, 14, 22, 3, 45))).toBe('2026-10-21 14:22:03.045');
  });
});

describe('feed filter', () => {
  it('hands an empty query back untouched, so a live feed keeps its identity', () => {
    const rows = [row(1)];
    expect(filterFeed(rows, '')).toBe(rows);
    expect(filterFeed(rows, '   ')).toBe(rows);
  });

  it('matches either the channel or the payload, ignoring case', () => {
    const rows = [row(1, { channel: 'news', payload: 'Alpha' }), row(2, { channel: 'Alerts', payload: 'beta' })];
    expect(filterFeed(rows, 'ALERT').map((item) => item.key)).toEqual([2]);
    expect(filterFeed(rows, 'alph').map((item) => item.key)).toEqual([1]);
  });

  it('drops every row when nothing matches, rather than keeping the feed whole', () => {
    expect(filterFeed([row(1)], 'nothing here')).toEqual([]);
  });

  it('answers whether anything survives without building the list', () => {
    const rows = [row(1, { channel: 'news', payload: 'Alpha' })];
    expect(anyMessageMatches(rows, '')).toBe(true);
    expect(anyMessageMatches([], '')).toBe(false);
    expect(anyMessageMatches(rows, 'alph')).toBe(true);
    expect(anyMessageMatches(rows, 'zzz')).toBe(false);
  });
});

describe('payload line', () => {
  it('keeps the first line and lets go of the rest', () => {
    expect(firstLine('one\ntwo\nthree')).toBe('one');
    expect(firstLine('one\r\ntwo')).toBe('one');
    expect(firstLine('one')).toBe('one');
  });

  it('only claims a payload continues when it does', () => {
    expect(isMultiLine('one')).toBe(false);
    expect(isMultiLine('one\n')).toBe(true);
  });
});

const labels = {
  header: ['时间', '频道', '来源', '消息'],
  source: (fromPattern: boolean) => (fromPattern ? '模式命中' : '频道订阅'),
};

describe('exported sheet', () => {
  it('lays the grid out column for column, with the source spelled in words', () => {
    const rows = [row(1), row(2, { channel: 'alerts', fromPattern: true })];
    expect(messageSheetRows(rows, labels)).toEqual([
      ['2026-10-21 14:22:03.045', 'news', '频道订阅', 'm1'],
      ['2026-10-21 14:22:03.045', 'alerts', '模式命中', 'm2'],
    ]);
  });
});

describe('exported document', () => {
  it('keeps the raw flag and carries both stamps of the moment it arrived', () => {
    const [entry] = JSON.parse(messageJson([row(1, { fromPattern: true })])) as Array<
      Record<string, unknown>
    >;
    expect(entry).toMatchObject({ channel: 'news', payload: 'm1', fromPattern: true });
    expect(typeof entry.receivedAt).toBe('number');
    expect(String(entry.receivedAtIso)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('writes an array, indented, ending the file with a newline', () => {
    const text = messageJson([row(1), row(2)]);
    expect(text.startsWith('[\n  {\n')).toBe(true);
    expect(text.endsWith(']\n')).toBe(true);
  });
});

describe('subscription list', () => {
  function sub(name: string, pattern = false): PubSubSubscription {
    return { name, pattern };
  }

  const rail = [
    sub('news:sports'),
    sub('order.*', true),
    sub('HHaha'),
    sub('queue.mail'),
    sub('audit'),
  ];

  it('holds the whole list on a blank query, handing back what it was given', () => {
    expect(filterSubscriptions(rail, '')).toBe(rail);
    expect(filterSubscriptions(rail, '   ')).toBe(rail);
  });

  it('matches a name case aside, and keeps the order the rail holds', () => {
    expect(filterSubscriptions(rail, 'HHAHA').map((item) => item.name)).toEqual(['HHaha']);
    // Two hits, in the order the rail holds them rather than in hit order.
    expect(filterSubscriptions(rail, '.').map((item) => item.name)).toEqual([
      'order.*',
      'queue.mail',
    ]);
  });

  it('finds a glob by the text around its star', () => {
    expect(filterSubscriptions(rail, 'order').map((item) => item.name)).toEqual(['order.*']);
  });

  it('shows one page and no more', () => {
    const many = Array.from({ length: 25 }, (_unused, index) => sub(`t${index}`));
    const first = takePage(many, 1);
    expect(first).toHaveLength(SUBSCRIPTIONS_PAGE_SIZE);
    expect(first[0]?.name).toBe('t0');
    expect(first.at(-1)?.name).toBe(`t${SUBSCRIPTIONS_PAGE_SIZE - 1}`);
  });

  it('grows by whole pages and stops at the end of the list', () => {
    const many = Array.from({ length: 25 }, (_unused, index) => sub(`t${index}`));
    expect(takePage(many, 2)).toHaveLength(SUBSCRIPTIONS_PAGE_SIZE * 2);
    expect(takePage(many, 3)).toHaveLength(25);
    expect(takePage(many, 9)).toHaveLength(25);
  });

  it('counts a page from one, so page zero never shows an empty list', () => {
    const many = Array.from({ length: 25 }, (_unused, index) => sub(`t${index}`));
    expect(takePage(many, 0)).toHaveLength(SUBSCRIPTIONS_PAGE_SIZE);
  });

  it('pages what a search left behind rather than the whole rail', () => {
    const many = Array.from({ length: 30 }, (_unused, index) =>
      sub(index % 2 === 0 ? `hit${index}` : `miss${index}`),
    );
    const matched = filterSubscriptions(many, 'hit');
    const shown = takePage(matched, 1);
    expect(shown).toHaveLength(SUBSCRIPTIONS_PAGE_SIZE);
    expect(shown.every((item) => item.name.startsWith('hit'))).toBe(true);
    expect(matched.length - shown.length).toBe(5);
  });
});
