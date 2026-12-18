import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import type {
  InputTipsSearchHandlerFunc,
  InputTipsSelectHandlerFunc,
  Message,
  SuccessFunc,
} from 'vue-web-terminal';

import packageInfo from '../../package.json';

import { defaultDb } from '../lib/cluster';
import {
  applySuggestion,
  argumentWantsKeys,
  completionTarget,
  suggestCompletions,
  type CompletionResult,
} from '../lib/completion';
import { helpSections, type HelpEntry } from '../lib/help';
import { api, toIpcError } from '../lib/ipc';
import { searchKeyNames, type KeySuggestion } from '../lib/keySuggest';
import { dbLabel } from '../lib/keyspace';
import {
  cellWidth,
  clipToCells,
  commandHtml,
  escapeHtml,
  PROMPT_DB_CELLS,
  PROMPT_NAME_CELLS,
  replayMessages,
  replyMessages,
} from '../lib/terminal';
import type { ConnectionProfile } from '../lib/types';
import { useFavoriteStore } from '../store/favorites';
import { useToastStore } from '../store/toast';
import {
  consoleLocalCommand,
  resetsConnection,
  useConsoleStore,
  type ConsoleLine,
  type ConsoleTarget,
} from '../store/console';
import { ResetCommandDialog } from './ResetCommandDialog';
import { VueTerminal, type TerminalHandle } from './VueTerminal';

/** Commands that need an explicit second Enter before they are sent. */
const DANGEROUS = ['flushall', 'flushdb', 'shutdown', 'swapdb', 'restore'];

/// The same version the package was built with, available before the first IPC
/// reply, so an opening terminal can print its banner immediately.
const APP_VERSION = packageInfo.version;

/// Stable empty transcript so a replay never reads a fresh array.
const EMPTY_LINES: ConsoleLine[] = [];

/** The terminal's own continuation for the tip list. */
type TipsCallback = Parameters<InputTipsSearchHandlerFunc>[3];

/** Draw a completion result, or close the list when there is nothing in it. */
function show(result: CompletionResult | null, callback: TipsCallback) {
  if (!result) {
    callback([], false);
    return;
  }
  callback(
    result.items.map((item) => ({
      content: escapeHtml(item.value),
      description: item.detail ? escapeHtml(item.detail) : '',
    })),
    true,
  );
}

interface ConsolePaneProps {
  profile: ConnectionProfile;
  /** The store's key for this terminal: the connection for the first one. */
  paneId: string;
  /** Whether the completion list may open under the caret. */
  completion: boolean;
  /** Whether this terminal is the one in front, so it may take the caret. */
  inFront: boolean;
  /** Open the command catalog, which belongs to the console rather than a pane. */
  onHelp: () => void;
}

/** What the console's toolbar can ask of whichever terminal holds the caret. */
export interface ConsolePaneHandle {
  focus: () => void;
  /** Empty the transcript, leaving the terminal standing where it is. */
  clear: () => void;
  /** Empty it and put the database pointer back where the profile opens. */
  reset: () => void;
  /** Put a saved snippet on the line and take the caret. */
  insert: (body: string) => void;
}

/**
 * One terminal of a console. Every terminal is a transcript of its own — its
 * own prompt, its own database, its own record — over the connection the
 * console belongs to. What it shares with its siblings is the socket and the
 * command history, exactly as two shells on one host would.
 */
