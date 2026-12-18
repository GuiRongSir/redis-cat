import { describe, expect, it } from 'vitest';

import {
  anyRowMatches,
  BUFFER_LIMIT,
  COMMAND_MENU_LIMIT,
  countRows,
  distinctCommands,
  filterRows,
  formatClock,
  formatGap,
  gapBetween,
  lineText,
  measureRows,
  monitorNdjson,
  monitorSheetRows,
  selectCommands,
  toggleCommand,
  visibleRows,
  withGaps,
  type MonitorRow,
} from './monitor';
import type { MonitorBatch, MonitorLine } from './types';

/** Local time: the feed is read against the clock on the wall. */
function us(day: number, hour = 9, minute = 5, second = 0, ms = 0, extraUs = 0): number {
  return (new Date(2026, 9, day, hour, minute, second, ms).getTime() + extraUs / 1000) * 1000;
}

function line(patch: Partial<MonitorLine> = {}): MonitorLine {
  return {
    atUs: us(21, 14, 22, 3, 45),
    db: 0,
    client: '127.0.0.1:60193',
    command: 'GET',
    argsPreview: 'probe:1',
    argsQuoted: '"probe:1"',
    argCount: 1,
    ...patch,
  };
}

function row(key: number, patch: Partial<MonitorRow> = {}): MonitorRow {
  return { ...line(), key, gapUs: null, ...patch };
}

function batch(lines: MonitorLine[]): MonitorBatch {
  return { lines, dropped: 0 };
}

describe('feed clock', () => {
  it('spells the server\'s microsecond stamp to the millisecond, date and all', () => {
    expect(formatClock(us(21, 14, 22, 3, 45, 700))).toBe('2026-10-21 14:22:03.045');
    expect(formatClock(us(21, 4, 5, 6, 7))).toBe('2026-10-21 04:05:06.007');
  });

  it('keeps every entry the same length, which is what lets the column sort as text', () => {
    const widths = new Set(
      [us(9, 8, 5, 3, 0), us(21, 14, 22, 3, 45)].map((stamp) => formatClock(stamp).length),
    );
    expect(widths.size).toBe(1);
  });
});

describe('interval', () => {
  it('has nothing to measure the first line against', () => {
    expect(gapBetween(null, 1_000_000)).toBeNull();
    expect(formatGap(null)).toBe('—');
  });

  it('subtracts the stamps, microseconds and all', () => {
    expect(gapBetween(1_000_000, 1_084_000)).toBe(84_000);
  });

  it('refuses a stamp that went backwards rather than reporting a negative duration', () => {
    expect(gapBetween(2_000_000, 1_000_000)).toBeNull();
  });

  it('scales three fixed bands so a column of gaps can be scanned', () => {
    expect(formatGap(84)).toBe('84µs');
    expect(formatGap(999)).toBe('999µs');
    expect(formatGap(1_000)).toBe('1.00ms');
    expect(formatGap(2_310)).toBe('2.31ms');
    expect(formatGap(999_999)).toBe('1000.00ms');
    expect(formatGap(1_000_000)).toBe('1.00s');
    expect(formatGap(1_840_000)).toBe('1.84s');
  });
});

describe('batch join', () => {
  it('measures the first line of a push against the line already held', () => {
    const rows = withGaps(
      batch([line({ atUs: us(21, 14, 22, 3, 46) })]),
      us(21, 14, 22, 3, 45, 500),
      7,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].key).toBe(7);
    expect(rows[0].gapUs).toBe(500);
  });

  it('carries on counting keys and gaps inside one push', () => {
    const rows = withGaps(
      batch([
        line({ atUs: us(21, 14, 22, 3, 0) }),
        line({ atUs: us(21, 14, 22, 3, 20) }),
        line({ atUs: us(21, 14, 22, 3, 25) }),
      ]),
      null,
      0,
    );
    expect(rows.map((item) => item.key)).toEqual([0, 1, 2]);
    expect(rows.map((item) => item.gapUs)).toEqual([null, 20_000, 5_000]);
  });

  it('leaves nothing behind for an empty push', () => {
    expect(withGaps(batch([]), 1_000, 0)).toEqual([]);
  });
});

