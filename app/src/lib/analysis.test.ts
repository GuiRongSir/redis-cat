import { describe, expect, it } from 'vitest';

import {
  ANALYSIS_TOP,
  analysisExpiryRows,
  analysisTypeRows,
  elapsedText,
  emptyTotals,
  mergeWindow,
} from './analysis';
import type { AnalysisTotals, AnalysisWindow } from './types';

function windowOf(partial: Partial<AnalysisWindow> = {}): AnalysisWindow {
  return {
    db: 0,
    cursor: 0,
    exhausted: true,
    scanned: 0,
    skipped: 0,
    measured: true,
    bytes: 0,
    types: [],
    expiry: { none: 0, withinHour: 0, withinDay: 0, later: 0, past: 0 },
    largest: [],
    ...partial,
  };
}

describe('mergeWindow', () => {
  it('leaves the report untouched when a window read nothing', () => {
    const totals = emptyTotals();
    expect(mergeWindow(totals, windowOf())).toEqual(totals);
  });

  it('adds the counts and the bytes of each window', () => {
    const first = mergeWindow(
      emptyTotals(),
      windowOf({
        scanned: 10,
        bytes: 1_000,
        types: [{ keyType: 'string', keys: 6, bytes: 400 }],
        expiry: { none: 8, withinHour: 2, withinDay: 0, later: 0, past: 0 },
      }),
    );
    const second = mergeWindow(
      first,
      windowOf({
        scanned: 5,
        skipped: 1,
        bytes: 500,
        types: [{ keyType: 'string', keys: 4, bytes: 300 }],
        expiry: { none: 4, withinHour: 0, withinDay: 1, later: 0, past: 0 },
      }),
    );

    expect(second.scanned).toBe(15);
    expect(second.skipped).toBe(1);
    expect(second.bytes).toBe(1_500);
    expect(second.types).toEqual([{ keyType: 'string', keys: 10, bytes: 700 }]);
    expect(second.expiry).toEqual({
      none: 12,
      withinHour: 2,
      withinDay: 1,
      later: 0,
      past: 0,
    });
  });

  it('keeps the types of both windows, heaviest first', () => {
    const totals = mergeWindow(
      mergeWindow(
        emptyTotals(),
        windowOf({ types: [{ keyType: 'hash', keys: 2, bytes: 900 }] }),
      ),
      windowOf({ types: [{ keyType: 'string', keys: 5, bytes: 4_000 }] }),
    );

    expect(totals.types.map((entry) => entry.keyType)).toEqual(['string', 'hash']);
  });

  it('stops reporting bytes once any window could not measure them', () => {
    const totals = mergeWindow(emptyTotals(), windowOf({ measured: false, skipped: 3 }));
    expect(totals.measured).toBe(false);
  });

  it('keeps a running leaderboard rather than each window own', () => {
    const totals = mergeWindow(
      mergeWindow(
        emptyTotals(),
        windowOf({
          largest: [{ db: 0, key: 'small', keyType: 'string', bytes: 10, ttlMs: -1 }],
        }),
      ),
      windowOf({
        largest: [{ db: 0, key: 'big', keyType: 'list', bytes: 9_000, ttlMs: -1 }],
      }),
    );

    expect(totals.largest.map((key) => key.key)).toEqual(['big', 'small']);
  });

  it('caps the leaderboard and drops a key both windows reported', () => {
    const many = Array.from({ length: ANALYSIS_TOP + 5 }, (_, index) => ({
      db: 0,
      key: `k${index}`,
      keyType: 'string' as const,
      bytes: index,
      ttlMs: -1,
    }));
    const totals = mergeWindow(
      mergeWindow(emptyTotals(), windowOf({ largest: many })),
      windowOf({ largest: many }),
    );

    expect(totals.largest).toHaveLength(ANALYSIS_TOP);
    expect(new Set(totals.largest.map((key) => key.key)).size).toBe(ANALYSIS_TOP);
    expect(totals.largest[0].bytes).toBe(ANALYSIS_TOP + 4);
  });

  it('counts each database by what its windows read', () => {
    const none = { ...emptyTotals().expiry, none: 3 };
    const hour = { ...emptyTotals().expiry, withinHour: 2 };
    const totals = mergeWindow(
      mergeWindow(emptyTotals(), windowOf({ db: 1, scanned: 4, bytes: 400, expiry: none })),
      windowOf({ db: 1, scanned: 2, bytes: 100, expiry: hour }),
    );

    expect(totals.databases).toEqual([{ db: 1, keys: 6, expires: 3, bytes: 500 }]);
  });

  it('does not list a database a window found empty', () => {
    const totals = mergeWindow(emptyTotals(), windowOf({ db: 2 }));
    expect(totals.databases).toEqual([]);
  });

  it('orders the databases by number, however the windows arrive', () => {
    const totals = mergeWindow(
      mergeWindow(emptyTotals(), windowOf({ db: 3, scanned: 1 })),
      windowOf({ db: 0, scanned: 1 }),
    );

    expect(totals.databases.map((entry) => entry.db)).toEqual([0, 3]);
  });

  it('keeps the clock the caller set', () => {
    const totals: AnalysisTotals = { ...emptyTotals(), elapsedMs: 1_200 };
    expect(mergeWindow(totals, windowOf({ scanned: 1 })).elapsedMs).toBe(1_200);
  });
});

describe('analysisTypeRows', () => {
  it('shares the bytes, not the keys, when the server measured them', () => {
    const totals: AnalysisTotals = {
      ...emptyTotals(),
      scanned: 10,
      bytes: 1_000,
      types: [
        { keyType: 'string', keys: 9, bytes: 250 },
        { keyType: 'hash', keys: 1, bytes: 750 },
      ],
    };

    expect(analysisTypeRows(totals).map((row) => row.share)).toEqual([0.25, 0.75]);
  });

  it('falls back to the key count when nothing could be measured', () => {
    const totals: AnalysisTotals = {
      ...emptyTotals(),
      scanned: 10,
      measured: false,
      types: [{ keyType: 'string', keys: 5, bytes: 0 }],
    };

    expect(analysisTypeRows(totals)[0].share).toBe(0.5);
  });
});

describe('analysisExpiryRows', () => {
  it('drops the buckets the sweep never filled and keeps the urgent ones first', () => {
    const totals: AnalysisTotals = {
      ...emptyTotals(),
      expiry: { none: 6, withinHour: 2, withinDay: 0, later: 0, past: 0 },
    };

    expect(analysisExpiryRows(totals).map((row) => row.bucket)).toEqual(['withinHour', 'none']);
  });
});

describe('elapsedText', () => {
  it('reads in milliseconds, then seconds, then minutes and seconds', () => {
    expect(elapsedText(0)).toBe('0 ms');
    expect(elapsedText(864)).toBe('864 ms');
    expect(elapsedText(5_400)).toBe('5 s');
    expect(elapsedText(96_000)).toBe('1:36');
  });
});
