import { CONSOLE_COMMANDS, REDIS_COMMANDS } from './commands';

/** What a completion row stands for. */
export type SuggestionKind = 'command' | 'key';

export interface KeyCandidate {
  key: string;
  /** Blob type when known; shown as the row's right-hand hint. */
  keyType: string | null;
}

export interface Suggestion {
  kind: SuggestionKind;
  /** Text to insert, unquoted. */
  value: string;
  /** Grey hint on the right of the row. */
  detail: string | null;
}

export interface CompletionRequest {
  input: string;
  caret: number;
  /** Key names to offer for an argument. Empty for a command position. */
  keys: KeyCandidate[];
  limit?: number;
}

/** The word the caret sits on, and the list that word wants. */
export interface CompletionTarget {
  kind: SuggestionKind;
  /** The word as typed, without the quotes wrapped around it. */
  text: string;
  /** Character offsets of the word being replaced. */
  from: number;
  to: number;
  /** Argument number, one-based; zero is the command word. */
  argument: number;
}

/** The word to replace plus the candidates for it. */
export interface CompletionResult {
  items: Suggestion[];
  /** Character offsets of the word being replaced. */
  from: number;
  to: number;
}

/** One whitespace-delimited word and where it sits in the line. */
interface Word {
  text: string;
  from: number;
  to: number;
}

const DEFAULT_LIMIT = 100;

function words(input: string): Word[] {
  const found: Word[] = [];
  let start = -1;
  for (let index = 0; index < input.length; index += 1) {
    const blank = /\s/.test(input[index]);
    if (blank && start !== -1) {
      found.push({ text: input.slice(start, index), from: start, to: index });
      start = -1;
    } else if (!blank && start === -1) {
      start = index;
    }
  }
  if (start !== -1) {
    found.push({ text: input.slice(start), from: start, to: input.length });
  }
  return found;
}

/** The word under the caret, or an empty one when the caret sits on a gap. */
function wordAt(input: string, caret: number): { word: Word; index: number } {
  const found = words(input);
  const hit = found.find((word) => caret >= word.from && caret <= word.to);
  if (hit) {
    return { word: hit, index: found.indexOf(hit) };
  }
  return { word: { text: '', from: caret, to: caret }, index: found.filter((w) => w.to <= caret).length };
}

/**
 * The word under the caret and what to complete it with.
 *
 * The whole word is matched rather than only the part before the caret, because
 * the terminal reads its own caret one keystroke late — it searches for tips
 * before it has moved the fake cursor — and truncating there would drop the
 * character just typed. That made a one-letter argument complete to nothing at
 * all, and every longer one lag by a letter.
 */
export function completionTarget(input: string, caret: number): CompletionTarget {
  // A caret beyond the end of the line is the terminal remembering where it sat
  // before the last keystroke, so it is pulled back onto the text: after a
  // backspace it would otherwise land past the word it just shortened.
  let at = Math.min(caret, input.length);
  // The same late caret sits on the command name when the space after it has
  // just been typed. Step over that gap so the argument that started there is
  // the word being completed — otherwise key names only appear once the first
  // letter of the argument has been typed.
  while (at < input.length && /\s/.test(input[at])) {
    at += 1;
  }
  const { word, index } = wordAt(input, at);
  let text = input.slice(word.from, word.to);
  let from = word.from;
  if (text.startsWith('"') || text.startsWith("'")) {
    text = text.slice(1);
    from += 1;
  }
  if (text.length > 0 && (text.endsWith('"') || text.endsWith("'"))) {
    text = text.slice(0, -1);
  }
  return { kind: index === 0 ? 'command' : 'key', text, from, to: word.to, argument: index };
}

/** Roles that name a key rather than a value, field, member or option. */
const KEY_ROLES = new Set(['key', 'src', 'dst', 'newkey']);

interface ArgumentShape {
  /** Role of every fixed argument, starting at one. */
  roles: string[];
  /** Roles of the trailing group repeated by `...`. */
  repeat: string[];
}