describe('window and filter', () => {
  it('leaves the buffer whole for the grid, which draws only the window it can see', () => {
    const rows = Array.from({ length: BUFFER_LIMIT + 10 }, (_unused, index) => row(index));
    expect(visibleRows(rows, '', [])).toBe(rows);
  });

  it('hands an empty query back untouched, so a live feed keeps its identity', () => {
    const rows = [row(1), row(2)];
    expect(filterRows(rows, '')).toBe(rows);
    expect(filterRows(rows, '   ')).toBe(rows);
    expect(selectCommands(rows, [])).toBe(rows);
  });

  it('matches a key pattern in the arguments and an origin in the address', () => {
    const rows = [
      row(1, { client: '10.0.0.5:51234', argsPreview: 'session:alice' }),
      row(2, { client: '127.0.0.1:60193', argsPreview: 'cache:hit' }),
    ];
    expect(filterRows(rows, 'ALICE').map((item) => item.key)).toEqual([1]);
    expect(filterRows(rows, '127.0.0.1').map((item) => item.key)).toEqual([2]);
    expect(filterRows(rows, 'nope')).toEqual([]);
  });

  it('holds a row to any of the selected commands', () => {
    const rows = [
      row(1, { command: 'GET' }),
      row(2, { command: 'SET' }),
      row(3, { command: 'DEL' }),
    ];
    expect(selectCommands(rows, ['GET', 'DEL']).map((item) => item.key)).toEqual([1, 3]);
  });

  it('narrows the whole buffer rather than a window of it, so no older line hides twice', () => {
    const rows = Array.from({ length: BUFFER_LIMIT + 100 }, (_unused, index) =>
      row(index, { command: index < 100 ? 'FLUSHALL' : 'GET' }),
    );
    expect(visibleRows(rows, '', ['GET'])).toHaveLength(BUFFER_LIMIT);
    expect(anyRowMatches(rows, 'cache', ['GET'])).toBe(false);
    expect(anyRowMatches(rows, 'probe:1', ['GET'])).toBe(true);
  });
});

describe('buffered tally', () => {
  const rows = [
    row(1, { command: 'GET', client: '10.0.0.5:51234', argsPreview: 'session:alice' }),
    row(2, { command: 'SET', client: '127.0.0.1:60193', argsPreview: 'cache:hit' }),
    row(3, { command: 'GET', client: '127.0.0.1:60193', argsPreview: 'cache:hit' }),
  ];

  it('counts what both narrowings keep, without building the list', () => {
    expect(countRows(rows, '', [])).toBe(3);
    expect(countRows(rows, '', ['GET'])).toBe(2);
    expect(countRows(rows, 'cache', [])).toBe(2);
    expect(countRows(rows, 'alice', ['GET'])).toBe(1);
    expect(countRows(rows, 'alice', ['SET'])).toBe(0);
  });

  it('answers the yes/no a disabled control asks the same way', () => {
    expect(anyRowMatches(rows, '', [])).toBe(true);
    expect(anyRowMatches(rows, 'cache', ['SET'])).toBe(true);
    expect(anyRowMatches(rows, 'cache', ['DEL'])).toBe(false);
    expect(anyRowMatches([], '', [])).toBe(false);
  });
});