export const ConsolePane = forwardRef<ConsolePaneHandle, ConsolePaneProps>(
  function ConsolePane({ profile, paneId, completion, inFront, onHelp }, ref) {
    const { t } = useTranslation();
    const run = useConsoleStore((state) => state.run);
    const clear = useConsoleStore((state) => state.clear);
    const forgetDatabase = useConsoleStore((state) => state.forgetDatabase);
    const reset = useConsoleStore((state) => state.reset);

    const terminalRef = useRef<TerminalHandle>(null);

    // The same catalog the help window reads also explains the rows in the tip
    // list. Flatten it once per locale so a highlighted command has its prose
    // and usage at hand without another lookup on every keystroke.
    const helpByCommand = useMemo(() => {
      const found = new Map<string, HelpEntry>();
      for (const section of helpSections((key) => t(key))) {
        for (const entry of section.entries) {
          for (const name of entry.name.split(',')) {
            found.set(name.trim().toUpperCase(), entry);
          }
        }
      }
      return found;
    }, [t]);
    const tipDetail = useCallback(
      (value: string) => {
        const entry = helpByCommand.get(value.toUpperCase());
        if (entry) {
          return { name: entry.name, description: entry.description, usage: entry.usage };
        }
        // A row the catalog does not know is a key: the short name in the list
        // is clipped, so the panel carries the whole one once, with a copy
        // button beside it rather than a second copy in the usage box.
        return {
          name: value,
          isKey: true,
          description: '',
          usage: '',
          copyValue: value,
          copyLabel: t('console.copyTipKeyName'),
        };
      },
      [helpByCommand, t],
    );

    // Where this terminal writes. The profile's own database is the start; a
    // `SELECT` moves it off that one, and the prompt, the commands and the key
    // completion all follow that pointer alone.
    const movedDb = useConsoleStore((state) => state.dbByConn[paneId]);
    const seedDb = defaultDb(profile.mode, profile.db);
    const db = movedDb ?? seedDb;
    const target = useMemo<ConsoleTarget>(
      () => ({ id: profile.id, db: seedDb, cluster: profile.mode === 'cluster', pane: paneId }),
      [profile.id, seedDb, profile.mode, paneId],
    );
    const pushToast = useToastStore((state) => state.push);
    const bumpFavorites = useFavoriteStore((state) => state.bump);
    const favoriteContent = useCallback(
      (content: string) => {
        const title =
          content
            .split('\n', 1)[0]
            ?.trim()
            .slice(0, 50) || content.trim().slice(0, 50);
        api
          .favoriteAdd(profile.id, title, content)
          .then(() => {
            bumpFavorites();
            pushToast('success', t('console.favoriteAdded'));
          })
          .catch((error) => pushToast('error', toIpcError(error).message));
      },
      [profile.id, bumpFavorites, pushToast, t],
    );

    // Terminal prompt mirrors redis-cli's `host:db>` convention, using the
    // connection's display name and the database the console writes to — and the
    // account in between, since one host is usually shared by several ACL users
    // and the commands run as whichever this session authenticated as. Redis
    // calls its unnamed account `default`, so that is what a connection without
    // one reports.
    //
    // The name is shortened to the same amount a headline shows, because the
    // terminal has no box to measure itself against: it lays out in columns, and
    // a prompt longer than one line would push the command the reader is typing
    // off the screen. The full name stays in the tab, the sidebar and the header
    // above.
    //
    // The database is named the way the key browser names its rows — an alias
    // leads, the index follows in brackets — so `SELECT 2` on a database called
    // `缓存` reads `…:缓存[2]`, and one with no alias `…:db2`.
    //
    // It is a function of the database rather than one string: a transcript that
    // crossed a `SELECT` has to replay each echo under the prompt it ran at, and
    // the prompt line itself asks for the console's current one.
    const promptAt = useCallback(
      (at?: number) =>
        `${clipToCells(profile.name, PROMPT_NAME_CELLS)}-${
          profile.username?.trim() || 'default'
        }:${clipToCells(dbLabel(profile, at ?? db), PROMPT_DB_CELLS)}`,
      [profile, db],
    );
    const prompt = promptAt();
    const suffix = '>';

    // Completion asks the server, never the browser's cached key list: this pane
    // is what writes and deletes keys, and a snapshot would go on offering the
    // names a `DEL` removed while never learning the one a `SET` just wrote.
    //
    // The terminal hides its tip list the instant it is redrawn and shows it
    // again only once the caret has moved, so a callback that answers later
    // leaves the list invisible. Every keystroke therefore answers for itself,
    // from whatever the last walk had already brought back, and starts the walk
    // the next one will need. The candidates of that walk are also what the
    // picked tip resolves against, since the terminal hands it back as plain
    // text.
    //
    // The empty needle is filled ahead of time: a pane warms it on mount and
    // after each command, so the space following `GET` can open the key list
    // without waiting for a round trip.
    const heldRef = useRef<KeySuggestion | null>(null);
    // The needle whose walk is still in flight, so one keystroke cannot queue two.
    const walkingRef = useRef<string | null>(null);
    // The word under the caret as of the last keystroke, so a walk that comes
    // back for a word the user has since edited away is dropped instead of drawn.
    const needleRef = useRef('');
    // Key names belong to one database, so moving to another drops the walk it
    // filled and any answer still travelling back from the old one.
    const generationRef = useRef(0);
    // A command that has just run refreshes the cache through the callback it
    // was created with. Read the source here so a `SELECT` cannot let that old
    // callback write the previous database's names into the new one's cache.
    const keySourceRef = useRef({ connectionId: profile.id, db });
    keySourceRef.current = { connectionId: profile.id, db };
    const completionRef = useRef(completion);
    completionRef.current = completion;
    /// The command that already asked for a confirmation and waits for it.
    const armedRef = useRef<string | null>(null);
    /// The `RESET` line a dialog is holding. The terminal has already echoed it —
    /// its reply is owed to that same callback once the dialog answers.
    const pendingReset = useRef<{ command: string; success: SuccessFunc } | null>(null);
    const [resetOpen, setResetOpen] = useState(false);

    const startWalk = useCallback((needle: string) => {
      if (walkingRef.current === needle) {
        return;
      }
      const generation = generationRef.current;
      const { connectionId, db: atDb } = keySourceRef.current;
      walkingRef.current = needle;
      searchKeyNames(connectionId, atDb, needle)
        .then((walk) => {
          if (generation === generationRef.current && needleRef.current.startsWith(walk.needle)) {
            heldRef.current = walk;
          }
        })
        .catch(() => {
          // A tip list that cannot be built is not a command that failed.
          if (generation === generationRef.current) {
            heldRef.current = null;
          }
        })
        .finally(() => {
          if (generation === generationRef.current && walkingRef.current === needle) {
            walkingRef.current = null;
          }
        });
    }, []);

    /** Drop names from before the last command and fill the empty needle again. */
    const refreshKeys = useCallback(() => {
      generationRef.current += 1;
      heldRef.current = null;
      walkingRef.current = null;
      needleRef.current = '';
      if (completionRef.current) {
        startWalk('');
      }
    }, [startWalk]);

    useEffect(() => {
      generationRef.current += 1;
      heldRef.current = null;
      walkingRef.current = null;
      needleRef.current = '';
    }, [paneId, profile.id, db]);

    useEffect(() => {
      if (!completion) {
        refreshKeys();
        return;
      }
      startWalk('');
    }, [completion, paneId, profile.id, db, refreshKeys, startWalk]);

    // One transcript per terminal lives in the store, so the terminal is handed
    // a way to read it instead of a copy taken at this render: a terminal built
    // later — when the pane is remounted, say — then starts from everything the
    // transcript holds, not from whatever the first render of this pane
    // remembered, which was usually nothing at all. Every echo is written under
    // the database it ran at, so the transcript keeps each prompt it was typed
    // at.
    const getInitLog = useCallback((): Message[] => {
      const stored = useConsoleStore.getState().linesByConn[paneId] ?? EMPTY_LINES;
      const replay = replayMessages(promptAt, suffix, stored);
      if (stored.length > 0) {
        return replay;
      }
      // A fresh pane says where it is before the first prompt. The title sits
      // between two runs of dashes and everything else is framed by a rule
      // above and below, so the block reads as one message.
      const brand = t('app.name');
      const title = t('console.welcome', { name: brand });
      // Both rules are exactly `width` cells wide. The title's surrounding
      // spaces are non-breaking so HTML cannot collapse them and skew the
      // count differently in Chinese and English.
      const width = 32;
      const padding = Math.max(0, width - cellWidth(title) - 2);
      const left = Math.floor(padding / 2);
      const right = padding - left;
      const [titleBefore, titleAfter = ''] = t('console.welcome', { name: '\u0000' }).split('\u0000');
      const [versionBefore, versionAfter = ''] = t('console.welcomeVersion', {
        version: '\u0000',
      }).split('\u0000');
      const banner: Message[] = [
        {
          type: 'html',
          content: `<span class="console-banner__frame">${'-'.repeat(left)}&nbsp;${escapeHtml(titleBefore)}<span class="console-banner__brand">${escapeHtml(brand)}${escapeHtml(titleAfter)}</span>&nbsp;${'-'.repeat(right)}</span>`,
        },
        {
          type: 'html',
          content: `<span class="console-banner__label">${escapeHtml(versionBefore)}</span><span class="console-banner__version">${escapeHtml(APP_VERSION)}</span>${escapeHtml(versionAfter)}`,
        },
        { type: 'normal', content: t('console.welcomeConnection', { name: profile.name }) },
        { type: 'normal', content: t('console.welcomeHint') },
        {
          type: 'html',
          content: `<span class="console-banner__frame">${'-'.repeat(width)}</span>`,
        },
      ];
      return [...banner, ...replay];
    }, [paneId, profile.name, promptAt, t]);

    // Coming in front of the user is a request to be typing. The caret is given
    // up while the page sits hidden behind another tab or sub-page, so this is
    // also how a terminal that was just brought forward gets it back.
    useEffect(() => {
      if (inFront) {
        terminalRef.current?.focus();
      }
    }, [inFront]);

    /**
     * Run one line and hand back the part of the transcript it added, so a
     * caller can judge the reply — a `RESET` the server refused must not move
     * the console — and the terminal can be given all of it in one go.
     */
    const runLines = useCallback(
      async (command: string) => {
        const before = useConsoleStore.getState().linesByConn[paneId] ?? [];
        const lastId = before.length > 0 ? before[before.length - 1].id : -1;
        await run(target, command);
        const after = useConsoleStore.getState().linesByConn[paneId] ?? [];
        return after.filter((line) => line.id > lastId);
      },
      [paneId, run, target],
    );

    /** Send one line and hand its replies back to the terminal, then the prompt. */
    const execute = useCallback(
      async (command: string, success: SuccessFunc) => {
        let lines: ConsoleLine[];
        try {
          lines = await runLines(command);
        } catch (error) {
          // `run` records its own failures; this keeps the prompt alive if it
          // ever does not.
          const message = error instanceof Error ? error.message : String(error);
          success({ type: 'normal', content: message, class: 'error' });
          return;
        }
        const local = consoleLocalCommand(command);
        if (local === 'clear') {
          // The stored transcript is already empty; the one on screen is not.
          terminalRef.current?.clear();
          success();
          return;
        }
        if (local === 'help') {
          // The word itself only leaves its echo in the transcript; the catalog
          // opens beside it, where it can be searched rather than scrolled past.
          onHelp();
        }
        const replies = replyMessages(lines);
        success(replies.length > 0 ? replies : undefined);
      },
      [onHelp, runLines],
    );

    /**
     * One submitted line. The terminal has already echoed it, which is what
     * makes arming a destructive command cheap: the line is put back for the
     * second Enter instead of being retyped.
     */
    const exec = useCallback(
      (command: string, success: SuccessFunc) => {
        const trimmed = command.trim();
        if (!trimmed) {
          success();
          return;
        }
        const verb = trimmed.split(/\s+/)[0].toLowerCase();
        // `RESET` is not a write — it wipes the connection's own state, which is
        // the ground this console stands on: the database its socket is pinned
        // to, the credentials it authenticated with, `WATCH`/`MULTI`, its
        // subscriptions. That is more than a prompt line can say, so it asks in
        // a dialog before anything goes on the wire, and holds this callback
        // until the answer is in.
        if (resetsConnection(trimmed)) {
          pendingReset.current = { command: trimmed, success };
          setResetOpen(true);
          return;
        }
        if (DANGEROUS.includes(verb) && armedRef.current !== trimmed) {
          armedRef.current = trimmed;
          terminalRef.current?.push({
            type: 'normal',
            content: t('console.confirmDanger'),
            class: 'warning',
          });
          success();
          terminalRef.current?.setCommand(trimmed);
          return;
        }
        armedRef.current = null;
        // The line may have written or removed keys. Fill the empty needle from
        // the keyspace again so the next command's argument list is not a
        // snapshot taken before this one ran.
        void execute(trimmed, success).finally(refreshKeys);
      },
      [execute, refreshKeys, t],
    );

    /**
     * Answer the held `RESET`. A successful reply means the server has already
     * moved that socket to db0 and dropped its authentication — the backend has
     * dropped the session handle along with it — so the console's own pointer
     * follows: the next line is asked of the database the profile opens on, and
     * the prompt says so. A refused `RESET` leaves both where they were.
     */
    async function confirmReset() {
      const pending = pendingReset.current;
      pendingReset.current = null;
      setResetOpen(false);
      if (!pending) {
        return;
      }
      let lines: ConsoleLine[];
      try {
        lines = await runLines(pending.command);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        pending.success({ type: 'normal', content: message, class: 'error' });
        terminalRef.current?.focus();
        return;
      }
      const replies = replyMessages(lines);
      pending.success(replies.length > 0 ? replies : undefined);
      if (!lines.some((line) => line.kind === 'error')) {
        forgetDatabase(paneId);
      }
      // The press left the caret in the dialog's button, and the terminal only
      // lights its cursor while the line has the focus.
      terminalRef.current?.focus();
    }

    /** Put the held line back, unexecuted, where the reader can look at it again. */
    function cancelReset() {
      const pending = pendingReset.current;
      pendingReset.current = null;
      setResetOpen(false);
      pending?.success();
      if (pending) {
        terminalRef.current?.setCommand(pending.command);
      }
      terminalRef.current?.focus();
    }

    /**
     * Completion for the word under the caret, rendered by the terminal's own
     * tip list. Tips are markup, so both halves are escaped; the select handler
     * below matches a picked tip by that same escaped text.
     *
     * The answer is always synchronous. Command names come from the catalog; key
     * names come from the last walk of the keyspace, which this same call starts
     * for the next keystroke. The server matches key names as substrings, so a
     * walk of `d` holds every name a walk of `de` would find — typing on from a
     * cached needle costs nothing until that needle's walk was cut short. The
     * empty needle is warmed before typing starts, so the list is also ready for
     * the space right after a command name.
     */
    const search = useCallback<InputTipsSearchHandlerFunc>(
      (command, caret, _store, callback) => {
        if (!completionRef.current) {
          callback([], false);
          return;
        }
        const target = completionTarget(command, caret);
        needleRef.current = target.text;
        const held = heldRef.current;

        if (target.kind === 'command') {
          show(suggestCompletions({ input: command, caret, keys: [] }), callback);
          // While the verb is being typed, keep the list for its first argument
          // ready in case the warmed walk never came back.
          if (!held && !walkingRef.current) {
            startWalk('');
          }
          return;
        }
        // Values, fields, members and options are not keys: close the list and
        // skip the keyspace walk that would otherwise run on every keystroke.
        if (!argumentWantsKeys(command, target.argument)) {
          callback([], false);
          return;
        }
        // A space after the command already asks for a key, even before a single
        // letter of it has been typed. The warmed empty-needle walk answers here
        // and the list opens on that keystroke instead of waiting for one more.
        show(suggestCompletions({ input: command, caret, keys: held?.items ?? [] }), callback);

        const covered =
          held !== null &&
          (held.needle === target.text || (!held.partial && target.text.startsWith(held.needle)));
        if (covered || walkingRef.current === target.text) {
          return;
        }
        startWalk(target.text);
      },
      [startWalk],
    );

    const select = useCallback<InputTipsSelectHandlerFunc>((command, caret, item, callback) => {
      const keys = heldRef.current?.items ?? [];
      const result = suggestCompletions({ input: command, caret, keys });
      const picked = result?.items.find(
        (candidate) => escapeHtml(candidate.value) === item.content,
      );
      if (!result || !picked) {
        callback(command);
        return;
      }
      // No separator is appended: the user decides when the next word starts,
      // and that keystroke is what asks for the next suggestion list.
      callback(applySuggestion(command, result, picked).input);
    }, []);

    /** Append a saved snippet to the line: the terminal owns the caret. */
    const insertSnippet = useCallback((body: string) => {
      const handle = terminalRef.current;
      if (!handle) {
        return;
      }
      const current = handle.getCommand().trimEnd();
      handle.setCommand(current ? `${current} ${body}` : body);
      handle.focus();
    }, []);

    /**
     * Empty the transcript and leave the terminal standing where it is: same
     * database, same line under the caret. The press that opened the menu left
     * the caret in that button, and the terminal only lights its cursor while
     * the line has the focus — emptying the transcript is not a reason to stop
     * being able to type.
     */
    const clearTranscript = useCallback(() => {
      armedRef.current = null;
      clear(paneId);
      terminalRef.current?.clear();
      terminalRef.current?.focus();
    }, [clear, paneId]);

    /**
     * Empty it and undo what the session moved: the database pointer goes back
     * to the one the profile opens on, and a half-typed line — with the
     * confirmation it may have been waiting for — goes with it. The completion
     * walk follows the pointer down, since the pane drops it whenever the
     * database changes.
     */
    const resetConsole = useCallback(() => {
      armedRef.current = null;
      reset(paneId);
      terminalRef.current?.clear();
      terminalRef.current?.setCommand('');
      terminalRef.current?.focus();
    }, [paneId, reset]);

    // The toolbar keeps a record of this handle from the moment the pane is
    // mounted, so it is built from stable callbacks and kept as it is: a new
    // object on every render would leave that record pointing at an old one.
    useImperativeHandle(
      ref,
      () => ({
        focus: () => terminalRef.current?.focus(),
        clear: clearTranscript,
        reset: resetConsole,
        insert: insertSnippet,
      }),
      [clearTranscript, insertSnippet, resetConsole],
    );

    return (
      <>
        {/* The terminal's own card is the surface here: no box is wrapped around
            it, so nothing between it and the pane can hold its height back. */}
        <VueTerminal
          key={paneId}
          ref={terminalRef}
          name={`console-${paneId}`}
          context={prompt}
          contextSuffix={suffix}
          getInitLog={getInitLog}
          exec={exec}
          search={search}
          select={select}
          format={commandHtml}
          tipDetail={tipDetail}
          copyLabel={t('console.copyLine')}
          favoriteLabel={t('console.favoriteLine')}
          onFavorite={favoriteContent}
          levelLabels={{ error: t('console.levelError'), warning: t('console.levelWarning') }}
        />
        <ResetCommandDialog
          open={resetOpen}
          name={profile.name}
          database={dbLabel(profile, seedDb)}
          onCancel={cancelReset}
          onConfirm={() => void confirmReset()}
        />
      </>
    );
  },
);
