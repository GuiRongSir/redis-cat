/**
 * Redaction rules (M4-5): hide a value by the shape of its key name.
 *
 * Some keys hold secrets the reader should never see laid out — a stored
 * password, an API token, a signed session blob. A rule names that shape with a
 * Redis glob (the same syntax `SCAN MATCH` uses) and the value panel then keeps
 * the payload behind a gate until it is opened on purpose. The match runs on the
 * key alone: the value is never read to decide whether to hide it.
 *
 * The rules belong to a connection rather than to the application: a production
 * cluster and a scratch database do not agree on what counts as a secret.
 */

export interface RedactRule {
  id: string;
  /** Redis glob, e.g. `session:*` or `*api_token*`. */
  pattern: string;
  /** A disabled rule is kept but does not hide anything. */
  enabled: boolean;
}

/** Trim and reject a blank pattern; a pasted field stays honest. */
export function normalizePattern(pattern: string): string | null {
  const trimmed = pattern.trim();
  return trimmed === '' ? null : trimmed;
}

/** A fresh handle for a rule that has just been written. */
export function newRuleId(): string {
  return `redact-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * A Redis glob translated into an anchored regular expression.
 *
 * `*` stands for any run of characters, `?` for exactly one, `[abc]` for a set
 * (with `[^abc]` / `[!abc]` negating it) and `\` escapes the character after it.
 * Everything else is literal. Newlines are matched too, since a key may hold
 * one, so the whole thing is anchored across the entire name.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = '^';
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index]!;
    switch (char) {
      case '*':
        source += '[\\s\\S]*';
        index += 1;
        break;
      case '?':
        source += '[\\s\\S]';
        index += 1;
        break;
      case '[': {
        // Find the class's closing bracket, letting a leading `!`/`^` sit inside.
        let end = index + 1;
        if (pattern[end] === '!' || pattern[end] === '^') {
          end += 1;
        }
        if (pattern[end] === ']') {
          end += 1; // A `]` first is a literal member of the set.
        }
        while (end < pattern.length && pattern[end] !== ']') {
          end += 1;
        }
        if (end >= pattern.length) {
          // No closing bracket: the `[` was just a character.
          source += '\\[';
          index += 1;
          break;
        }
        let body = pattern.slice(index + 1, end);
        let negated = false;
        if (body.startsWith('!') || body.startsWith('^')) {
          negated = true;
          body = body.slice(1);
        }
        // Escape what would end or negate the class, and stray backslashes; keep
        // `-` unescaped so ranges like `[0-9]` survive.
        const escaped = body.replace(/[\\\]^]/g, '\\$&');
        source += `[${negated ? '^' : ''}${escaped === '' ? '\\s\\S' : escaped}]`;
        index = end + 1;
        break;
      }
      case '\\': {
        const next = pattern[index + 1];
        if (next === undefined) {
          source += '\\\\';
          index += 1;
          break;
        }
        source += escapeLiteral(next);
        index += 2;
        break;
      }
      default:
        source += escapeLiteral(char);
        index += 1;
    }
  }
  source += '$';
  return new RegExp(source);
}

function escapeLiteral(char: string): string {
  return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

/** Whether a key name matches one glob. */
export function matchesKey(key: string, pattern: string): boolean {
  return globToRegExp(pattern).test(key);
}

/** The first enabled rule that hides this key, or null when none does. */
export function matchingRule(key: string, rules: RedactRule[]): RedactRule | null {
  for (const rule of rules) {
    if (rule.enabled && matchesKey(key, rule.pattern)) {
      return rule;
    }
  }
  return null;
}

/** Whether a key's value should be hidden behind a redaction gate. */
export function isRedacted(key: string, rules: RedactRule[]): boolean {
  return matchingRule(key, rules) !== null;
}
