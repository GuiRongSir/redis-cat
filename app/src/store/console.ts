import { create } from 'zustand';

import i18n, { describeIpcError } from '../i18n';
import { api, toIpcError } from '../lib/ipc';
import { CONSOLE_COMMANDS, type ConsoleCommand } from '../lib/commands';
import { useLicenseNoticeStore } from './licenseNotice';
import {
  adoptLayout,
  layoutPanes,
  paneLeaf,
  removePane as removeFromLayout,
  setSplitRatio as moveSplit,
  splitPane,
  type ConsoleLayout,
  type SplitDirection,
} from '../lib/consoleLayout';
import type { HelpTable } from '../lib/help';
import { MAX_DB } from '../lib/keyspace';
import type { CommandValue } from '../lib/types';
import { useEditionStore } from './edition';
import { refreshHistory } from './history';

export interface ConsoleLine {
  id: number;
  kind: 'input' | 'reply' | 'error';
  text: string;
  /**
   * A reply the terminal draws as a table rather than as a line of text, and
   * which therefore carries no text of its own. `help` is the only one so far.
   */
  table?: HelpTable;
  /**
   * The database an echo ran on. It is written down with the line rather than
   * read back from the console's current pointer, so a transcript that crossed
   * a `SELECT` still shows every command under the prompt it was typed at.
   */
  db?: number;
  elapsedMs: number | null;
  /**
   * The command that produced a reply or error line. Carried into the terminal
   * so its row can offer "favourite this line" next to "copy this line".
   */
  command?: string;
}

const HISTORY_KEY = 'rediscat.console.history';
const HISTORY_LIMIT = 50;

function readHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function persistHistory(history: string[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
  } catch {
    // Storage can be unavailable in locked-down webviews.
  }
}

/** Render a CommandValue tree the way a terminal would. */
export function formatCommandValue(value: CommandValue, depth = 0): string {
  switch (value.kind) {
    case 'status':
    case 'string':
      return value.value;
    case 'integer':
      return `(integer) ${value.value}`;
    case 'error':
      return `(error) ${value.message}`;
    case 'empty':
      return '(nil)';
    case 'array': {
      if (value.value.length === 0) {
        return '(empty array)';
      }
      return value.value
        .map(
          (item, index) =>
            `${index + 1}) ${formatCommandValue(item, depth + 1).replace(/\n/g, '\n   ')}`,
        )
        .join('\n');
    }
    case 'map': {
      if (value.value.length === 0) {
        return '(empty map)';
      }
      return value.value
        .map(
          (item, index) =>
            `${index + 1}) ${item.key}\n   ${formatCommandValue(item.value, depth + 1)}`,
        )
        .join('\n');
    }
    default:
      return '';
  }
}

/** The console's own verb for this line, or null unless the line is only that verb. */
export function consoleLocalCommand(input: string): ConsoleCommand['id'] | null {
  const words = input.toLowerCase().split(/\s+/);
  if (words.length !== 1) {
    return null;
  }
  const verb = words[0];
  for (const command of CONSOLE_COMMANDS) {
    if (command.name === verb || command.aliases.includes(verb)) {
      return command.id;
    }
  }
  return null;
}

/**
 * Where one console writes: the connection it belongs to, the database its
 * profile opens on, and whether the server refuses `SELECT` — a cluster keeps
 * one keyspace and answers that command with an error.
 */
export interface ConsoleTarget {
  id: string;
  db: number;
  cluster: boolean;
  /**
   * Which of the connection's terminals the line belongs to. The first one has
   * no key of its own: its transcript is written under the connection, which is
   * where every console wrote before there could be more than one.
   */
  pane?: string;
}

/** One terminal in a connection's console. */
export interface ConsolePane {
  /** The key its transcript and its database pointer are written under. */
  id: string;
  /** The number the terminal is named by: 1 is the connection's own console. */
  index: number;
}

/** The terminals a console starts with: the connection's own, and nothing else. */
export function defaultPanes(connectionId: string): ConsolePane[] {
  return [{ id: connectionId, index: 1 }];
}

/**
 * The database a `SELECT n` line moves the console to, or null for any other
 * line. Only a well-formed index inside the app's own range is taken here: a
 * malformed or oversized `SELECT` is left for the server to word, exactly as
 * it words an index its `databases` setting does not cover.
 */
