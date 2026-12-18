import { describe, expect, it } from 'vitest';

import type { ValueFilter } from './types';
import {
  emptyValueFilter,
  isValueFilterActive,
  isValueFilterSearchEntry,
  parseStreamIdParts,
  validateValueFilter,
  valueFilterConditions,
  valueFilterFromEntry,
  valueFilterModeKey,
  valueFilterRangeLabelKey,
  valueFilterRangeText,
  valueFilterScopeKey,
  valueFilterSearchEntry,
  valueFilterSearchKey,
  valueFilterSummary,
  type ValueFilterKind,
} from './valueFilter';

const KINDS: ValueFilterKind[] = ['hash', 'list', 'set', 'zset', 'stream'];

describe('emptyValueFilter', () => {
  it('starts with a type-appropriate, inactive filter', () => {
    for (const kind of KINDS) {
      const filter = emptyValueFilter(kind);
      expect(filter.text).toBe('');
      expect(filter.mode).toBe('contains');
      expect(filter.scope).toBe(kind === 'hash' ? 'field' : 'any');
      expect(filter.indexFrom).toBe(kind === 'list' ? 0 : null);
      expect(filter.indexTo).toBe(kind === 'list' ? -1 : null);
      expect(filter.score).toEqual({ kind: 'all', from: null, to: null });
      expect(filter.stream).toEqual({
        kind: 'all',
        fromTime: null,
        toTime: null,
        fromId: '',
        toId: '',
      });
      expect(isValueFilterActive(filter)).toBe(false);
    }
  });

  it('returns independent nested objects for each call', () => {
    const first = emptyValueFilter('hash');
    const second = emptyValueFilter('hash');
    first.score.from = 5;
    first.stream.fromId = '1-1';
    expect(second.score.from).toBeNull();
    expect(second.stream.fromId).toBe('');
  });
});

describe('isValueFilterActive', () => {
  it('treats null and the default list window as inactive', () => {
    expect(isValueFilterActive(null)).toBe(false);
    expect(isValueFilterActive(undefined)).toBe(false);
    expect(isValueFilterActive(emptyValueFilter('list'))).toBe(false);
  });

  it('activates on text, index, score or stream conditions', () => {
    const text = emptyValueFilter('hash');
    text.text = '  ';
    expect(isValueFilterActive(text)).toBe(false);
    text.text = ' user ';
    expect(isValueFilterActive(text)).toBe(true);

    const index = emptyValueFilter('list');
    index.indexFrom = -2;
    expect(isValueFilterActive(index)).toBe(true);

    const score = emptyValueFilter('zset');
    score.score.kind = 'greaterThan';
    expect(isValueFilterActive(score)).toBe(true);

    const stream = emptyValueFilter('stream');
    stream.stream.kind = 'id';
    expect(isValueFilterActive(stream)).toBe(true);
  });
});

function withListBounds(indexFrom: number | null, indexTo: number | null): ValueFilter {
  return { ...emptyValueFilter('list'), indexFrom, indexTo };
}

describe('validateValueFilter: list indexes', () => {
  it('accepts the default window and normalizes negative indexes', () => {
    expect(validateValueFilter('list', withListBounds(0, -1), 5)).toBeNull();
    expect(validateValueFilter('list', withListBounds(-2, -1), 5)).toBeNull();
    // -5 clamps to 0, and an out-of-range positive end clamps to the last row.
    expect(validateValueFilter('list', withListBounds(-100, 99), 5)).toBeNull();
    expect(validateValueFilter('list', withListBounds(0, -1), 0)).toBeNull();
  });

  it('rejects a reversed range after normalization', () => {
    expect(validateValueFilter('list', withListBounds(4, -5), 5)).toBe('value.filter.invalidIndexRange');
    expect(validateValueFilter('list', withListBounds(2, 1), 5)).toBe('value.filter.invalidIndexRange');
  });

  it('rejects null, fractional and non-finite bounds', () => {
    expect(validateValueFilter('list', withListBounds(null, -1), 5)).toBe('value.filter.invalidIndex');
    expect(validateValueFilter('list', withListBounds(0, null), 5)).toBe('value.filter.invalidIndex');
    expect(validateValueFilter('list', withListBounds(1.5, -1), 5)).toBe('value.filter.invalidIndex');
    expect(validateValueFilter('list', withListBounds(0, Number.NaN), 5)).toBe('value.filter.invalidIndex');
  });
});

