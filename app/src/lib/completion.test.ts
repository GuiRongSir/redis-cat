import { describe, expect, it } from 'vitest';

import {
  applySuggestion,
  argumentWantsKeys,
  completionTarget,
  renderArgument,
  suggestCompletions,
  type KeyCandidate,
} from './completion';

const KEYS: KeyCandidate[] = [
  { key: 'user:1', keyType: 'hash' },
  { key: 'user:2', keyType: 'string' },
  { key: 'session:9', keyType: 'string' },
  { key: 'with space', keyType: 'string' },
];

const at = (input: string, caret = input.length, keys: KeyCandidate[] = KEYS) =>
  suggestCompletions({ input, caret, keys });

describe('suggestCompletions', () => {
  it('completes the first word from the command catalog', () => {
    const result = at('ge');
    const names = result?.items.map((item) => item.value) ?? [];
    expect(names.slice(0, 3)).toEqual(['GET', 'GETDEL', 'GETEX']);
    expect(result?.from).toBe(0);
    expect(result?.to).toBe(2);
  });

  it("offers the console's own verbs at the start of the line", () => {
    const result = at('cle');
    expect(result?.items[0]).toMatchObject({ value: 'clear', detail: 'console' });
  });

  it('prefers prefix matches over substring matches', () => {
    const names = at('xack')?.items.map((item) => item.value) ?? [];
    expect(names[0]).toBe('XACK');
  });

  it('offers keys once the command name is complete', () => {
    const result = at('GET user:');
    expect(result?.items.map((item) => item.value)).toEqual(['user:1', 'user:2']);
    expect(result?.from).toBe(4);
    expect(result?.to).toBe(9);
  });

  it('offers keys on the space after a command, on the caret the terminal reports', () => {
    // The terminal searches for tips before it moves its fake cursor, so the
    // caret still points at the end of `GET` when the space was just typed.
    const late = at('GET ', 3);
    expect(late?.items.map((item) => item.value)).toEqual(KEYS.map((key) => key.key));
    expect(late).toMatchObject({ from: 4, to: 4 });
    expect(at('GET ', 4)).toEqual(late);
  });

  it('keeps command names until the space ends the first word', () => {
    const names = at('GET')?.items.map((item) => item.value) ?? [];
    expect(names.slice(0, 3)).toEqual(['GET', 'GETDEL', 'GETEX']);
    expect(names).not.toContain('user:1');
  });

  it('completes the whole word the caret sits inside, not the line end', () => {
    const input = 'GET user:1 EX 60';
    const result = suggestCompletions({ input, caret: 6, keys: KEYS });
    expect(result?.items.map((item) => item.value)).toEqual(['user:1']);
    expect(result?.from).toBe(4);
    expect(result?.to).toBe(10);
  });

  it('returns nothing for an unknown prefix', () => {
    expect(at('zzzz')).toBeNull();
    expect(at('GET nothing-')).toBeNull();
  });

  it('ignores a leading quote while matching', () => {
    const result = at('GET "user');
    expect(result?.items[0]?.value).toBe('user:1');
    expect(result?.from).toBe(5);
  });

  it('returns null when there is nothing to complete', () => {
    expect(at('', 0, [])).not.toBeNull(); // catalog still offers everything
    expect(at('GET ', 4, [])).toBeNull();
  });

  it('does not offer keys where the command wants a value', () => {
    expect(at('SET demo:777 ')).toBeNull();
    expect(at('SET demo:777 v')).toBeNull();
    expect(at('HSET user:1 name Ada ')).toBeNull();
    expect(at('GET user:1')).not.toBeNull();
    expect(at('MGET user:1 user:2 ')).not.toBeNull();
  });
});