/** Read a catalog usage line into the role of each argument position. */
function argumentShape(usage: string): ArgumentShape {
  const roles: string[] = [];
  let repeat: string[] = [];
  let groupStart = -1;
  for (const raw of usage.trim().split(/\s+/).slice(1)) {
    const token = raw.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
    if (token === '' || token === '|') continue;
    if (token === '...') {
      repeat = groupStart >= 0 ? roles.slice(groupStart) : roles.slice(-1);
      continue;
    }
    if (raw.startsWith('[')) groupStart = roles.length;
    roles.push(token);
  }
  return { roles, repeat };
}

/**
 * Whether an argument names a Redis key. Values, fields, members, numbers and
 * option words are not keys: offering key names there misleads and starts a
 * keyspace walk on every keystroke. Commands outside the catalog keep the old
 * permissive behaviour so custom verbs still get key tips.
 */
export function argumentWantsKeys(command: string, argument: number): boolean {
  if (argument < 1) return false;
  const verb = command.trim().split(/\s+/)[0] ?? '';
  const found = REDIS_COMMANDS.find((item) => item.name === verb.toUpperCase());
  if (!found) {
    const lower = verb.toLowerCase();
    const local = CONSOLE_COMMANDS.some(
      (item) => item.name === lower || item.aliases.includes(lower),
    );
    return !local;
  }
  const { roles, repeat } = argumentShape(found.usage);
  const role =
    argument <= roles.length
      ? roles[argument - 1]
      : repeat.length > 0
        ? repeat[(argument - roles.length - 1) % repeat.length]
        : null;
  return role !== null && KEY_ROLES.has(role);
}

/** Rank candidates prefix-first, then substring, preserving catalog order. */
function rank<T>(items: T[], needle: string, text: (item: T) => string, limit: number): T[] {
  if (needle === '') {
    return items.slice(0, limit);
  }
  const prefix: T[] = [];
  const contains: T[] = [];
  for (const item of items) {
    const value = text(item).toLowerCase();
    if (value.startsWith(needle)) {
      prefix.push(item);
    } else if (value.includes(needle)) {
      contains.push(item);
    }
  }
  return [...prefix, ...contains].slice(0, limit);
}

/**
 * Candidates for the word under the caret: command names for the first word,
 * key names afterwards. Purely a function of the prompt text, so the list
 * cannot drift from what a completed line would actually send.
 */
export function suggestCompletions(request: CompletionRequest): CompletionResult | null {
  const limit = request.limit ?? DEFAULT_LIMIT;
  const target = completionTarget(request.input, request.caret);
  const needle = target.text.toLowerCase();

  if (target.kind === 'command') {
    // The console's own verbs lead the list so they are discoverable, then the
    // server commands follow in catalog order.
    const locals = rank(CONSOLE_COMMANDS, needle, (command) => command.name, limit).map<Suggestion>(
      (command) => ({ kind: 'command', value: command.name, detail: 'console' }),
    );
    const commands = rank(REDIS_COMMANDS, needle, (command) => command.name, limit).map<Suggestion>(
      (command) => ({ kind: 'command', value: command.name, detail: command.group }),
    );
    const items = [...locals, ...commands].slice(0, limit);
    return items.length > 0 ? { items, from: target.from, to: target.to } : null;
  }

  if (!argumentWantsKeys(request.input, target.argument)) {
    return null;
  }
  const items = rank(request.keys, needle, (candidate) => candidate.key, limit).map<Suggestion>(
    (candidate) => ({ kind: 'key', value: candidate.key, detail: candidate.keyType }),
  );
  return items.length > 0 ? { items, from: target.from, to: target.to } : null;
}

/** Quote an argument the way `parse_command_line` reads it back. */
export function renderArgument(value: string): string {
  if (!/[\s"'\\]/.test(value)) {
    return value;
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Replace the completed word and park the caret after it.
 *
 * No separator is added: whether the next word follows is the user's call,
 * and the space they type is what asks for the next suggestion list.
 */
export function applySuggestion(
  input: string,
  result: CompletionResult,
  item: Suggestion,
): { input: string; caret: number } {
  const text = item.kind === 'key' ? renderArgument(item.value) : item.value;
  const before = input.slice(0, result.from);
  const after = input.slice(result.to);
  return { input: `${before}${text}${after}`, caret: before.length + text.length };
}
