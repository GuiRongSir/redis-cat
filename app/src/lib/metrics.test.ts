import { describe, expect, it } from 'vitest';

import {
  CHART_STEP_MS,
  CHART_WINDOW_MS,
  areaFor,
  buildSeries,
  clockLabel,
  domainFor,
  formatReading,
  indexAt,
  latestValue,
  plotY,
  scaleByTime,
  windowStart,
  type Point,
} from './metrics';
import type { MetricSample } from './types';

function sample(atMs: number, patch: Partial<MetricSample> = {}): MetricSample {
  return {
    atMs,
    opsPerSec: 0,
    usedMemoryBytes: 0,
    connectedClients: 0,
    keyspaceHits: 0,
    keyspaceMisses: 0,
    netInputBytes: 0,
    netOutputBytes: 0,
    ...patch,
  };
}

describe('gauges', () => {
  it('plot exactly what the server said at that instant', () => {
    const samples = [sample(1000, { opsPerSec: 12 }), sample(2000, { opsPerSec: 40 })];
    expect(buildSeries(samples, 'ops')).toEqual([12, 40]);
  });

  it('read memory and clients without deriving anything, so a dip is the server\'s own', () => {
    const samples = [
      sample(1000, { usedMemoryBytes: 2048, connectedClients: 3 }),
      sample(2000, { usedMemoryBytes: 1024, connectedClients: 9 }),
    ];
    expect(buildSeries(samples, 'memory')).toEqual([2048, 1024]);
    expect(buildSeries(samples, 'clients')).toEqual([3, 9]);
  });

  it('have no gaps, because every reading carries a value', () => {
    const samples = [sample(1000), sample(2000), sample(3000)];
    for (const kind of ['ops', 'memory', 'clients'] as const) {
      expect(buildSeries(samples, kind).every((value) => value !== null)).toBe(true);
    }
  });
});

describe('network rates', () => {
  it('divide the bytes moved by the stretch they moved over', () => {
    const samples = [
      sample(1_000, { netInputBytes: 500 }),
      sample(3_000, { netInputBytes: 2_500 }),
    ];
    expect(buildSeries(samples, 'netIn')).toEqual([null, 1_000]);
  });

  it('stay correct when a poll is late rather than assuming a fixed cadence', () => {
    // Same 2000 bytes, half the time between them.
    const samples = [
      sample(1_000, { netOutputBytes: 1_000 }),
      sample(2_000, { netOutputBytes: 3_000 }),
    ];
    expect(buildSeries(samples, 'netOut')).toEqual([null, 2_000]);
  });

  it('have no rate for the first reading, since one reading is a level not a slope', () => {
    const rates = buildSeries([sample(1_000, { netInputBytes: 9_000 })], 'netIn');
    expect(rates).toEqual([null]);
    expect(latestValue(rates)).toBeNull();
  });

  it('count a reset counter from zero instead of reporting a negative rate', () => {
    const samples = [
      sample(1_000, { netInputBytes: 9_000 }),
      // A restart, or `CONFIG RESETSTAT`: the counter went backwards underneath us.
      sample(2_000, { netInputBytes: 1_000 }),
      sample(3_000, { netInputBytes: 4_000 }),
    ];
    expect(buildSeries(samples, 'netIn')).toEqual([null, 1_000, 3_000]);
  });

  it('fold a zero-length interval into the next one instead of dividing by it', () => {
    const samples = [
      sample(1_000, { netInputBytes: 0 }),
      // Two panels polling the same connection can land on the same millisecond.
      sample(1_000, { netInputBytes: 400 }),
      sample(3_000, { netInputBytes: 800 }),
    ];
    expect(buildSeries(samples, 'netIn')).toEqual([null, null, 200]);
  });

  it('keeps the gap at the start of the series and nowhere else', () => {
    const rates = buildSeries([sample(1_000), sample(1_000), sample(3_000)], 'netOut');
    expect(rates).toEqual([null, null, 0]);
  });
});

