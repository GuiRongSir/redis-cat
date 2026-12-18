import { describe, expect, it } from 'vitest';

import {
  globToRegExp,
  isRedacted,
  matchingRule,
  matchesKey,
  normalizePattern,
  type RedactRule,
} from './redact';

const rule = (over: Partial<RedactRule> = {}): RedactRule => ({
  id: 'r1',
  pattern: 'session:*',
  enabled: true,
  ...over,
});

describe('normalizing a pattern', () => {
  it('trims and rejects the blank', () => {
    expect(normalizePattern('  user:*  ')).toBe('user:*');
    expect(normalizePattern('   ')).toBeNull();
  });
});

describe('matching a key against a glob', () => {
  it('anchors the whole name, so a prefix glob needs the prefix', () => {
    expect(matchesKey('session:42', 'session:*')).toBe(true);
    expect(matchesKey('user:session:42', 'session:*')).toBe(false);
    expect(matchesKey('session:', 'session:*')).toBe(true);
  });

  it('lets a star reach across anything, on either side', () => {
    expect(matchesKey('api_token_secret', '*token*')).toBe(true);
    expect(matchesKey('token', '*token*')).toBe(true);
    expect(matchesKey('anything', '*')).toBe(true);
  });

  it('matches exactly one character with a question mark', () => {
    expect(matchesKey('key1', 'key?')).toBe(true);
    expect(matchesKey('key12', 'key?')).toBe(false);
    expect(matchesKey('key', 'key?')).toBe(false);
  });

  it('reads a bracket as a set, and a leading bang or caret as a negation', () => {
    expect(matchesKey('ka', 'k[abc]')).toBe(true);
    expect(matchesKey('kd', 'k[abc]')).toBe(false);
    expect(matchesKey('kd', 'k[^abc]')).toBe(true);
    expect(matchesKey('ka', 'k[!abc]')).toBe(false);
  });

  it('keeps ranges inside a set', () => {
    expect(matchesKey('user7', 'user[0-9]')).toBe(true);
    expect(matchesKey('userx', 'user[0-9]')).toBe(false);
  });

  it('escapes the character after a backslash', () => {
    expect(matchesKey('a*b', 'a\\*b')).toBe(true);
    expect(matchesKey('axb', 'a\\*b')).toBe(false);
    expect(matchesKey('[x]', '\\[x\\]')).toBe(true);
  });

  it('treats a lone closing bracket as the first member of its set', () => {
    expect(matchesKey(']', '[]]')).toBe(true);
    expect(matchesKey('a', '[]]')).toBe(false);
  });

  it('compiles to a pattern that matches literally what it names', () => {
    expect(globToRegExp('plain.key').source).toBe('^plain\\.key$');
  });
});

describe('deciding whether a value is hidden', () => {
  it('reports the first enabled rule that covers the key', () => {
    const rules = [rule({ id: 'a', pattern: 'user:*' }), rule({ id: 'b', pattern: 'session:*' })];
    expect(matchingRule('session:9', rules)?.id).toBe('b');
    expect(matchingRule('other:9', rules)).toBeNull();
  });

  it('ignores a rule that has been switched off', () => {
    const rules = [rule({ enabled: false })];
    expect(matchingRule('session:9', rules)).toBeNull();
    expect(isRedacted('session:9', rules)).toBe(false);
  });

  it('hides a key when any enabled rule names it', () => {
    expect(isRedacted('session:9', [rule()])).toBe(true);
    expect(isRedacted('cart:9', [rule()])).toBe(false);
    expect(isRedacted('anything', [])).toBe(false);
  });
});
