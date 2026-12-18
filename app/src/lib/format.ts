import type { ConnectionProfile, PingResult } from './types';

/**
 * Cap an operator's note by Unicode characters, not UTF-16 units: a Chinese
 * remark or an emoji must not be cut halfway through.
 */
export function clampNote(note: string, max: number): string {
  return Array.from(note.trim()).slice(0, max).join('');
}

/** A short label for a note; longer ones gain an ellipsis and keep the full
 *  text in the caller's tooltip. */
export function shortenNote(note: string, max: number): string {
  const chars = Array.from(note);
  return chars.length > max ? `${chars.slice(0, max).join('')}...` : note;
}

export function formatEndpoint(host: string, port: number, db?: number): string {
  const base = `${host}:${port}`;
  return typeof db === 'number' ? `${base}/${db}` : base;
}

/**
 * The address a profile is reached at. A Unix socket has no host and no port,
 * so the path is the whole of it — the database still rides behind it the way
 * it rides behind `host:port`.
 */
export function formatProfileEndpoint(profile: ConnectionProfile, db?: number): string {
  if (profile.endpoint === 'unix' && profile.socketPath) {
    return typeof db === 'number' ? `${profile.socketPath}/${db}` : profile.socketPath;
  }
  return formatEndpoint(profile.host, profile.port, db);
}

export function formatLatency(milliseconds: number): string {
  if (milliseconds < 1) {
    return '<1 ms';
  }
  return `${Math.round(milliseconds)} ms`;
}

/**
 * Humanizes a Redis PTTL in ms: `-1` never expires, `-2` is gone, positive
 * gets one compact unit (`42s`, `3h`, `5d`).
 */
export function humanizeTtl(ttlMs: number | null): string | null {
  if (ttlMs === null || ttlMs === -1) {
    return null;
  }
  if (ttlMs <= -2) {
    return 'gone';
  }
  const units: Array<[number, string]> = [
    [86_400_000, 'd'],
    [3_600_000, 'h'],
    [60_000, 'm'],
    [1_000, 's'],
  ];
  for (const [milliseconds, label] of units) {
    if (ttlMs >= milliseconds) {
      return `${Math.ceil(ttlMs / milliseconds)}${label}`;
    }
  }
  return `${ttlMs}ms`;
}

/**
 * Formats a Redis PTTL (ms) as a countdown for the key inspector header, dropping
 * the leading segments that carry no information so short and long TTLs each read
 * naturally: `28天 10:49:24` (days + clock), `10:49:24` under a day but over an
 * hour, and a bare `49:24` under an hour. `dayLabel` localizes the day unit
 * (`天` / `d`). Returns `null` when the key has no expiry (`-1`) or is gone
 * (`-2`), so callers can fall back to a label.
 */
export function formatTtlCountdown(ttlMs: number | null, dayLabel = 'd'): string | null {
  if (ttlMs === null || ttlMs < 0) {
    return null;
  }
  const totalSeconds = Math.floor(ttlMs / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  const mmss = `${pad(minutes)}:${pad(seconds)}`;
  if (days > 0) {
    return `${days}${dayLabel} ${pad(hours)}:${mmss}`;
  }
  if (hours > 0) {
    return `${pad(hours)}:${mmss}`;
  }
  return mmss;
}

export function formatRelativeTime(timestamp: number, locale: string, now = Date.now()): string {
  if (!timestamp) {
    return '';
  }
  const deltaSeconds = Math.round((timestamp - now) / 1000);
  const formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 60 * 60 * 24 * 365],
    ['month', 60 * 60 * 24 * 30],
    ['day', 60 * 60 * 24],
    ['hour', 60 * 60],
    ['minute', 60],
  ];
  for (const [unit, seconds] of units) {
    if (Math.abs(deltaSeconds) >= seconds) {
      return formatter.format(Math.round(deltaSeconds / seconds), unit);
    }
  }
  return formatter.format(deltaSeconds, 'second');
}

export function describeServer(result: PingResult): string {
  const parts: string[] = [];
  if (result.serverVersion) {
    parts.push(`Redis ${result.serverVersion}`);
  }
  if (result.role) {
    parts.push(result.role);
  }
  parts.push(`${result.databases} db`);
  return parts.join(' · ');
}

export function sortProfiles(profiles: ConnectionProfile[]): ConnectionProfile[] {
  return [...profiles].sort((left, right) => {
    if (right.updatedAt !== left.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    return left.name.localeCompare(right.name);
  });
}

export function parsePositiveInteger(raw: string, min: number, max: number): number | null {
  if (!/^\d+$/.test(raw.trim())) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return value >= min && value <= max ? value : null;
}

/**
 * What stands in for a server-side path until it is asked for: a fixed run of
 * dots, so the row's shape does not give the real depth or length away. The
 * length is the same wherever a path is masked, whatever the path itself is.
 */
export const PATH_MASK = '•'.repeat(24);

/** Binary byte count for the status page: 236_871_680 → `225.84 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) {
    return `${value} B`;
  }
  return `${value.toFixed(2)} ${units[unit]}`;
}

/**
 * A share of a whole as the report prints it: a percentage that is neither
 * rounded up to `100%` nor down to `0%` unless it truly is. The column answers
 * where the bytes went, and "almost all of them" is a different answer from
 * "all of them" — so a sliver keeps enough decimals to stay visible.
 */
export function percentText(share: number): string {
  if (!(share > 0)) {
    return '0%';
  }
  if (share >= 1) {
    return '100%';
  }
  const percent = share * 100;
  // Below this there is no digit left that a reader could use: say it is there
  // rather than print a zero it is not.
  if (percent < 0.0001) {
    return '<0.0001%';
  }
  // Four decimals let a sliver read as one; trailing zeros come off so a round
  // figure stays `50%`. A share that rounds up to `100.00` is still less than
  // all of it, so it takes another digit rather than lying.
  let digits = 4;
  let text = percent.toFixed(digits);
  while (Number(text) >= 100 && digits < 8) {
    digits += 1;
    text = percent.toFixed(digits);
  }
  return `${text.replace(/\.?0+$/, '')}%`;
}

/**
 * Coarse uptime from `INFO uptime_in_seconds`: `8天` / `8天/3小时` / `3小时/12分钟`.
 *
 * The figure sits against its unit with no space, because a number and the unit it
 * is counted in are one quantity — `8 天` reads as two things that happen to be
 * beside each other, and it is also how the other two duration formats in this file
 * (`humanizeTtl`, `formatTtlCountdown`) have always written it. The two buckets are
 * split on a `/` rather than a space: between two CJK units a space is nearly
 * invisible, so `8天 3小时` scans as one long token and the reader cannot see where
 * the day count stops.
 */
export function formatUptime(
  seconds: number,
  units: { d: string; h: string; m: string },
): string {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '—';
  }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) {
    return hours > 0 ? `${days}${units.d}/${hours}${units.h}` : `${days}${units.d}`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}${units.h}/${minutes}${units.m}` : `${hours}${units.h}`;
  }
  return `${minutes}${units.m}`;
}
