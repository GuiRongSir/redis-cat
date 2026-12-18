import { describe, expect, it } from 'vitest';

import {
  LATITUDE_RANGE,
  LONGITUDE_RANGE,
  SCORE_FLOOR,
  formatCoordinate,
  formatDistance,
  formatScore,
  looksEncoded,
  parseCoordinate,
} from './geo';

describe('parseCoordinate', () => {
  it('accepts a whole number and the decimals Redis stores', () => {
    expect(parseCoordinate('116.4074', 'longitude')).toEqual({ value: 116.4074, problem: null });
    expect(parseCoordinate(' 39.9 ', 'latitude')).toEqual({ value: 39.9, problem: null });
    expect(parseCoordinate('-0.5', 'longitude').value).toBe(-0.5);
    expect(parseCoordinate('0', 'latitude').problem).toBeNull();
  });

  it('separates an empty field from an unusable one', () => {
    expect(parseCoordinate('', 'longitude').problem).toBe('required');
    expect(parseCoordinate('   ', 'latitude').problem).toBe('required');
    expect(parseCoordinate('east', 'longitude').problem).toBe('invalid');
    expect(parseCoordinate('1e999', 'latitude').problem).toBe('invalid');
  });

  it('holds the line at the edges Redis itself accepts', () => {
    expect(parseCoordinate(String(LONGITUDE_RANGE[0]), 'longitude').problem).toBeNull();
    expect(parseCoordinate(String(LONGITUDE_RANGE[1]), 'longitude').problem).toBeNull();
    expect(parseCoordinate('180.1', 'longitude').problem).toBe('outOfRange');
    // A latitude past 85.05 is the mistake a person copying coordinates makes.
    expect(parseCoordinate('85.06', 'latitude').problem).toBe('outOfRange');
    expect(parseCoordinate('85.06', 'longitude').problem).toBeNull();
    expect(parseCoordinate(String(LATITUDE_RANGE[1]), 'latitude').problem).toBeNull();
  });
});

describe('formatCoordinate', () => {
  it('keeps enough decimals to be reproducible', () => {
    expect(formatCoordinate(116.40740185976028442)).toBe('116.407402');
    expect(formatCoordinate(0)).toBe('0.000000');
    expect(formatCoordinate(-39.9042)).toBe('-39.904200');
  });

  it('says there is no position instead of inventing one', () => {
    expect(formatCoordinate(null)).toBe('—');
    expect(formatCoordinate(undefined)).toBe('—');
    expect(formatCoordinate(Number.NaN)).toBe('—');
  });
});

describe('formatDistance', () => {
  it('switches unit as the measure grows', () => {
    expect(formatDistance(0.5)).toBe('50 cm');
    expect(formatDistance(12)).toBe('12 m');
    expect(formatDistance(999.4)).toBe('999 m');
    expect(formatDistance(1067000)).toBe('1067.0 km');
    expect(formatDistance(40_000_000)).toBe('40000 km');
  });

  it('leaves an unmeasured distance blank', () => {
    expect(formatDistance(null)).toBe('—');
    expect(formatDistance(undefined)).toBe('—');
  });
});

describe('looksEncoded', () => {
  it('flags the corner case a plain sorted set produces', () => {
    // Scores of 1 and 2 decode to a position, but not to one anyone placed there.
    expect(looksEncoded(1)).toBe(false);
    expect(looksEncoded(2)).toBe(false);
    expect(looksEncoded(-1)).toBe(false);
    expect(looksEncoded(SCORE_FLOOR)).toBe(true);
    expect(looksEncoded(3_475_900_000_000_000)).toBe(true);
  });

  it('has nothing to say about a missing score', () => {
    expect(looksEncoded(null)).toBe(false);
    expect(looksEncoded(undefined)).toBe(false);
    expect(looksEncoded(Number.NaN)).toBe(false);
  });
});

describe('formatScore', () => {
  it('prints a geohash in full and a rank to four decimals', () => {
    // Rounding this to scientific notation would hide the bits the position is made of.
    expect(formatScore(3_475_900_234_395_076)).toBe('3475900234395076');
    expect(formatScore(1)).toBe('1');
    expect(formatScore(2.5)).toBe('2.5000');
    expect(formatScore(-1)).toBe('-1');
  });

  it('reports a missing score as missing', () => {
    expect(formatScore(null)).toBe('—');
    expect(formatScore(undefined)).toBe('—');
    expect(formatScore(Number.NaN)).toBe('—');
  });
});