export function selectRequest(input: string): number | null {
  const words = input.trim().split(/\s+/);
  if (words.length !== 2 || words[0].toLowerCase() !== 'select' || !/^\d+$/.test(words[1])) {
    return null;
  }
  const db = Number(words[1]);
  return db <= MAX_DB ? db : null;
}

/**
 * Whether a line is the bare `RESET` that clears a connection's own state —
 * authentication, the database its socket stands on, `WATCH`/`MULTI`,
 * subscriptions. `SLOWLOG RESET` and `CONFIG RESETSTAT` share the word but
 * reset the server's bookkeeping instead, so only the command alone counts.
 */
export function resetsConnection(input: string): boolean {
  const words = input.trim().split(/\s+/);
  return words.length === 1 && words[0].toLowerCase() === 'reset';
}

interface ConsoleState {
  /** Transcript per terminal so each tab keeps its own console history. */
  linesByConn: Record<string, ConsoleLine[]>;
  /** Where each terminal currently writes, once a `SELECT` has moved it off the
   *  database the profile opens on. */
  dbByConn: Record<string, number>;
  /** The terminals each connection's console holds, in the order they are
   *  drawn. A connection with no entry shows the one it always had. */
  panesByConn: Record<string, ConsolePane[]>;
  /** Which of those terminals holds the caret. */
  activeByConn: Record<string, string>;
  /** How each console divides its room: the terminals it holds, and the
   *  branches between them. A console with no entry draws them in a row. */
  layoutByConn: Record<string, ConsoleLayout>;
  history: string[];
  running: boolean;
  run: (target: ConsoleTarget, input: string) => Promise<void>;
  /** Empty one terminal's transcript. */
  clear: (key: string) => void;
  /** Forget where a terminal stands, so it writes where its profile opens on. */
  forgetDatabase: (key: string) => void;
  /** Empty the transcript and put the database pointer back on the one the
   *  profile opens on, undoing every `SELECT` the session made. */
  reset: (key: string) => void;
  /** Split a terminal in two and give the new one the caret. The side the
   *  reader asked from keeps its place and the new terminal takes the other
   *  half; a console takes as many terminals as the reader adds. */
  newPane: (connectionId: string, beside?: { paneId: string; direction: SplitDirection }) => string;
  /** Drop a terminal, its transcript and its database pointer. The last one
   *  cannot be closed: a console with no terminal has nowhere to write. */
  closePane: (connectionId: string, paneId: string) => void;
  /** Close every terminal and open the console's first one again, as empty as
   *  the day the connection was added. */
  closeAllPanes: (connectionId: string) => void;
  setActivePane: (connectionId: string, paneId: string) => void;
  /** Move the line of one branch, keeping the share each side takes. */
  setSplitRatio: (connectionId: string, branchId: string, ratio: number) => void;
}

let nextLineId = 0;

/**
 * The database pointers without one terminal's. Having no entry is what makes a
 * terminal write where its profile opens, so dropping the one a `SELECT` — or a
 * server-side `RESET` — left behind is the whole undo.
 */
function withoutDb(state: ConsoleState, key: string): Record<string, number> {
  const dbByConn = { ...state.dbByConn };
  delete dbByConn[key];
  return dbByConn;
}

/**
 * How a console divides its room, kept in step with the terminals it holds: a
 * layout that no longer matches them is not trusted, and one that was never
 * written is read off the list.
 */
function layoutOf(state: ConsoleState, connectionId: string): ConsoleLayout {
  const panes = state.panesByConn[connectionId] ?? defaultPanes(connectionId);
  return adoptLayout(
    state.layoutByConn[connectionId],
    panes.map((pane) => pane.id),
  );
}