describe('one measurement per revision', () => {
  const buffer = [
    row(1, { command: 'GET', client: '10.0.0.5:51234', argsPreview: 'session:alice' }),
    row(2, { command: 'SET', client: '127.0.0.1:60193', argsPreview: 'cache:hit' }),
  ];

  it('hands the same measurement back while the buffer and the narrowings hold', () => {
    const first = measureRows(buffer, 'cache', ['GET']);
    // A tick array rebuilt with the same names is the same narrowing.
    expect(measureRows(buffer, 'cache', ['GET'])).toBe(first);
  });

  it('measures again when either narrowing changes', () => {
    const first = measureRows(buffer, '', []);
    expect(measureRows(buffer, 'cache', [])).not.toBe(first);
    expect(measureRows(buffer, '', ['SET'])).not.toBe(first);
  });

  it('draws the rows the grid sees and counts them from the same walk', () => {
    const measured = measureRows(buffer, '', []);
    expect(measured.visible).toBe(buffer);
    expect(measured.count).toBe(2);
    expect(countRows(buffer, 'cache', [])).toBe(measureRows(buffer, 'cache', []).count);
    expect(anyRowMatches(buffer, 'alice', ['GET'])).toBe(true);
  });

  it('leaves the last measurement with the buffer it belonged to', () => {
    const before = measureRows(buffer, '', []);
    const next = [...buffer, row(3, { command: 'DEL' })];
    expect(measureRows(next, '', [])).not.toBe(before);
    expect(measureRows(next, '', []).count).toBe(3);
  });
});

describe('command menu', () => {
  it('offers the frequent commands first and breaks a tie by name', () => {
    const rows = [
      row(1, { command: 'SET' }),
      row(2, { command: 'SET' }),
      row(3, { command: 'DEL' }),
      row(4, { command: 'GET' }),
    ];
    expect(distinctCommands(rows)).toEqual(['SET', 'DEL', 'GET']);
  });

  it('stops listing once the menu is full', () => {
    const rows = Array.from({ length: COMMAND_MENU_LIMIT + 20 }, (_unused, index) =>
      row(index, { command: `c${index}` }),
    );
    expect(distinctCommands(rows)).toHaveLength(COMMAND_MENU_LIMIT);
  });
});

describe('command ticks', () => {
  it('ticks the command that was clicked rather than every other one', () => {
    expect(toggleCommand([], 'GET')).toEqual(['GET']);
    expect(toggleCommand([], 'SET')).toEqual(['SET']);
  });

  it('adds and removes beside the commands already ticked', () => {
    expect(toggleCommand(['GET'], 'DEL')).toEqual(['GET', 'DEL']);
    expect(toggleCommand(['GET', 'DEL'], 'GET')).toEqual(['DEL']);
  });

  it('returns to no filter once the last ticked command is unticked', () => {
    expect(toggleCommand(['SET'], 'SET')).toEqual([]);
  });
});

describe('copied line', () => {
  it('puts the command first, exactly as it would be typed', () => {
    expect(lineText(row(1, { command: 'SET', argsPreview: 'k v' }))).toBe('SET k v');
  });

  it('leaves a bare command bare', () => {
    expect(lineText(row(1, { command: 'PING', argsPreview: '' }))).toBe('PING');
  });
});

describe('export', () => {
  it('writes the grid\'s own columns, in the grid\'s own order', () => {
    const rows = [
      row(1, {
        atUs: us(21, 14, 22, 3, 45, 700),
        gapUs: 2_310,
        db: 3,
        command: 'LPUSH',
        argsPreview: 'q 1',
      }),
    ];
    expect(monitorSheetRows(rows)).toEqual([
      ['2026-10-21 14:22:03.045', '2.31ms', 3, '127.0.0.1:60193', 'LPUSH', 'q 1'],
    ]);
  });

  it('writes one NDJSON record per line, at the server\'s resolution', () => {
    const text = monitorNdjson([row(1, { atUs: us(21, 14, 22, 3, 45, 700), gapUs: 84 })]);
    expect(text.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(text)).toMatchObject({
      atUs: us(21, 14, 22, 3, 45, 700),
      gapUs: 84,
      db: 0,
      command: 'GET',
      argCount: 1,
    });
  });

  it('writes an empty document for an empty feed rather than a blank line', () => {
    expect(monitorNdjson([])).toBe('');
  });
});