describe('validateValueFilter: sorted-set scores', () => {
  it('accepts inclusive boundaries and each one-sided range', () => {
    const between = emptyValueFilter('zset');
    between.score = { kind: 'between', from: -2, to: 2 };
    expect(validateValueFilter('zset', between, 0)).toBeNull();

    const greater = emptyValueFilter('zset');
    greater.score = { kind: 'greaterThan', from: 0, to: null };
    expect(validateValueFilter('zset', greater, 0)).toBeNull();

    const less = emptyValueFilter('zset');
    less.score = { kind: 'lessThan', from: null, to: 0 };
    expect(validateValueFilter('zset', less, 0)).toBeNull();
  });

  it('rejects a reversed between range and missing or non-finite bounds', () => {
    const reversed = emptyValueFilter('zset');
    reversed.score = { kind: 'between', from: 2, to: 1 };
    expect(validateValueFilter('zset', reversed, 0)).toBe('value.filter.invalidScoreRange');

    const missing = emptyValueFilter('zset');
    missing.score = { kind: 'between', from: null, to: 1 };
    expect(validateValueFilter('zset', missing, 0)).toBe('value.filter.invalidScore');

    const infinite = emptyValueFilter('zset');
    infinite.score = { kind: 'between', from: 0, to: Number.POSITIVE_INFINITY };
    expect(validateValueFilter('zset', infinite, 0)).toBe('value.filter.invalidScore');

    const noBound = emptyValueFilter('zset');
    noBound.score = { kind: 'greaterThan', from: null, to: null };
    expect(validateValueFilter('zset', noBound, 0)).toBe('value.filter.invalidScore');
  });
});

describe('parseStreamIdParts', () => {
  it('parses both parts and clamps very long numbers to the safe range', () => {
    expect(parseStreamIdParts('12-34')).toEqual({ ms: 12, seq: 34 });
    expect(parseStreamIdParts('99999999999999999999999-1')).toEqual({
      ms: Number.MAX_SAFE_INTEGER,
      seq: 1,
    });
  });

  it('rejects malformed ids', () => {
    for (const id of ['', '12', '12-', '-3', '1-2-3', 'a-1', '1-a', '1 -2']) {
      expect(parseStreamIdParts(id)).toBeNull();
    }
  });
});

describe('validateValueFilter: stream ranges', () => {
  it('accepts equal time bounds and rejects reversed or missing ones', () => {
    const time = emptyValueFilter('stream');
    time.stream.kind = 'time';
    time.stream.fromTime = 100;
    time.stream.toTime = 100;
    expect(validateValueFilter('stream', time, 0)).toBeNull();

    time.stream.toTime = 99;
    expect(validateValueFilter('stream', time, 0)).toBe('value.filter.invalidTimeRange');

    time.stream.fromTime = null;
    expect(validateValueFilter('stream', time, 0)).toBe('value.filter.invalidTime');
  });

  it('compares ids by milliseconds first and then by sequence', () => {
    const id = emptyValueFilter('stream');
    id.stream.kind = 'id';
    id.stream.fromId = '5-10';
    id.stream.toId = '5-20';
    expect(validateValueFilter('stream', id, 0)).toBeNull();
    id.stream.fromId = '5-20';
    id.stream.toId = '6-1';
    expect(validateValueFilter('stream', id, 0)).toBeNull();

    id.stream.fromId = '5-21';
    id.stream.toId = '5-20';
    expect(validateValueFilter('stream', id, 0)).toBe('value.filter.invalidStreamIdRange');
    id.stream.fromId = '6-0';
    id.stream.toId = '5-99';
    expect(validateValueFilter('stream', id, 0)).toBe('value.filter.invalidStreamIdRange');
  });

  it('rejects an empty or malformed id bound', () => {
    const id = emptyValueFilter('stream');
    id.stream.kind = 'id';
    id.stream.fromId = '';
    id.stream.toId = '1-2';
    expect(validateValueFilter('stream', id, 0)).toBe('value.filter.invalidStreamId');
    id.stream.fromId = '1-2';
    id.stream.toId = '1-x';
    expect(validateValueFilter('stream', id, 0)).toBe('value.filter.invalidStreamId');
  });

  it('leaves hash, set and all-range filters unvalidated', () => {
    expect(validateValueFilter('hash', emptyValueFilter('hash'), 0)).toBeNull();
    expect(validateValueFilter('set', emptyValueFilter('set'), 0)).toBeNull();
    expect(validateValueFilter('zset', emptyValueFilter('zset'), 0)).toBeNull();
    expect(validateValueFilter('stream', emptyValueFilter('stream'), 0)).toBeNull();
  });
});