describe('completionTarget', () => {
  it('names the list each position of the line wants', () => {
    expect(completionTarget('GET', 3)).toMatchObject({ kind: 'command', text: 'GET', from: 0, to: 3 });
    expect(completionTarget('GET use', 7)).toMatchObject({ kind: 'key', text: 'use', from: 4, to: 7 });
  });

  it('matches the whole word, because the terminal reports its caret one keystroke late', () => {
    // Truncating the word at the caret would drop the letter just typed, which
    // left a one-letter argument with nothing to complete and every longer one
    // a letter behind.
    expect(completionTarget('GET demo:777', 8)).toMatchObject({ kind: 'key', text: 'demo:777' });
    expect(completionTarget('GET d', 4)).toMatchObject({ kind: 'key', text: 'd' });
    // And a late caret can sit past the end of what is there now, which it has
    // already shortened with a backspace.
    expect(completionTarget('GET use', 8)).toMatchObject({ kind: 'key', text: 'use' });
  });

  it('has nothing to complete on a gap between words', () => {
    expect(completionTarget('GET ', 4)).toMatchObject({ kind: 'key', text: '' });
    expect(completionTarget('', 0)).toMatchObject({ kind: 'command', text: '' });
  });

  it('steps over the gap the caret has not crossed yet', () => {
    expect(completionTarget('GET ', 3)).toMatchObject({ kind: 'key', text: '', from: 4, to: 4 });
    expect(completionTarget('GET', 3)).toMatchObject({ kind: 'command', text: 'GET' });
  });

  it('reads a quoted word without the quote wrapped around it', () => {
    expect(completionTarget('GET "user', 9)).toMatchObject({ text: 'user', from: 5, to: 9 });
  });
});

describe('renderArgument', () => {
  it('leaves simple keys alone', () => {
    expect(renderArgument('user:42')).toBe('user:42');
  });

  it('quotes and escapes keys with spaces or quotes', () => {
    expect(renderArgument('with space')).toBe('"with space"');
    expect(renderArgument('say "hi"')).toBe('"say \\"hi\\""');
  });
});

describe('applySuggestion', () => {
  it('replaces the word without adding a separator', () => {
    const result = at('ge');
    const next = applySuggestion('ge', result!, result!.items[0]);
    expect(next.input).toBe('GET');
    expect(next.caret).toBe(3);
  });

  it('keeps the rest of the line intact', () => {
    const result = at('GET us');
    const next = applySuggestion('GET us', result!, result!.items[0]);
    expect(next.input).toBe('GET user:1');
    expect(next.caret).toBe(10);
  });

  it('does not add a space when the next argument is already there', () => {
    const input = 'GET user EX 60';
    const result = suggestCompletions({ input, caret: 5, keys: KEYS });
    const next = applySuggestion(input, result!, result!.items[1]);
    expect(next.input).toBe('GET user:2 EX 60');
    expect(next.caret).toBe(10);
  });

  it('quotes a key that needs it without adding a space', () => {
    const result = at('GET with');
    const next = applySuggestion('GET with', result!, result!.items[0]);
    expect(next.input).toBe('GET "with space"');
    expect(next.caret).toBe(16);
  });
});

describe('argumentWantsKeys', () => {
  it('names key positions from the catalog usage', () => {
    expect(argumentWantsKeys('GET', 1)).toBe(true);
    expect(argumentWantsKeys('SET', 1)).toBe(true);
    expect(argumentWantsKeys('SET', 2)).toBe(false);
    expect(argumentWantsKeys('SET', 3)).toBe(false);
    expect(argumentWantsKeys('HSET', 2)).toBe(false);
    expect(argumentWantsKeys('HSET', 4)).toBe(false);
    expect(argumentWantsKeys('SCAN', 1)).toBe(false);
    expect(argumentWantsKeys('KEYS', 1)).toBe(false);
  });

  it('keeps repeated and subcommand key positions', () => {
    expect(argumentWantsKeys('MGET', 5)).toBe(true);
    expect(argumentWantsKeys('COPY', 2)).toBe(true);
    expect(argumentWantsKeys('COPY', 3)).toBe(false);
    expect(argumentWantsKeys('RENAME', 2)).toBe(true);
    expect(argumentWantsKeys('MEMORY', 1)).toBe(false);
    expect(argumentWantsKeys('MEMORY', 2)).toBe(true);
    expect(argumentWantsKeys('XINFO', 2)).toBe(true);
  });

  it('skips console verbs and stays permissive for unknown commands', () => {
    expect(argumentWantsKeys('clear', 1)).toBe(false);
    expect(argumentWantsKeys('CLEAR', 1)).toBe(false);
    expect(argumentWantsKeys('cls', 1)).toBe(false);
    expect(argumentWantsKeys('MYCMD', 1)).toBe(true);
    expect(argumentWantsKeys('SET', 0)).toBe(false);
  });
});