describe('hit rate', () => {
  it('is measured over the interval, so a week of good numbers cannot hide a bad minute', () => {
    const samples = [
      // Lifetime: 900 hits out of 1000. Interval: 10 hits out of 100.
      sample(1_000, { keyspaceHits: 900, keyspaceMisses: 100 }),
      sample(2_000, { keyspaceHits: 910, keyspaceMisses: 190 }),
    ];
    expect(buildSeries(samples, 'hitRate')).toEqual([90, 10]);
  });

  it('repeats the last measurement over a stretch with no traffic', () => {
    const samples = [
      sample(1_000, { keyspaceHits: 8, keyspaceMisses: 2 }),
      sample(2_000, { keyspaceHits: 8, keyspaceMisses: 2 }),
      sample(3_000, { keyspaceHits: 16, keyspaceMisses: 4 }),
    ];
    expect(buildSeries(samples, 'hitRate')).toEqual([80, 80, 80]);
  });

  it('has nothing to plot until the server has answered a keyspace command', () => {
    const rates = buildSeries([sample(1_000), sample(2_000)], 'hitRate');
    expect(rates).toEqual([null, null]);
    expect(latestValue(rates)).toBeNull();
  });

  it('starts drawing as soon as there is a measurement to make', () => {
    const rates = buildSeries(
      [
        sample(1_000),
        sample(2_000),
        sample(3_000, { keyspaceHits: 3, keyspaceMisses: 1 }),
      ],
      'hitRate',
    );
    expect(rates).toEqual([null, null, 75]);
  });
});

describe('the vertical range', () => {
  it('starts at zero even when the data does not, so a flat afternoon is not a cliff', () => {
    expect(domainFor([900, 950, 940])).toEqual({ min: 0, max: 950 });
  });

  it('gives a ratio a whole hundred to be read against', () => {
    expect(domainFor([90, 95], 100)).toEqual({ min: 0, max: 100 });
    // A ratio cannot exceed its ceiling, but a series must never be clipped either.
    expect(domainFor([90, 140], 100)).toEqual({ min: 0, max: 140 });
  });

  it('draws a server doing nothing along the baseline instead of collapsing the axis', () => {
    expect(domainFor([0, 0, 0])).toEqual({ min: 0, max: 1 });
    const samples = [sample(0), sample(1_000), sample(2_000)];
    const points = scaleByTime(samples, [0, 0, 0], domainFor([0, 0, 0]), 100, 40, 2_000);
    expect(points.map(([, y]) => y)).toEqual([37, 37, 37]);
  });

  it('has a range before there is anything to measure', () => {
    expect(domainFor([null, null])).toEqual({ min: 0, max: 1 });
  });
});

describe('the chart window', () => {
  it('keeps the readings of the last thirty seconds, the oldest boundary included', () => {
    const samples = Array.from({ length: 120 }, (_, index) => sample(index * 1_000));
    // The newest reading is 119s, so reading 89 is exactly thirty seconds back.
    expect(windowStart(samples)).toBe(89);
    expect(samples.length - windowStart(samples)).toBe(31);
  });

  it('keeps everything while there is less than a window to keep', () => {
    expect(windowStart([sample(0), sample(1_000)])).toBe(0);
    expect(windowStart([])).toBe(0);
  });

  it('follows whatever cadence the polls actually landed at', () => {
    const samples = [sample(0), sample(20_000), sample(45_000)];
    expect(windowStart(samples)).toBe(1);
  });

  it('is divided into five-second steps, both ends included', () => {
    expect(CHART_WINDOW_MS).toBe(30_000);
    expect(CHART_WINDOW_MS / CHART_STEP_MS).toBe(6);
  });
});

describe('time coordinates', () => {
  it('put now at the right edge and thirty seconds ago at the left', () => {
    const samples = [sample(0), sample(15_000), sample(30_000)];
    const points = scaleByTime(samples, [100, 50, 0], { min: 0, max: 100 }, 300, 56);
    expect(points).toEqual([
      [0, 3],
      [150, 28],
      [300, 53],
    ]);
  });

  it('place a late poll by its own timestamp, leaving the gap it actually left', () => {
    // Twenty seconds passed between the first two readings, then one second.
    const samples = [sample(0), sample(20_000), sample(21_000)];
    const points = scaleByTime(samples, [1, 1, 1], { min: 0, max: 1 }, 300, 56);
    expect(points.map(([x]) => x)).toEqual([90, 290, 300]);
  });

  it('drop a reading the window no longer holds rather than pinning it to the edge', () => {
    const samples = [sample(0), sample(31_000)];
    expect(scaleByTime(samples, [5, 5], { min: 0, max: 5 }, 300, 56)).toEqual([[300, 3]]);
  });

  it('skip the readings that have no value without moving the ones that do', () => {
    const samples = [sample(0), sample(15_000), sample(30_000)];
    const points = scaleByTime(samples, [null, 50, null], { min: 0, max: 100 }, 300, 56);
    expect(points).toEqual([[150, 28]]);
  });

  it('leave a single reading at the right edge, where now is', () => {
    expect(scaleByTime([sample(5_000)], [50], { min: 0, max: 100 }, 100, 40)).toEqual([[100, 20]]);
  });

  it('hold a full window of readings from the left edge to the right', () => {
    const samples = Array.from(
      { length: CHART_WINDOW_MS / 1_000 + 1 },
      (_, index) => sample(index * 1_000),
    );
    const values = samples.map(() => 1);
    const points = scaleByTime(samples, values, { min: 0, max: 1 }, 300, 56);
    expect(points).toHaveLength(samples.length);
    expect(points[0][0]).toBe(0);
    expect(points.at(-1)?.[0]).toBe(300);
  });
});