describe('valueFilterSummary', () => {
  it('stays stable for an inactive filter and names active bounds', () => {
    expect(valueFilterSummary(emptyValueFilter('hash'), (key) => key)).toBe('');
    const filter = emptyValueFilter('zset');
    filter.text = ' a ';
    filter.score = { kind: 'between', from: 1, to: 2 };
    expect(valueFilterSummary(filter, (key) => key)).toBe('a · 1..2');
  });
});

describe('valueFilterSearchEntry', () => {
  it('keeps the term with the mode and the scope it was searched by', () => {
    const filter = emptyValueFilter('hash');
    filter.text = '  field1  ';
    filter.mode = 'equals';
    filter.scope = 'value';
    expect(valueFilterSearchEntry('hash', filter)).toEqual({
      text: 'field1',
      mode: 'equals',
      scope: 'value',
      range: null,
    });
  });

  it('has no entry for a filter that narrowed nothing', () => {
    expect(valueFilterSearchEntry('hash', emptyValueFilter('hash'))).toBeNull();
    const filter = emptyValueFilter('hash');
    filter.text = '   ';
    expect(valueFilterSearchEntry('hash', filter)).toBeNull();
  });

  it('keeps the window a list search ran in', () => {
    const filter = emptyValueFilter('list');
    filter.text = 'a';
    filter.indexFrom = 2;
    filter.indexTo = 8;
    expect(valueFilterSearchEntry('list', filter)?.range).toEqual({
      kind: 'index',
      from: 2,
      to: 8,
    });
  });

  it('keeps the window a sorted-set search ran in', () => {
    const filter = emptyValueFilter('zset');
    filter.text = 'a';
    filter.score = { kind: 'between', from: 1, to: 2 };
    expect(valueFilterSearchEntry('zset', filter)?.range).toEqual({
      kind: 'score',
      mode: 'between',
      from: 1,
      to: 2,
    });
  });

  it('keeps the window a stream search ran in', () => {
    const filter = emptyValueFilter('stream');
    filter.stream = {
      kind: 'time',
      fromTime: 100,
      toTime: 200,
      fromId: '',
      toId: '',
    };
    expect(valueFilterSearchEntry('stream', filter)?.range).toEqual({
      kind: 'stream',
      mode: 'time',
      fromTime: 100,
      toTime: 200,
      fromId: '',
      toId: '',
    });
  });

  it('records a search that only narrowed by a window', () => {
    const filter = emptyValueFilter('zset');
    filter.score = { kind: 'greaterThan', from: 5, to: null };
    const entry = valueFilterSearchEntry('zset', filter);
    expect(entry?.text).toBe('');
    expect(entry?.range).toEqual({ kind: 'score', mode: 'greaterThan', from: 5, to: null });
  });

  it('leaves the default list window out of the entry', () => {
    const filter = emptyValueFilter('list');
    filter.text = 'a';
    expect(valueFilterSearchEntry('list', filter)?.range).toBeNull();
  });

  it('tells two searches apart by mode and scope', () => {
    const base = { text: 'a', mode: 'contains' as const, scope: 'field' as const, range: null };
    expect(valueFilterSearchKey(base)).toBe(valueFilterSearchKey({ ...base }));
    expect(valueFilterSearchKey(base)).not.toBe(
      valueFilterSearchKey({ ...base, mode: 'equals' }),
    );
    expect(valueFilterSearchKey(base)).not.toBe(
      valueFilterSearchKey({ ...base, scope: 'value' }),
    );
  });

  it('tells two searches apart by the window they ran in', () => {
    const base = { text: 'a', mode: 'contains' as const, scope: 'field' as const, range: null };
    const window = { kind: 'index' as const, from: 1, to: 2 };
    expect(valueFilterSearchKey(base)).not.toBe(valueFilterSearchKey({ ...base, range: window }));
    expect(valueFilterSearchKey({ ...base, range: window })).not.toBe(
      valueFilterSearchKey({ ...base, range: { kind: 'index', from: 1, to: 3 } }),
    );
  });
});

