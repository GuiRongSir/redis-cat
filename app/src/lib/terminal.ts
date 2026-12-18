import type { Message } from 'vue-web-terminal';

import type { ConsoleLine } from '../store/console';
import { formatLatency } from './format';

/** Upstream message plus the command whose row it is, for inline actions. */
export type TranscriptMessage = Message & { favoriteCommand?: string };

/**
 * The transcript this client keeps is plain text, but the terminal draws two of
 * its message kinds through `innerHTML`. Every string that reaches that path is
 * escaped here, once, rather than trusted to whichever caller assembled it — a
 * `GET "<script>"` must never become markup.
 */
const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);
}

/** Code points that take no column: combining marks and variation selectors. */
const ZERO_WIDTH = /[\u0300-\u036f\u0483-\u0489\u0591-\u05bd\u0610-\u061a\u064b-\u065f\u20d0-\u20f0\u200d\ufe00-\ufe0f]/;

/** Code points that take two: CJK and fullwidth ranges, and emoji. */
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|[\u{1f300}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;

/**
 * How many terminal columns a piece of text occupies. The terminal is a grid of
 * cells, so length has to be measured in columns rather than in characters — a
 * Chinese name is twice as much to show as an ASCII one of the same length, and
 * counting code points would let one run to double the other's width.
 */
export function cellWidth(text: string): number {
  let cells = 0;
  for (const char of text) {
    if (ZERO_WIDTH.test(char)) {
      continue;
    }
    cells += WIDE.test(char) ? 2 : 1;
  }
  return cells;
}

/**
 * Text clipped to a number of terminal columns, with an ellipsis when it had to
 * be cut. Never a character budget: the cut falls after the last whole
 * character that still fits, so a pair-width character is dropped rather than
 * split down a column.
 */
export function clipToCells(text: string, cells: number): string {
  if (cellWidth(text) <= cells) {
    return text;
  }
  const budget = Math.max(0, cells - 1); // the ellipsis takes a column of its own
  let used = 0;
  let kept = '';
  for (const char of text) {
    const width = ZERO_WIDTH.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
    if (used + width > budget) {
      break;
    }
    used += width;
    kept += char;
  }
  return `${kept}…`;
}

/**
 * The name's share of the prompt. `--name-cap` gives a headline twenty
 * ideographs, which is forty of these columns; the prompt is held to the same
 * amount so the connection above the transcript says what the tab and the
 * sidebar say, and an echo keeps to one terminal line.
 */
export const PROMPT_NAME_CELLS = 40;

/**
 * The database's share of the prompt. It carries whatever a person named it —
 * an alias and the real index in brackets — so it gets a measure of its own
 * rather than borrowing the connection name's, and an overlong alias is cut
 * instead of pushing the caret onto a second line.
 */
export const PROMPT_DB_CELLS = 18;

/**
 * One command as the terminal paints it: the leading word is the command, a
 * `-`-prefixed word is an option, the rest are arguments. The terminal colours a
 * line through this one function — the line being typed, the echo of the line
 * that ran, and a transcript replayed into a fresh terminal all come from here,
 * so the three cannot drift apart. Escaping is part of it: every one of those
 * three is rendered through `innerHTML`.
 */
export function commandHtml(command: string): string {
  return command.split(/\r?\n/).map(formatCommandLine).join('<br/>');
}

function formatCommandLine(text: string): string {
  let formatted = '';
  let expectCommand = true;
  for (const word of text.split(/(\s+)/)) {
    if (!word) {
      continue;
    }
    if (/^\s/.test(word)) {
      formatted += word;
      continue;
    }
    const html = escapeHtml(word);
    if (expectCommand) {
      formatted += `<span class="t-cmd-key">${html}</span>`;
    } else if (word.startsWith('-')) {
      formatted += `<span class="t-cmd-arg">${html}</span>`;
    } else {
      formatted += html;
    }
    expectCommand = false;
  }
  return formatted;
}

/** The prompt followed by the command, the way a shell writes an echo. */
export function echoHtml(prompt: string, suffix: string, command: string): string {
  return `${escapeHtml(prompt)}${escapeHtml(suffix)}${commandHtml(command)}`;
}

/// Parsing a payload this large is work the render thread should not do for a
/// reply nobody is going to read as a tree anyway.
const JSON_LIMIT = 200_000;

/**
 * A stored value that happens to be JSON is the reply worth folding: the
 * terminal can draw it as a tree. Only objects and arrays qualify — `(nil)`,
 * `(integer) 3` and a bare `120` stay text — and anything that does not parse,
 * including a value the backend truncated mid-document, stays text too.
 */
export function parseJsonValue(text: string): object | undefined {
  const trimmed = text.trim();
  const open = trimmed[0];
  if (open !== '{' && open !== '[') {
    return undefined;
  }
  if (trimmed.length > JSON_LIMIT) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    return typeof value === 'object' && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The levels the terminal is willing to paint a badge for. */
export type TerminalLevel = 'success' | 'error' | 'warning' | 'info' | 'system';

/** One stored line of a reply: its text, and the round trip beside it. */
function replyMessage(line: ConsoleLine): TranscriptMessage {
  if (line.table) {
    // A table reply is drawn whole by the terminal — its own columns, its own
    // rows — so it never passes through the text path below.
    return { type: 'table', content: line.table };
  }
  const json = line.kind === 'reply' ? parseJsonValue(line.text) : undefined;
  if (json) {
    // The terminal's own viewer draws the tree, the depth picker and its copy
    // button, so this line hands the row over to it rather than decorating it:
    // the latency chip has no place in that viewer.
    return { type: 'json', content: json };
  }
  const message: TranscriptMessage = {
    type: 'normal',
    content: line.text,
    class: line.kind === 'error' ? 'error' : undefined,
    tag: line.elapsedMs === null ? undefined : formatLatency(line.elapsedMs),
  };
  if (line.command) {
    message.favoriteCommand = line.command;
  }
  return message;
}

/**
 * A transcript replayed into a fresh terminal. Echoes travel as `html` because
 * the terminal rewrites any other message kind — including `cmdLine` — to
 * `normal`, and a normal message is text: the tags would be printed. The reply
 * lines stay themselves, `json` included, since both types survive that filter.
 *
 * Each echo is written by the prompt that stood when it ran (`promptFor` takes
 * the line's database), so a transcript that crossed a `SELECT` reads as the
 * shell it was rather than as the database the console has since moved to.
 */
export function replayMessages(
  promptFor: (db?: number) => string,
  suffix: string,
  lines: ConsoleLine[],
): TranscriptMessage[] {
  return lines.map((line) =>
    line.kind === 'input'
      ? {
          type: 'html',
          content: echoHtml(promptFor(line.db), suffix, line.text),
          favoriteCommand: line.text,
        }
      : replyMessage(line),
  );
}

/** What a finished command added, minus the echo the terminal drew itself. */
export function replyMessages(lines: ConsoleLine[]): TranscriptMessage[] {
  return lines.filter((line) => line.kind !== 'input').map(replyMessage);
}