describe('the fill under a line', () => {
  it('closes the series down to the baseline', () => {
    const line: Point[] = [
      [0, 10],
      [50, 20],
      [100, 5],
    ];
    expect(areaFor(line, 40)).toEqual([
      [0, 37],
      [0, 10],
      [50, 20],
      [100, 5],
      [100, 37],
    ]);
  });

  it('is nothing at all for a series that has no stretch to fill', () => {
    expect(areaFor([], 40)).toEqual([]);
    expect(areaFor([[0, 10]], 40)).toEqual([]);
  });
});

describe('readings', () => {
  it('count what is counted, weigh what is weighed, and rate what is timed', () => {
    expect(formatReading('ops', 12_345.6)).toBe('12,345.60');
    expect(formatReading('clients', 7)).toBe('7.00');
    expect(formatReading('memory', 1_048_576)).toBe('1.00 MB');
    expect(formatReading('netOut', 2_048)).toBe('2.00 KB/s');
    expect(formatReading('hitRate', 98.437)).toBe('98.44%');
    expect(formatReading('hitRate', 100)).toBe('100.00%');
  });

  it('keep two decimals under a kilobyte, where the unit cannot carry them', () => {
    // A rate is a division, so its tail is the float's, not the server's.
    expect(formatReading('netIn', 13.888888888888889)).toBe('13.89 B/s');
    expect(formatReading('memory', 0)).toBe('0.00 B');
    expect(formatReading('memory', 640)).toBe('640.00 B');
  });

  it('group thousands the same way whatever locale the machine is set to', () => {
    expect(formatReading('ops', 1_000_000)).toBe('1,000,000.00');
    expect(formatReading('ops', 999)).toBe('999.00');
  });

  it('report the newest measurement made, not merely the last reading', () => {
    expect(latestValue([1, null, 2])).toBe(2);
    expect(latestValue([1, 2, null])).toBe(2);
    expect(latestValue([])).toBeNull();
  });
});

describe('the height of a reading', () => {
  it('keeps the plot inside the margin it keeps from the frame', () => {
    expect(plotY(100, { min: 0, max: 100 }, 40)).toBe(3);
    expect(plotY(50, { min: 0, max: 100 }, 40)).toBe(20);
    expect(plotY(0, { min: 0, max: 100 }, 40)).toBe(37);
  });
});

describe('the reading a tick stands for', () => {
  it('finds the reading closest to the instant the tick names', () => {
    const samples = [sample(0), sample(1_000), sample(2_000)];
    expect(indexAt(samples, 900, 2_500)).toBe(1);
    expect(indexAt(samples, 2_000, 2_500)).toBe(2);
  });

  it('has nothing to offer when the nearest reading is out of reach', () => {
    expect(indexAt([sample(0)], 10_000, 2_500)).toBe(-1);
    expect(indexAt([], 0, 2_500)).toBe(-1);
  });
});

describe('clock labels', () => {
  it('name the wall clock of the reading, to the second', () => {
    // Built and read in the machine's own zone, so this holds wherever it runs.
    expect(clockLabel(new Date(2026, 0, 1, 9, 20, 5).getTime())).toBe('09:20:05');
    expect(clockLabel(new Date(2026, 0, 1, 23, 4, 0).getTime())).toBe('23:04:00');
  });

  it('pad every part, so seven labels on one axis stay the same width', () => {
    expect(clockLabel(new Date(2026, 0, 1, 0, 0, 0).getTime())).toBe('00:00:00');
  });
});