describe('valueFilterFromEntry', () => {
  it('restores the term, the mode and the scope of a search', () => {
    const filter = valueFilterFromEntry('hash', {
      text: 'field1',
      mode: 'equals',
      scope: 'value',
      range: null,
    });
    expect(filter.text).toBe('field1');
    expect(filter.mode).toBe('equals');
    expect(filter.scope).toBe('value');
  });

  it('restores the window a search ran in', () => {
    const list = valueFilterFromEntry('list', {
      text: 'a',
      mode: 'contains',
      scope: 'any',
      range: { kind: 'index', from: 2, to: 8 },
    });
    expect(list.indexFrom).toBe(2);
    expect(list.indexTo).toBe(8);

    const zset = valueFilterFromEntry('zset', {
      text: 'a',
      mode: 'contains',
      scope: 'any',
      range: { kind: 'score', mode: 'between', from: 1, to: 2 },
    });
    expect(zset.score).toEqual({ kind: 'between', from: 1, to: 2 });

    const stream = valueFilterFromEntry('stream', {
      text: 'a',
      mode: 'contains',
      scope: 'any',
      range: {
        kind: 'stream',
        mode: 'id',
        fromTime: null,
        toTime: null,
        fromId: '1-1',
        toId: '2-0',
      },
    });
    expect(stream.stream).toEqual({
      kind: 'id',
      fromTime: null,
      toTime: null,
      fromId: '1-1',
      toId: '2-0',
    });
  });

  it('drops a window that does not belong to the kind', () => {
    const filter = valueFilterFromEntry('hash', {
      text: 'a',
      mode: 'contains',
      scope: 'field',
      range: { kind: 'index', from: 2, to: 8 },
    });
    expect(filter.indexFrom).toBeNull();
    expect(filter.indexTo).toBeNull();
  });

  it('keeps the scope of a kind that has no scope radio at its own default', () => {
    const filter = valueFilterFromEntry('zset', {
      text: 'a',
      mode: 'contains',
      scope: 'field',
      range: null,
    });
    expect(filter.scope).toBe('any');
  });
});

describe('value filter range labels', () => {
  it('names every window with an existing translation', () => {
    expect(valueFilterRangeLabelKey({ kind: 'index', from: 1, to: 2 })).toBe('value.filter.rangeIndex');
    expect(
      valueFilterRangeLabelKey({ kind: 'score', mode: 'between', from: 1, to: 2 }),
    ).toBe('value.filter.rangeScore');
    expect(
      valueFilterRangeLabelKey({
        kind: 'stream',
        mode: 'time',
        fromTime: 1,
        toTime: 2,
        fromId: '',
        toId: '',
      }),
    ).toBe('value.filter.rangeTime');
    expect(
      valueFilterRangeLabelKey({
        kind: 'stream',
        mode: 'id',
        fromTime: null,
        toTime: null,
        fromId: '1-1',
        toId: '2-0',
      }),
    ).toBe('value.filter.rangeId');
  });

  it('writes a window as the bounds it used', () => {
    expect(valueFilterRangeText({ kind: 'index', from: 2, to: 8 })).toBe('2..8');
    expect(valueFilterRangeText({ kind: 'score', mode: 'between', from: 1, to: 2 })).toBe('1..2');
    expect(valueFilterRangeText({ kind: 'score', mode: 'greaterThan', from: 5, to: null })).toBe('>5');
    expect(valueFilterRangeText({ kind: 'score', mode: 'lessThan', from: null, to: 5 })).toBe('<5');
    expect(
      valueFilterRangeText({
        kind: 'stream',
        mode: 'id',
        fromTime: null,
        toTime: null,
        fromId: '1-1',
        toId: '2-0',
      }),
    ).toBe('1-1..2-0');
  });
});

describe('isValueFilterSearchEntry', () => {
  it('accepts a whole search and refuses anything else', () => {
    expect(isValueFilterSearchEntry({ text: 'a', mode: 'glob', scope: 'any', range: null })).toBe(
      true,
    );
    expect(
      isValueFilterSearchEntry({
        text: 'a',
        mode: 'glob',
        scope: 'any',
        range: { kind: 'index', from: 1, to: 2 },
      }),
    ).toBe(true);
    expect(
      isValueFilterSearchEntry({ text: '', mode: 'glob', scope: 'any', range: { kind: 'index', from: 1, to: 2 } }),
    ).toBe(true);
    expect(isValueFilterSearchEntry({ text: '   ', mode: 'glob', scope: 'any', range: null })).toBe(
      false,
    );
    expect(isValueFilterSearchEntry({ text: 'a', mode: 'nope', scope: 'any', range: null })).toBe(
      false,
    );
    expect(isValueFilterSearchEntry({ text: 'a', mode: 'glob', scope: 'nope', range: null })).toBe(
      false,
    );
    expect(isValueFilterSearchEntry({ mode: 'glob', scope: 'any', range: null })).toBe(false);
    expect(isValueFilterSearchEntry('a')).toBe(false);
    expect(isValueFilterSearchEntry(null)).toBe(false);
  });

  it('refuses a window it cannot read', () => {
    expect(
      isValueFilterSearchEntry({
        text: 'a',
        mode: 'glob',
        scope: 'any',
        range: { kind: 'index', from: 'x', to: 2 },
      }),
    ).toBe(false);
    expect(
      isValueFilterSearchEntry({
        text: 'a',
        mode: 'glob',
        scope: 'any',
        range: { kind: 'score', mode: 'nope', from: 1, to: 2 },
      }),
    ).toBe(false);
    expect(
      isValueFilterSearchEntry({
        text: 'a',
        mode: 'glob',
        scope: 'any',
        range: { kind: 'stream', mode: 'id', fromTime: null, toTime: null, fromId: 1, toId: '2-0' },
      }),
    ).toBe(false);
  });
});

