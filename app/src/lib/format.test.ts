import { describe, expect, it } from 'vitest';

import {
  clampNote,
  describeServer,
  formatBytes,
  formatEndpoint,
  formatLatency,
  formatProfileEndpoint,
  formatRelativeTime,
  formatTtlCountdown,
  formatUptime,
  humanizeTtl,
  parsePositiveInteger,
  percentText,
  shortenNote,
  sortProfiles,
} from './format';
import { emptyProfile } from './types';

describe('formatEndpoint', () => {
  it('appends the database when provided', () => {
    expect(formatEndpoint('127.0.0.1', 6379)).toBe('127.0.0.1:6379');
    expect(formatEndpoint('redis.internal', 6380, 3)).toBe('redis.internal:6380/3');
  });
});

describe('formatProfileEndpoint', () => {
  it('names the host and port of a TCP endpoint', () => {
    const profile = { ...emptyProfile(), host: 'redis.internal', port: 6380 };
    expect(formatProfileEndpoint(profile)).toBe('redis.internal:6380');
    expect(formatProfileEndpoint(profile, 2)).toBe('redis.internal:6380/2');
  });

  it('names the socket path of a Unix endpoint instead', () => {
    const profile = {
      ...emptyProfile(),
      endpoint: 'unix' as const,
      socketPath: '/var/run/redis/redis.sock',
      port: 6380,
    };
    expect(formatProfileEndpoint(profile)).toBe('/var/run/redis/redis.sock');
    expect(formatProfileEndpoint(profile, 1)).toBe('/var/run/redis/redis.sock/1');
  });
});

describe('formatLatency', () => {
  it('keeps sub-millisecond pings readable', () => {
    expect(formatLatency(0)).toBe('<1 ms');
    expect(formatLatency(12.4)).toBe('12 ms');
  });
});

describe('humanizeTtl', () => {
  it('hides missing or non-expiring metadata', () => {
    expect(humanizeTtl(null)).toBeNull();
    expect(humanizeTtl(-1)).toBeNull();
  });

  it('marks vanished keys and compresses durations', () => {
    expect(humanizeTtl(-2)).toBe('gone');
    expect(humanizeTtl(500)).toBe('500ms');
    expect(humanizeTtl(42_000)).toBe('42s');
    expect(humanizeTtl(90_000)).toBe('2m');
    expect(humanizeTtl(3 * 3_600_000)).toBe('3h');
    expect(humanizeTtl(5 * 86_400_000)).toBe('5d');
  });
});

describe('formatTtlCountdown', () => {
  it('returns null for missing, non-expiring or gone keys', () => {
    expect(formatTtlCountdown(null)).toBeNull();
    expect(formatTtlCountdown(-1)).toBeNull();
    expect(formatTtlCountdown(-2)).toBeNull();
  });

  it('renders days plus a zero-padded clock, with a localized day unit', () => {
    const ms = 28 * 86_400_000 + 10 * 3_600_000 + 49 * 60_000 + 24_000;
    expect(formatTtlCountdown(ms, '天')).toBe('28天 10:49:24');
    expect(formatTtlCountdown(ms, 'd')).toBe('28d 10:49:24');
  });

  it('drops the day part under 24 hours', () => {
    expect(formatTtlCountdown(3_600_000 + 60_000 + 5_000)).toBe('01:01:05');
    expect(formatTtlCountdown(999)).toBe('00:00');
  });

  it('drops the hour part under 24 hours so short TTLs read as mm:ss', () => {
    expect(formatTtlCountdown(59 * 60_000 + 59_000)).toBe('59:59');
    expect(formatTtlCountdown(45_000)).toBe('00:45');
    expect(formatTtlCountdown(3_661_000)).toBe('01:01:01');
  });
});

describe('formatRelativeTime', () => {
  it('returns an empty string for unset timestamps', () => {
    expect(formatRelativeTime(0, 'en')).toBe('');
  });

  it('describes the recent past', () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTime(now - 5 * 60_000, 'en', now)).toBe('5 minutes ago');
  });
});

describe('describeServer', () => {
  it('joins the facts available after a ping', () => {
    expect(
      describeServer({ latencyMs: 3, serverVersion: '7.2.4', role: 'master', databases: 16 }),
    ).toBe('Redis 7.2.4 · master · 16 db');
  });
});

describe('sortProfiles', () => {
  it('orders by most recently updated', () => {
    const older = { ...emptyProfile(), id: 'a', name: 'A', updatedAt: 10 };
    const newer = { ...emptyProfile(), id: 'b', name: 'B', updatedAt: 20 };
    expect(sortProfiles([older, newer]).map((profile) => profile.id)).toEqual(['b', 'a']);
  });
});

describe('parsePositiveInteger', () => {
  it('rejects malformed or out-of-range input', () => {
    expect(parsePositiveInteger('6379', 1, 65535)).toBe(6379);
    expect(parsePositiveInteger('06379', 1, 65535)).toBe(6379);
    expect(parsePositiveInteger('abc', 1, 65535)).toBeNull();
    expect(parsePositiveInteger('-1', 0, 15)).toBeNull();
    expect(parsePositiveInteger('70000', 1, 65535)).toBeNull();
  });
});

describe('formatBytes', () => {
  it('scales to binary units and keeps two decimals', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(236_871_680)).toBe('225.90 MB');
    expect(formatBytes(1_073_741_824)).toBe('1.00 GB');
  });

  it('shows a dash for unusable input', () => {
    expect(formatBytes(-1)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
  });
});

describe('percentText', () => {
  it('keeps a sliver from being printed as zero', () => {
    expect(percentText(0.000002)).toBe('0.0002%');
    expect(percentText(0.0000000001)).toBe('<0.0001%');
  });

  it('keeps a nearly whole share from being printed as a hundred', () => {
    expect(percentText(0.999989)).toBe('99.9989%');
    expect(percentText(0.999999999)).toBe('99.9999999%');
  });

  it('drops the decimals a round figure does not need', () => {
    expect(percentText(0)).toBe('0%');
    expect(percentText(0.5)).toBe('50%');
    expect(percentText(1)).toBe('100%');
  });
});

describe('formatUptime', () => {
  const units = { d: 'd', h: 'h', m: 'm' };
  it('collapses to the two most significant buckets', () => {
    expect(formatUptime(86_400 * 8, units)).toBe('8d');
    expect(formatUptime(86_400 * 8 + 3_600 * 3, units)).toBe('8d/3h');
    expect(formatUptime(3_600 * 3, units)).toBe('3h');
    expect(formatUptime(60 * 42, units)).toBe('42m');
  });

  it('keeps the figure against its unit and splits the buckets on a slash', () => {
    expect(formatUptime(86_400 * 8 + 3_600 * 3, { d: '天', h: '小时', m: '分钟' })).toBe(
      '8天/3小时',
    );
    expect(formatUptime(86_400 * 8, { d: '天', h: '小时', m: '分钟' })).toBe('8天');
  });
});

describe('note helpers', () => {
  it('caps and trims a note by characters rather than UTF-16 units', () => {
    expect(clampNote('  一二三四五  ', 3)).toBe('一二三');
    expect(clampNote('😀😀😀😀', 3)).toBe('😀😀😀');
    expect(clampNote('短备注', 50)).toBe('短备注');
  });

  it('appends an ellipsis only when the note exceeds the display budget', () => {
    expect(shortenNote('一二三四五', 3)).toBe('一二三...');
    expect(shortenNote('一二三', 3)).toBe('一二三');
    expect(shortenNote('😀😀😀😀', 3)).toBe('😀😀😀...');
  });
});