export const useConsoleStore = create<ConsoleState>((set, get) => ({
  linesByConn: {},
  dbByConn: {},
  panesByConn: {},
  activeByConn: {},
  layoutByConn: {},
  history: readHistory(),
  running: false,
  run: async (target, input) => {
    const trimmed = input.trim();
    if (!trimmed) {
      return;
    }
    // The terminal, not the connection, is what a transcript belongs to: two
    // terminals of one connection share the socket but never the record.
    const key = target.pane ?? target.id;
    const history = [trimmed, ...get().history.filter((item) => item !== trimmed)].slice(
      0,
      HISTORY_LIMIT,
    );
    persistHistory(history);
    const append = (state: ConsoleState, line: ConsoleLine) => ({
      linesByConn: {
        ...state.linesByConn,
        [key]: [
          ...(state.linesByConn[key] ?? []),
          line.kind === 'input' ? line : { ...line, command: trimmed },
        ],
      },
    });
    set({ history });
    const local = consoleLocalCommand(trimmed);
    if (local === 'clear') {
      // Like a real terminal, clearing wipes the transcript entirely — even the
      // echo of the `clear` line itself.
      set((state) => ({ linesByConn: { ...state.linesByConn, [key]: [] } }));
      return;
    }
    // The command runs on whichever database the console has been moved to.
    const db = get().dbByConn[key] ?? target.db;
    const echo: ConsoleLine = {
      id: nextLineId++,
      kind: 'input',
      text: trimmed,
      db,
      elapsedMs: null,
    };
    if (local === 'history') {
      const listing = [...history]
        .reverse()
        .map((command, index) => `${index + 1}) ${command}`)
        .join('\n');
      set((state) => ({ ...append(state, echo) }));
      set((state) => ({
        ...append(state, { id: nextLineId++, kind: 'reply', text: listing, elapsedMs: null }),
      }));
      return;
    }
    if (local === 'help') {
      // The window is the answer: `help` opens the catalog beside the prompt
      // rather than printing its 157 rows into the record. A table is still a
      // reply the transcript can hold and the terminal can draw (see
      // `ConsoleLine.table` and the `table` slot in VueTerminal) — this verb
      // simply no longer produces one. The echo stays, so the line remains part
      // of the transcript and of `history`.
      set((state) => ({ ...append(state, echo) }));
      return;
    }
    // `SELECT` moves the console's own place rather than the connection's: the
    // keyspace browser behind this tab may be showing the database the profile
    // opened on, and a socket handed to it must not have moved underneath. The
    // next command then opens the session that really stands on `moved`, so
    // everything a prompt promises — replies, `CLIENT INFO`, completion — is
    // answered from there.
    const moved = target.cluster ? null : selectRequest(trimmed);
    if (moved !== null) {
      set((state) => ({
        dbByConn: { ...state.dbByConn, [key]: moved },
        ...append(state, echo),
      }));
      set((state) => ({
        ...append(state, { id: nextLineId++, kind: 'reply', text: 'OK', elapsedMs: null }),
      }));
      return;
    }
    set((state) => ({
      running: true,
      ...append(state, echo),
    }));
    try {
      const result = await api.consoleExec(target.id, db, trimmed);
      set((state) => ({
        running: false,
        ...append(state, {
          id: nextLineId++,
          kind: 'reply',
          text: formatCommandValue(result.value),
          elapsedMs: result.elapsedMs,
        }),
      }));
      // The backend only records write commands; refresh is cheap and keeps an
      // open history panel current whether this was a read or a write.
      refreshHistory();
    } catch (error) {
      const ipcError = toIpcError(error);
      set((state) => ({
        running: false,
        ...append(state, {
          id: nextLineId++,
          kind: 'error',
          // Redis replies stay as the server worded them, and `internal` keeps
          // its diagnostic text; the app's own actionable errors are localized
          // with the same code-to-text map as toasts.
          text:
            ipcError.code === 'internal'
              ? ipcError.message
              : describeIpcError(ipcError, (key) => String(i18n.t(key))),
          elapsedMs: null,
        }),
      }));
    }
  },
  clear: (key) => set((state) => ({ linesByConn: { ...state.linesByConn, [key]: [] } })),
  forgetDatabase: (key) => set((state) => ({ dbByConn: withoutDb(state, key) })),
  reset: (key) =>
    set((state) => ({
      linesByConn: { ...state.linesByConn, [key]: [] },
      dbByConn: withoutDb(state, key),
    })),
  newPane: (connectionId, beside) => {
    const state = get();
    const panes = state.panesByConn[connectionId] ?? defaultPanes(connectionId);
    // The basic edition allows two terminals per connection. While the edition
    // snapshot has not arrived yet, leave the gate open rather than blocking a
    // legitimate action on a slow IPC round trip.
    const info = useEditionStore.getState().info;
    const cap = info?.edition === 'basic' ? info.limits.consolePanes : 0;
    if (cap > 0 && panes.length >= cap) {
      const notice = useLicenseNoticeStore.getState();
      if (notice.inline > 0) {
        notice.nudgeInline();
      } else {
        notice.showBubble(
          i18n.t('settings.licenseLimitConsole', { count: cap }) +
            ' ' +
            i18n.t('errors.licenseRequired'),
        );
      }
      return state.activeByConn[connectionId] ?? panes[0].id;
    }
    // The lowest number nobody holds, so a terminal closed by mistake leaves
    // its name behind for the next one instead of counting up for ever.
    const taken = new Set(panes.map((pane) => pane.index));
    let index = 2;
    while (taken.has(index)) {
      index += 1;
    }
    const pane: ConsolePane = { id: `${connectionId}#${index}`, index };
    // The terminal the reader split from, or the one holding the caret when no
    // side was named: a new terminal always comes from a terminal, never from
    // the console as a whole.
    const layout = layoutOf(state, connectionId);
    const target = beside?.paneId ?? state.activeByConn[connectionId] ?? panes[0].id;
    const direction = beside?.direction ?? 'row';
    let splitTarget = target;
    let grown = splitPane(layout, target, pane.id, direction);
    if (grown === layout) {
      // A side the layout does not know — a terminal the list has already let
      // go of — still gets its terminal, beside the first one it can find.
      [splitTarget] = layoutPanes(layout);
      grown = splitTarget ? splitPane(layout, splitTarget, pane.id, direction) : paneLeaf(pane.id);
    }
    // The new terminal is drawn on the far side of the one it came from, which
    // is where the list names it too: the two orders are read the same way.
    const at = panes.findIndex((item) => item.id === splitTarget);
    const order =
      at < 0
        ? [...panes, pane]
        : [...panes.slice(0, at + 1), pane, ...panes.slice(at + 1)];
    set({
      panesByConn: { ...state.panesByConn, [connectionId]: order },
      activeByConn: { ...state.activeByConn, [connectionId]: pane.id },
      layoutByConn: { ...state.layoutByConn, [connectionId]: grown },
    });
    return pane.id;
  },
  closePane: (connectionId, paneId) => {
    const state = get();
    const panes = state.panesByConn[connectionId] ?? defaultPanes(connectionId);
    const at = panes.findIndex((pane) => pane.id === paneId);
    if (at < 0 || panes.length <= 1) {
      return;
    }
    const rest = panes.filter((_, index) => index !== at);
    const linesByConn = { ...state.linesByConn };
    const dbByConn = { ...state.dbByConn };
    delete linesByConn[paneId];
    delete dbByConn[paneId];
    const active = state.activeByConn[connectionId];
    const nextActive = active && active !== paneId ? active : rest[Math.max(0, at - 1)].id;
    // The branch the terminal sat in closes into the side that is left, so the
    // room it had stays with its neighbour rather than being dealt out again.
    const layout = removeFromLayout(layoutOf(state, connectionId), paneId);
    set({
      panesByConn: { ...state.panesByConn, [connectionId]: rest },
      layoutByConn: {
        ...state.layoutByConn,
        [connectionId]: layout ?? paneLeaf(rest[0].id),
      },
      linesByConn,
      dbByConn,
      activeByConn: { ...state.activeByConn, [connectionId]: nextActive },
    });
  },
  closeAllPanes: (connectionId) => {
    const state = get();
    const panes = state.panesByConn[connectionId] ?? defaultPanes(connectionId);
    // The first terminal is the connection's own, and a console that never
    // recorded its panes still writes its transcript under that key.
    const [first] = defaultPanes(connectionId);
    const linesByConn = { ...state.linesByConn };
    const dbByConn = { ...state.dbByConn };
    for (const pane of [...panes, first]) {
      delete linesByConn[pane.id];
      delete dbByConn[pane.id];
    }
    set({
      panesByConn: { ...state.panesByConn, [connectionId]: [first] },
      activeByConn: { ...state.activeByConn, [connectionId]: first.id },
      layoutByConn: { ...state.layoutByConn, [connectionId]: paneLeaf(first.id) },
      linesByConn,
      dbByConn,
    });
  },
  setActivePane: (connectionId, paneId) =>
    set((state) => ({ activeByConn: { ...state.activeByConn, [connectionId]: paneId } })),
  setSplitRatio: (connectionId, branchId, ratio) =>
    set((state) => ({
      layoutByConn: {
        ...state.layoutByConn,
        [connectionId]: moveSplit(layoutOf(state, connectionId), branchId, ratio),
      },
    })),
}));
