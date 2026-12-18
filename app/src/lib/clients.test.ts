import { describe, expect, it } from 'vitest';

import {
  clientAge,
  clientIdValue,
  clientIdle,
  clientSearchText,
  clientSeconds,
  clientsJson,
  clientSheetRows,
  filterClients,
  formatElapsed,
} from './clients';
import type { ClientInfo } from './types';

const client = (over: Partial<ClientInfo> = {}): ClientInfo => ({
  id: '41',
  addr: '10.0.0.7:52314',
  name: '',
  age: '18224',
  idle: '1',
  flags: 'S',
  db: '0',
  cmd: 'GET',
  user: 'default',
  ...over,
});

/** The neutral label, so a test reads as the shape and not as one language. */
const day = 'd';

describe('clientSeconds', () => {
  it('reads the whole seconds CLIENT LIST reports as text', () => {
    expect(clientSeconds('18224')).toBe(18224);
    expect(clientSeconds('12.7')).toBe(12);
  });

  it('counts anything unreadable as none rather than as NaN', () => {
    expect(clientSeconds('')).toBe(0);
    expect(clientSeconds('idle=4')).toBe(0);
    expect(clientSeconds('-5')).toBe(0);
  });
});

describe('formatElapsed', () => {
  it('spells a clock out of seconds', () => {
    expect(formatElapsed(0, day)).toBe('00:00:00');
    expect(formatElapsed(61, day)).toBe('00:01:01');
    expect(formatElapsed(18224, day)).toBe('05:03:44');
  });

  it('keeps the clock to the last second a day holds', () => {
    expect(formatElapsed(86_400 - 1, day)).toBe('23:59:59');
  });

  it('writes a day over as a day count with the whole clock behind it', () => {
    expect(formatElapsed(86_400, day)).toBe('1d 00:00:00');
    expect(formatElapsed(482 * 3_600 + 38 * 60 + 58, day)).toBe('20d 02:38:58');
    expect(formatElapsed(7084 * 3_600 + 48 * 60 + 23, day)).toBe('295d 04:48:23');
  });

  it('pads the hours of the clock rather than dropping an empty segment', () => {
    expect(formatElapsed(2 * 86_400 + 40 * 60, day)).toBe('2d 00:40:00');
  });

  it('spells the unit in whatever language the interface is in', () => {
    expect(formatElapsed(230 * 86_400 + 3 * 3_600 + 52 * 60 + 1, '天')).toBe('230天 03:52:01');
  });

  it('falls back to zero on a figure that is not a duration', () => {
    expect(formatElapsed(Number.NaN, day)).toBe('00:00:00');
    expect(formatElapsed(-3, day)).toBe('00:00:00');
  });
});

describe('clientAge and clientIdle', () => {
  it('scales the two fields the server reports as text', () => {
    expect(clientAge(client({ age: '18224' }), day)).toBe('05:03:44');
    expect(clientIdle(client({ idle: '3661' }), day)).toBe('01:01:01');
  });

  it('carries a long connection over into days', () => {
    expect(clientAge(client({ age: String(482 * 3_600 + 38 * 60 + 58) }), day)).toBe('20d 02:38:58');
  });
});

describe('clientIdValue', () => {
  it('reads the id as a number so a sort does not put 100 before 21', () => {
    expect(clientIdValue(client({ id: '100' }))).toBe(100);
    expect(clientIdValue(client({ id: '21' }))).toBe(21);
  });
});

describe('clientSearchText', () => {
  it('carries the four fields a reader looks for a client by', () => {
    expect(clientSearchText(client({ name: 'worker-3', cmd: 'HGETALL' }))).toBe(
      '41 10.0.0.7:52314 worker-3 hgetall',
    );
  });
});

describe('filterClients', () => {
  const rows = [
    client({ id: '1', addr: '10.0.0.7:52314', cmd: 'GET' }),
    client({ id: '2', addr: '10.0.0.9:40112', name: 'reporter', cmd: 'SUBSCRIBE' }),
  ];

  it('hands back the very array it was given when there is nothing to keep', () => {
    expect(filterClients(rows, '')).toBe(rows);
    expect(filterClients(rows, '   ')).toBe(rows);
  });

  it('matches address, name, command and id without regard to case or padding', () => {
    expect(filterClients(rows, ' 10.0.0.9 ')).toEqual([rows[1]]);
    expect(filterClients(rows, 'subscribe')).toEqual([rows[1]]);
    expect(filterClients(rows, 'REPORTER')).toEqual([rows[1]]);
    expect(filterClients(rows, 'id')).toHaveLength(0);
  });

  it('says so when nothing matches', () => {
    expect(filterClients(rows, 'sentinel')).toHaveLength(0);
  });
});

describe('clientSheetRows', () => {
  it('writes the durations as the clock the grid shows, and drops the name the grid has no column for', () => {
    const [row] = clientSheetRows([client({ id: '9', name: 'worker', db: '3' })], day);
    expect(row).toEqual(['9', '10.0.0.7:52314', '3', '05:03:44', '00:00:01', 'GET']);
  });

  it('writes a day-long connection as the grid reads it, units and all', () => {
    const [row] = clientSheetRows([client({ id: '9', age: String(482 * 3_600) })], '天');
    expect(row?.[3]).toBe('20天 02:00:00');
  });

  it('keeps the rows in the order they were handed over', () => {
    const rows = clientSheetRows([client({ id: '1' }), client({ id: '2' })], day);
    expect(rows.map((row) => row[0])).toEqual(['1', '2']);
  });
});

describe('clientsJson', () => {
  it('carries both the figure and the raw seconds behind it', () => {
    const [record] = JSON.parse(clientsJson([client()], day)) as Array<
      Record<string, unknown>
    >;
    expect(record).toMatchObject({
      id: '41',
      addr: '10.0.0.7:52314',
      flags: 'S',
      ageSeconds: 18224,
      ageElapsed: '05:03:44',
      idleSeconds: 1,
      idleElapsed: '00:00:01',
      lastCommand: 'GET',
    });
  });

  it('never loses the seconds a duration was rounded away', () => {
    const age = 482 * 3_600 + 38 * 60 + 58;
    const [record] = JSON.parse(clientsJson([client({ age: String(age) })], day)) as Array<
      Record<string, unknown>
    >;
    expect(record).toMatchObject({ ageSeconds: age, ageElapsed: '20d 02:38:58' });
  });

  it('ends the document with a newline and an empty list with an empty array', () => {
    expect(clientsJson([], day)).toBe('[]\n');
    expect(clientsJson([client()], day)).toMatch(/\n$/);
  });
});
