import { describe, expect, it } from 'vitest';

import {
  filterSlowlog,
  formatDuration,
  formatSlowlogTime,
  slowlogClient,
  slowlogCommand,
  slowlogJson,
  slowlogSheetRows,
  sortSlowlog,
} from './slowlog';
import type { SlowlogEntry } from './types';

const entry = (
  id: number,
  args: string[],
  durationUs = 2_345,
  timeUnix = 1_761_000_000,
  clientAddr: string | null = '127.0.0.1:52895',
): SlowlogEntry => ({ id, timeUnix, durationUs, args, clientAddr });

describe('slowlogCommand', () => {
  it('rejoins the arguments the server split', () => {
    expect(slowlogCommand(entry(1, ['SLOWLOG', 'GET', '32']))).toBe('SLOWLOG GET 32');
  });

  it('keeps an entry with no arguments readable', () => {
    expect(slowlogCommand(entry(1, []))).toBe('');
  });
});

describe('formatDuration', () => {
  it('stays in microseconds below a millisecond', () => {
    expect(formatDuration(84)).toBe('84µs');
    expect(formatDuration(999)).toBe('999µs');
  });

  it('scales to milliseconds with two decimals', () => {
    expect(formatDuration(1_000)).toBe('1.00ms');
    expect(formatDuration(2_345)).toBe('2.35ms');
  });

  it('scales to seconds above a thousand milliseconds', () => {
    expect(formatDuration(1_000_000)).toBe('1.00s');
    expect(formatDuration(1_840_000)).toBe('1.84s');
  });
});

describe('formatSlowlogTime', () => {
  it('spells the whole stamp out, fixed-width and 24-hour', () => {
    const stamp = new Date(2026, 11, 1, 12, 3, 5).getTime() / 1000;
    expect(formatSlowlogTime(stamp)).toBe('2026/12/01 12:03:05');
  });

  it('keeps midnight and the last second of a day from collapsing', () => {
    const stamp = new Date(2026, 11, 1, 0, 0, 0).getTime() / 1000;
    expect(formatSlowlogTime(stamp)).toBe('2026/12/01 00:00:00');
  });
});

describe('slowlogClient', () => {
  it('reads the address the server reported', () => {
    expect(slowlogClient(entry(1, ['GET', 'k']))).toBe('127.0.0.1:52895');
  });

  it('falls back to an em dash when the reply stopped at the arguments', () => {
    expect(slowlogClient(entry(1, ['GET', 'k'], 2_345, 1_761_000_000, null))).toBe('—');
  });
});

describe('filterSlowlog', () => {
  const rows = [
    entry(1, ['GET', 'session:42']),
    entry(2, ['HGETALL', 'user:profile']),
  ];

  it('hands back the very array it was given when there is nothing to keep', () => {
    expect(filterSlowlog(rows, '')).toBe(rows);
    expect(filterSlowlog(rows, '   ')).toBe(rows);
  });

  it('matches on the command text without regard to case or padding', () => {
    expect(filterSlowlog(rows, '  hgetall ')).toEqual([rows[1]]);
    expect(filterSlowlog(rows, 'SESSION')).toEqual([rows[0]]);
  });

  it('says so when nothing matches', () => {
    expect(filterSlowlog(rows, 'zrange')).toHaveLength(0);
  });
});

describe('sortSlowlog', () => {
  const rows = [
    entry(1, ['SET', 'a'], 9, 300),
    entry(2, ['GET', 'b'], 100, 100),
    entry(3, ['DEL', 'c'], 20, 200, null),
  ];

  it('hands back the caller\'s array when there is no header to sort by', () => {
    expect(sortSlowlog(rows, { id: null, desc: false })).toBe(rows);
    expect(sortSlowlog(rows, { id: 'unknown', desc: false })).toBe(rows);
  });

  it('orders numbers by value rather than by their text', () => {
    expect(sortSlowlog(rows, { id: 'duration', desc: false }).map((row) => row.durationUs)).toEqual([
      9, 20, 100,
    ]);
    expect(sortSlowlog(rows, { id: 'time', desc: true }).map((row) => row.timeUnix)).toEqual([
      300, 200, 100,
    ]);
  });

  it('orders strings, with an unreported client leading the list', () => {
    const clients = sortSlowlog(rows, { id: 'client', desc: false }).map((row) => row.clientAddr);
    expect(clients).toEqual([null, '127.0.0.1:52895', '127.0.0.1:52895']);
    const commands = sortSlowlog(rows, { id: 'command', desc: false }).map(slowlogCommand);
    expect(commands).toEqual(['DEL c', 'GET b', 'SET a']);
  });

  it('leaves the caller\'s own order intact', () => {
    const before = rows.map((row) => row.id);
    sortSlowlog(rows, { id: 'duration', desc: true });
    expect(rows.map((row) => row.id)).toEqual(before);
  });
});

describe('slowlogSheetRows', () => {
  it('writes time, duration, client and command in the order the grid shows them', () => {
    const [row] = slowlogSheetRows([
      entry(7, ['EXPIRE', 'k', '60'], 2_345, 1_761_000_000, '10.0.0.4:44210'),
    ]);
    expect(row?.[1]).toBe('2.35ms');
    expect(row?.[2]).toBe('10.0.0.4:44210');
    expect(row?.[3]).toBe('EXPIRE k 60');
    // The whole day and the whole clock, so a sheet reads like the grid.
    expect(row?.[0]).toMatch(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('keeps the rows in the order they were handed over', () => {
    const rows = slowlogSheetRows([entry(1, ['A'], 100), entry(2, ['B'], 200)]);
    expect(rows.map((row) => row[3])).toEqual(['A', 'B']);
  });
});

describe('slowlogJson', () => {
  it('carries the raw microseconds and both stamps, not the scaled text', () => {
    const [record] = JSON.parse(
      slowlogJson([entry(7, ['GET', 'a b'], 1_840_000, 1_761_000_000)]),
    ) as Array<Record<string, unknown>>;
    expect(record).toMatchObject({
      id: 7,
      command: 'GET a b',
      args: ['GET', 'a b'],
      durationUs: 1_840_000,
      timeUnix: 1_761_000_000,
      clientAddr: '127.0.0.1:52895',
    });
    expect(record?.timeIso).toBe(new Date(1_761_000_000_000).toISOString());
  });

  it('ends the document with a newline and an empty log with an empty array', () => {
    expect(slowlogJson([])).toBe('[]\n');
    expect(slowlogJson([entry(1, ['A'])])).toMatch(/\n$/);
  });
});