describe('valueFilterConditions', () => {
  it('names every condition of a stream search with the values it used', () => {
    const filter: ValueFilter = {
      ...emptyValueFilter('stream'),
      text: 'test',
      mode: 'equals',
      scope: 'value',
      stream: {
        kind: 'time',
        fromTime: new Date(2026, 10, 14, 0, 0, 8).getTime(),
        toTime: new Date(2026, 10, 29, 0, 0, 8).getTime(),
        fromId: '',
        toId: '',
      },
    };
    const conditions = valueFilterConditions('stream', filter);
    expect(conditions.map((item) => item.labelKey)).toEqual([
      'value.filter.term',
      'value.filter.mode',
      'value.filter.scope',
      'value.filter.timeRange',
      'value.filter.timeFrom',
      'value.filter.timeTo',
      'value.filter.idFrom',
      'value.filter.idTo',
    ]);
    expect(conditions[0].text).toBe('test');
    expect(conditions[1].valueKey).toBe('value.filter.modeEquals');
    expect(conditions[2].valueKey).toBe('value.filter.scopeValue');
    expect(conditions[3].valueKey).toBe('value.filter.timeByTime');
    expect(conditions[4].text).toBe('2026-11-14 00:00:08');
    expect(conditions[5].text).toBe('2026-11-29 00:00:08');
    expect(conditions[6].text).toBe('');
  });

  it('keeps the index and score values of the other kinds', () => {
    const list = { ...emptyValueFilter('list'), indexFrom: 2, indexTo: 8 };
    expect(valueFilterConditions('list', list).map((item) => item.text)).toEqual([
      '',
      '',
      '2',
      '8',
    ]);
    const zset: ValueFilter = {
      ...emptyValueFilter('zset'),
      score: { kind: 'greaterThan', from: 5, to: null },
    };
    const score = valueFilterConditions('zset', zset);
    expect(score.map((item) => item.labelKey)).toEqual([
      'value.filter.term',
      'value.filter.mode',
      'value.filter.scoreRange',
      'value.filter.scoreFrom',
      'value.filter.scoreTo',
    ]);
    expect(score[2].valueKey).toBe('value.filter.scoreGreaterThan');
    expect(score[3].text).toBe('5');
    expect(score[4].text).toBe('');
  });

  it('names the scope only where the panel offers one', () => {
    expect(valueFilterConditions('hash', emptyValueFilter('hash')).map((item) => item.labelKey)).toEqual([
      'value.filter.term',
      'value.filter.mode',
      'value.filter.scope',
    ]);
    expect(valueFilterConditions('set', emptyValueFilter('set')).map((item) => item.labelKey)).toEqual([
      'value.filter.term',
      'value.filter.mode',
    ]);
  });
});

describe('value filter label keys', () => {
  it('names every scope and mode with an existing translation', () => {
    expect(valueFilterScopeKey('any')).toBe('value.filter.scopeAny');
    expect(valueFilterScopeKey('field')).toBe('value.filter.scopeField');
    expect(valueFilterScopeKey('value')).toBe('value.filter.scopeValue');
    expect(valueFilterModeKey('contains')).toBe('value.filter.modeContains');
    expect(valueFilterModeKey('equals')).toBe('value.filter.modeEquals');
    expect(valueFilterModeKey('startsWith')).toBe('value.filter.modeStartsWith');
    expect(valueFilterModeKey('endsWith')).toBe('value.filter.modeEndsWith');
    expect(valueFilterModeKey('glob')).toBe('value.filter.modeGlob');
  });
});
