import { ColorPicker, ConfigProvider, Dropdown, Segmented } from 'antd';
import {
  Bookmark,
  BookOpen,
  Braces,
  Columns2,
  EllipsisVertical,
  Eye,
  EyeOff,
  ImageOff,
  ImagePlus,
  Moon,
  Palette as PaletteIcon,
  Plus,
  RotateCcw,
  Rows2,
  Settings,
  Sun,
  TerminalSquare,
  Trash2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { isBackgroundImage, prepareBackgroundImage } from '../lib/backgroundImage';
import { defaultDb } from '../lib/cluster';
import {
  adoptLayout,
  setSplitRatio as withRatio,
  splitBounds,
  SPLITTER_SIZE,
  tileLayout,
  type ConsoleBox,
  type ConsoleDivider,
  type ConsoleLayout,
  type SplitDirection,
} from '../lib/consoleLayout';
import { dbLabel } from '../lib/keyspace';
import type { ConnectionProfile } from '../lib/types';
import { defaultPanes, useConsoleStore } from '../store/console';
import { useToastStore } from '../store/toast';
import { useUiStore } from '../store/ui';
import { useViewRefresh } from '../store/workspace';
import { antdThemeConfig, consoleTerminalConfig } from '../theme/antd';
import { CommandReference } from './CommandReference';
import { ConsoleBatchDialog, type ConsoleBatchAction } from './ConsoleBatchDialog';
import { ConsolePane, type ConsolePaneHandle } from './ConsolePane';
import { FavoritePanel } from './FavoritePanel';
import { SnippetLibrary } from './SnippetLibrary';
import { IconButton, Switch } from './ui';

interface ConsolePanelProps {
  profile: ConnectionProfile;
  /** Whether the console is the page in front, rather than hidden behind another. */
  onFront: boolean;
}

/// localStorage key remembering whether the console's autocomplete is on.
const COMPLETION_KEY = 'rediscat.console.completion';

/// localStorage key remembering which display mode the console was left in.
const THEME_KEY = 'rediscat.console.theme';

/// localStorage key remembering whether the console shows one terminal at a
/// time or all of them side by side.
const VIEW_KEY = 'rediscat.console.view';

/// localStorage key for the optional terminal background override. A missing
/// value means "follow the console mode" rather than a particular colour.
const BACKGROUND_KEY = 'rediscat.console.background';
/** The console's optional backdrop, stored as a compressed data URL. */
const BACKGROUND_IMAGE_KEY = 'rediscat.console.backgroundImage';
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/// `default` follows the app's own palette; `terminal` is the classic black
/// background with white type, for people who read a shell all day.
export type ConsoleTheme = 'default' | 'terminal';

/// One terminal at a time, or all of them sharing the width: the same list
/// either way, and the terminals keep their transcripts whichever is drawn.
export type ConsoleView = 'single' | 'split';

/// The menu entries that reach every terminal, and the gesture each asks for.
const BATCH: Record<string, ConsoleBatchAction> = {
  'clear-all': 'clear',
  'reset-all': 'reset',
  'close-all': 'close',
};

/** Where a terminal is drawn, in shares of the console with its gutters cut out. */
function paneStyle(box: ConsoleBox): CSSProperties {
  return {
    left: `calc(${box.x * 100}% + ${box.left}px)`,
    top: `calc(${box.y * 100}% + ${box.top}px)`,
    width: `calc(${box.w * 100}% - ${box.left + box.right}px)`,
    height: `calc(${box.h * 100}% - ${box.top + box.bottom}px)`,
  };
}

/** The line of a branch, standing on the boundary its share names. */
function dividerStyle(line: ConsoleDivider): CSSProperties {
  const { room } = line;
  if (line.direction === 'row') {
    return {
      left: `calc(${line.x * 100}% - ${SPLITTER_SIZE / 2}px)`,
      top: `calc(${room.y * 100}% + ${room.top}px)`,
      width: `${SPLITTER_SIZE}px`,
      height: `calc(${room.h * 100}% - ${room.top + room.bottom}px)`,
    };
  }
  return {
    left: `calc(${room.x * 100}% + ${room.left}px)`,
    top: `calc(${line.y * 100}% - ${SPLITTER_SIZE / 2}px)`,
    width: `calc(${room.w * 100}% - ${room.left + room.right}px)`,
    height: `${SPLITTER_SIZE}px`,
  };
}

/**
 * The console runs on vue-web-terminal, which owns the transcript, the prompt
 * and the command history from here on. This panel keeps what is Redis-shaped:
 * which connection and database each terminal writes to, what a reply means,
 * the confirmation a destructive command needs, and the key names a prompt can
 * complete.
 *
 * A connection's console can hold several terminals, the way one editor holds
 * several shells: each has its own transcript, prompt and database, and all of
 * them share the connection. The list beside them names each one, marks the one
 * holding the caret, closes the ones no longer wanted, and switches between
 * showing one at a time and showing them side by side.
 */
export function ConsolePanel({ profile, onFront }: ConsolePanelProps) {
  const { t } = useTranslation();
  const storedPanes = useConsoleStore((state) => state.panesByConn[profile.id]);
  const storedActive = useConsoleStore((state) => state.activeByConn[profile.id]);
  const storedLayout = useConsoleStore((state) => state.layoutByConn[profile.id]);
  const newPane = useConsoleStore((state) => state.newPane);
  const closePane = useConsoleStore((state) => state.closePane);
  const closeAllPanes = useConsoleStore((state) => state.closeAllPanes);
  const setActivePane = useConsoleStore((state) => state.setActivePane);
  const moveSplit = useConsoleStore((state) => state.setSplitRatio);

  // A connection the store has not heard of yet still shows the console it
  // always had: the first terminal is the connection's own, and it is recorded
  // only once something is typed into it or another one is added beside it.
  const panes = useMemo(() => storedPanes ?? defaultPanes(profile.id), [storedPanes, profile.id]);
  const activeId =
    storedActive && panes.some((pane) => pane.id === storedActive)
      ? storedActive
      : panes[0].id;

  // The database every terminal is opened on, and the one a reset goes back to.
  const seedDb = defaultDb(profile.mode, profile.db);

  const paneRefs = useRef<Record<string, ConsolePaneHandle | null>>({});
  const panesRef = useRef<HTMLDivElement>(null);
  // Read by the callbacks below rather than captured, so they stay stable and
  // an effect can ask for the caret without being re-run by every switch.
  const activeRef = useRef(activeId);
  activeRef.current = activeId;
  const focusActive = useCallback(() => {
    paneRefs.current[activeRef.current]?.focus();
  }, []);
  // A switch that should end with the caret in the terminal — picking one from
  // the list, adding one, closing one — rather than a click on the transcript.
  const wantFocus = useRef(false);

  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [favoriteOpen, setFavoriteOpen] = useState(false);
  // Held here rather than by antd because the snippet library is opened from
  // inside the panel: pressing that row has to put the panel away as well, or
  // the pointer, still over the gear, would call it straight back.
  const [settingsOpen, setSettingsOpen] = useState(false);
  // DIY holds the two surface tastes — a colour and a picture — behind one mark.
  const [diyOpen, setDiyOpen] = useState(false);
  // The gesture that reaches every terminal, while its window is open.
  const [batch, setBatch] = useState<ConsoleBatchAction | null>(null);
  // The terminals the page is not showing: settled away rather than closed, so
  // their sessions, transcripts and databases wait exactly where they were.
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  // The terminal whose corner menu is open. Held here rather than by antd so
  // the corner keeps its marks out for as long as the menu it opened is up.
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // The terminals the row draws. Hiding one takes it out of the row without
  // closing it; the list keeps its row, and the eye there calls it back.
  const visible = useMemo(
    () => panes.filter((pane) => !hidden.has(pane.id)),
    [panes, hidden],
  );
  // Hiding is only offered while more than one terminal is on the page: the
  // last one visible cannot be settled away, since a console showing none has
  // nowhere to write, so the corner menu does not name the gesture at all.
  const canHide = visible.length > 1;
  // How the page divides its room: the terminals the layout holds and the
  // branches between them. A console the store has no layout for still draws
  // every terminal, dealt out in rows, so nothing is ever left off the page.
  const layout = useMemo(
    () => adoptLayout(storedLayout, panes.map((pane) => pane.id)),
    [storedLayout, panes],
  );
  // Bumped when every terminal is closed at once, so each pane is built again
  // from an empty transcript instead of going on showing the lines it drew.
  const [generation, setGeneration] = useState(0);
  // The `help` catalog, once a line or the header button has asked for it. It
  // outlives the line that opened it, and toggles from that same button. One
  // window serves every terminal on the page, since it describes the server
  // rather than the terminal that asked.
  const [referenceOpen, setReferenceOpen] = useState(false);
  // Autocomplete is opt-in. A fresh console never pops the list, so a string
  // typed by hand + Enter always runs the command instead of silently accepting
  // the first suggestion. The header toggle flips it on when wanted.
  const [completionEnabled, setCompletionEnabled] = useState(() => {
    try {
      return localStorage.getItem(COMPLETION_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [theme, setTheme] = useState<ConsoleTheme>(() => {
    try {
      return localStorage.getItem(THEME_KEY) === 'terminal' ? 'terminal' : 'default';
    } catch {
      return 'default';
    }
  });
  const [background, setBackground] = useState<string | null>(() => {
    try {
      const saved = localStorage.getItem(BACKGROUND_KEY);
      return saved && HEX_COLOR.test(saved) ? saved.toUpperCase() : null;
    } catch {
      return null;
    }
  });
  const [backgroundImage, setBackgroundImage] = useState<string | null>(() => {
    try {
      const saved = localStorage.getItem(BACKGROUND_IMAGE_KEY);
      return isBackgroundImage(saved) ? saved : null;
    } catch {
      return null;
    }
  });
  const backgroundInput = useRef<HTMLInputElement>(null);
  const pushToast = useToastStore((state) => state.push);
  // One terminal at a time to begin with: the list is how another is called in,
  // and a terminal out of sight keeps its transcript and the line under its
  // caret, so switching back finds it exactly as it was left.
  const [view, setView] = useState<ConsoleView>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'split' ? 'split' : 'single';
    } catch {
      return 'single';
    }
  });
  const split = view === 'split';
  // Whether a terminal is on the page: the split view draws every terminal the
  // eye has not settled away, the single view only the one in front.
  const shownOf = useCallback(
    (id: string) => (split ? !hidden.has(id) : id === activeId),
    [split, hidden, activeId],
  );
  // Where each terminal sits, read off the layout rather than measured: the
  // page can divide itself without a render per resize, and a terminal the
  // reader has settled away hands its room to the side beside it.
  const tiling = useMemo(() => tileLayout(layout, shownOf), [layout, shownOf]);

  const appTheme = useUiStore((state) => state.theme);
  // The app's own config, kept here as well as in the provider above: the one
  // popup that floats over the shell rather than inside it — the gear's panel —
  // is filled from the app's tokens, so its controls have to be read from them.
  const antdTheme = useMemo(() => antdThemeConfig(appTheme), [appTheme]);
  // A terminal is dark whatever the app is dressed in, and its antd controls
  // need telling so; the default mode asks back the very config the app's own
  // provider already gave. It has to be a config rather than `undefined`:
  // `ConfigProvider` wraps its children in the token provider only when the
  // `theme` prop is set, so toggling between the two changes the element it
  // returns, and React discards the pane and builds a new one — taking the
  // terminals, and the transcripts they had grown, with it.
  const paneTheme = useMemo(
    () => (theme === 'terminal' ? consoleTerminalConfig() : antdTheme),
    [theme, antdTheme],
  );

  // Remember the autocomplete choice across sessions and connections.
  useEffect(() => {
    try {
      localStorage.setItem(COMPLETION_KEY, completionEnabled ? '1' : '0');
    } catch {
      // Storage can be unavailable in locked-down webviews.
    }
  }, [completionEnabled]);

  // The display mode is a taste, not a per-connection setting, so one key
  // remembers it for every console in the app.
  useEffect(() => {
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Storage can be unavailable in locked-down webviews.
    }
  }, [theme]);

  // How many terminals are on screen at once is read the same way: a taste,
  // remembered for every console rather than for this connection.
  useEffect(() => {
    try {
      localStorage.setItem(VIEW_KEY, view);
    } catch {
      // Storage can be unavailable in locked-down webviews.
    }
  }, [view]);

  // A chosen colour follows the console across sessions until it is cleared.
  useEffect(() => {
    try {
      if (background) {
        localStorage.setItem(BACKGROUND_KEY, background);
      } else {
        localStorage.removeItem(BACKGROUND_KEY);
      }
    } catch {
      // Storage can be unavailable in locked-down webviews.
    }
  }, [background]);

  // The backdrop is a taste too, remembered across connections and sessions.
  useEffect(() => {
    try {
      if (backgroundImage) {
        localStorage.setItem(BACKGROUND_IMAGE_KEY, backgroundImage);
      } else {
        localStorage.removeItem(BACKGROUND_IMAGE_KEY);
      }
    } catch {
      // Storage can be unavailable or full; the picture still works this session.
    }
  }, [backgroundImage]);

  async function chooseBackgroundImage(event: ReactChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) {
      return;
    }
    try {
      const image = await prepareBackgroundImage(file);
      setBackgroundImage(image);
      setBackground(null);
      pushToast('success', t('console.backgroundImageAdded'));
    } catch {
      pushToast('error', t('console.backgroundImageInvalid'));
    }
  }

  // Coming in front of the user is a request to be typing. The caret is given
  // up while the page sits hidden behind another tab or sub-page, and the
  // display mode takes it with the click that flips it, so both ask for it
  // back: a console one can read but not write is only half a console.
  useEffect(() => {
    if (onFront) {
      focusActive();
    }
  }, [focusActive, onFront, theme, view]);

  // A terminal that was just picked, added or closed is the one the reader is
  // looking at, so it takes the caret — after the commit that put it on the
  // page, since a new pane has no caret to move until then.
  useEffect(() => {
    if (wantFocus.current) {
      wantFocus.current = false;
      focusActive();
    }
  }, [activeId, focusActive]);

  // The console is a live transcript with nothing to re-fetch, so the active
  // sub-tab's ↻ simply returns focus to the prompt (skip the mount render).
  const refreshNonce = useViewRefresh(profile.id, 'console');
  const skipFirstRefresh = useRef(true);
  useEffect(() => {
    if (skipFirstRefresh.current) {
      skipFirstRefresh.current = false;
      return;
    }
    focusActive();
  }, [focusActive, refreshNonce]);

  /** Bring a terminal to the front, and give it the caret. */
  function choosePane(id: string) {
    // Pressing a row means reading that terminal, so one that was hidden comes
    // back to the row first.
    if (hidden.has(id)) {
      setHidden((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
    if (id === activeId) {
      // Already the one in front: the press only asks to be typing in it.
      focusActive();
      return;
    }
    wantFocus.current = true;
    setActivePane(profile.id, id);
  }

  /**
   * Split a terminal in two, the new one taking the far half and the caret.
   * A terminal added out of sight is no terminal added, so the page shows the
   * row afterwards — the gesture is the one an editor offers on a pane.
   */
  function addBeside(id: string, direction: SplitDirection) {
    // Asked for before the store answers, so the caret request is already in
    // place when the new terminal's commit runs its effects. A console takes as
    // many terminals as the reader adds, so this always answers.
    wantFocus.current = true;
    // A menu left open over the corner it came from would hang over the new
    // division rather than the terminal it was asked of.
    setMenuFor(null);
    newPane(profile.id, { paneId: id, direction });
    if (!split) {
      setView('split');
    }
  }

  /** The header's plus splits the terminal in front, to its right. */
  function addPane() {
    addBeside(activeId, 'row');
  }

  /**
   * Close one terminal from the list. Closing another one than the terminal in
   * front leaves the caret where it is; closing that one hands it to a
   * neighbour. The last terminal stays: a console with no terminal has nowhere
   * to write.
   */
  function removePane(id: string) {
    if (panes.length < 2) {
      return;
    }
    setMenuFor(null);
    if (id === activeId) {
      wantFocus.current = true;
    }
    closePane(profile.id, id);
    // A hidden terminal that is closed leaves nothing behind to remember.
    setHidden((prev) => {
      if (!prev.has(id)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }

  /**
   * Hide a terminal from the page, or call it back. Nothing is dropped along the
   * way: the pane leaves the row, and everything it holds — session, transcript,
   * database, the line under its caret — waits until the eye brings it back. The
   * last terminal on the page stays there, since a console showing none has
   * nowhere to write.
   */
  function togglePaneHidden(id: string) {
    if (!hidden.has(id) && id === activeId) {
      const next = panes.find((pane) => pane.id !== id && !hidden.has(pane.id));
      if (!next) {
        return;
      }
      wantFocus.current = true;
      setActivePane(profile.id, next.id);
    }
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function toggleCompletion(next: boolean) {
    setCompletionEnabled(next);
  }

  /**
   * Close every terminal and open the first one again: a console that has run
   * away — a flood of output, a session moved through a dozen databases —
   * starts over from one terminal, at the database the profile opens on, with
   * nothing in the transcript behind it. The panes are rebuilt rather than
   * emptied, because a terminal already on the page would otherwise keep the
   * lines it had drawn.
   */
  function closeAll() {
    // Asked for before the store answers, so the caret request is in place when
    // the rebuilt terminal's commit runs its effects.
    wantFocus.current = true;
    closeAllPanes(profile.id);
    setGeneration((count) => count + 1);
    // Every terminal is new again, so none of them stays hidden, and the menu
    // that was open went with the terminal it belonged to.
    setHidden(new Set());
    setMenuFor(null);
  }

  /**
   * The menu in a terminal's corner: the gestures the header offers that do not
   * divide the terminal or take it away — settling it out of sight, emptying
   * it, and putting it back on the database its profile opens on. Closing sits
   * beside the menu rather than inside it, since it is the one press nobody
   * should have to open a menu for.
   */
  function runPaneAction(id: string, key: string) {
    setMenuFor(null);
    if (key === 'hide') {
      togglePaneHidden(id);
      return;
    }
    if (key === 'clear') {
      paneRefs.current[id]?.clear();
    } else {
      paneRefs.current[id]?.reset();
    }
  }

  /**
   * The same gesture on every terminal at once: empty every transcript, put
   * every terminal back on the database its profile opens on, or close them all
   * and start again from one. The window has already asked.
   */
  function runBatch(action: ConsoleBatchAction) {
    setBatch(null);
    if (action === 'close') {
      closeAll();
      return;
    }
    for (const pane of panes) {
      const handle = paneRefs.current[pane.id];
      if (action === 'clear') {
        handle?.clear();
      } else {
        handle?.reset();
      }
    }
    // Each terminal took the caret in turn; the one in front keeps it.
    focusActive();
  }

  /** Close the catalog and give the prompt back the caret the window took. */
  const closeReference = useCallback(() => {
    setReferenceOpen(false);
    focusActive();
  }, [focusActive]);

  /** Append a saved snippet to the line of the terminal in front. */
  function insertSnippet(body: string) {
    paneRefs.current[activeId]?.insert(body);
    setSnippetsOpen(false);
  }

  /** Put a pinned command on the active terminal's line for review or re-run. */
  function insertFavorite(command: string) {
    paneRefs.current[activeId]?.insert(command);
    setFavoriteOpen(false);
  }

  /**
   * Empty the transcript of the terminal in front, leaving it standing where
   * it is: same database, same line under the caret. The press that opened the
   * menu left the caret in that button, and the terminal only lights its cursor
   * while the line has the focus — emptying the transcript is not a reason to
   * stop being able to type.
   */
  function clearTranscript() {
    paneRefs.current[activeId]?.clear();
  }

  /**
   * Empty it and undo what the session moved: the database pointer goes back to
   * the one the profile opens on, and a half-typed line — with the confirmation
   * it may have been waiting for — goes with it.
   */
  function resetConsole() {
    paneRefs.current[activeId]?.reset();
  }

  /**
   * Drag the line between the two sides of a branch. The line divides its own
   * branch whatever the sides hold — a nested branch moves inside the room its
   * side was given — and both sides keep a floor measured on that branch, so no
   * terminal can be dragged into the edge and left there as a hairline. The
   * shares are written straight to the page, since a split follows the pointer
   * at frame rate, and handed to the store once the drag ends.
   */
  function startSplit(event: ReactPointerEvent<HTMLDivElement>, line: ConsoleDivider) {
    const container = panesRef.current;
    if (!container) {
      return;
    }
    const row = line.direction === 'row';
    const box = container.getBoundingClientRect();
    // The gutter is not room either side can take, so the line is measured
    // against what is left of its own branch once the gutter is set aside.
    const room = (row ? box.width * line.room.w : box.height * line.room.h) - SPLITTER_SIZE;
    // A branch with no room between its sides has nothing to divide.
    if (room < 2) {
      return;
    }
    event.preventDefault();
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    const start = row ? event.clientX : event.clientY;
    const { least, most } = splitBounds(room);
    // The page as it stands, so one pass of the pointer moves every box the
    // branch carries rather than only the two it was measured between.
    const panesOnPage = new Map<string, HTMLElement>();
    for (const element of container.querySelectorAll<HTMLElement>('[data-pane]')) {
      panesOnPage.set(element.dataset.pane ?? '', element);
    }
    const lines = new Map<string, HTMLElement>();
    for (const element of container.querySelectorAll<HTMLElement>('[data-branch]')) {
      lines.set(element.dataset.branch ?? '', element);
    }
    const draw = (next: ConsoleLayout) => {
      const tiled = tileLayout(next, shownOf);
      for (const [id, at] of Object.entries(tiled.panes)) {
        const element = panesOnPage.get(id);
        if (element) {
          Object.assign(element.style, paneStyle(at));
        }
      }
      for (const item of tiled.dividers) {
        const element = lines.get(item.id);
        if (element) {
          Object.assign(element.style, dividerStyle(item));
        }
      }
    };
    let ratio = line.ratio;
    // Whether this drag has already been written back.
    let settled = false;
    const move = (pointer: PointerEvent) => {
      const delta = ((row ? pointer.clientX : pointer.clientY) - start) / room;
      ratio = Math.min(most, Math.max(least, line.ratio + delta));
      draw(withRatio(layout, line.id, ratio));
    };
    const finish = () => {
      // The capture can be lost as well as released, so the end of the drag may
      // arrive twice; the line is written back once.
      if (settled) {
        return;
      }
      settled = true;
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', finish);
      handle.removeEventListener('pointercancel', finish);
      handle.removeEventListener('lostpointercapture', finish);
      // The branch keeps the line where the drag left it; the render that
      // follows writes the same share, so the gesture pins nothing.
      moveSplit(profile.id, line.id, ratio);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('pointercancel', finish);
    // A capture the line loses without a release — the handle taken out of the
    // page under the pointer — still has to end the drag.
    handle.addEventListener('lostpointercapture', finish);
  }

  const panel = (
    <section
      className={`console${theme === 'terminal' ? ' console--terminal' : ''}${backgroundImage ? ' console--with-bg-image' : ''}`}
      aria-label={t('console.title')}
      style={
        {
          ...(background ? { '--input-bg': background } : {}),
          ...(backgroundImage ? { '--console-bg-image': `url("${backgroundImage}")` } : {}),
        } as CSSProperties
      }
    >
      <input
        ref={backgroundInput}
        type="file"
        accept="image/*"
        className="sr-only"
        aria-label={t('console.uploadBackground')}
        onChange={(event) => void chooseBackgroundImage(event)}
      />
      <header className="console__head">
        <TerminalSquare size={15} aria-hidden="true" />
        <div className="console__ident">
          <h1 className="console__title">{t('console.title')}</h1>
          {/* Cut to whatever the toolbar leaves over, with the full name handed
              to the tooltip layer so the reader can still read it. */}
          <span className="console__target mono" data-tooltip-when-clipped="">
            {profile.name}
          </span>
        </div>
        {/* Four marks, in this order: a terminal, the console's own actions,
            the command catalog, and the console's settings. The tastes that
            used to sit here — the surface, the completion list, the snippet
            library — are one hover away behind the gear. */}
        <div className="console__tools">
          <IconButton label={t('console.newTerminal')} onClick={addPane}>
            <Plus size={13} />
          </IconButton>
          <Dropdown
            trigger={['hover']}
            placement="bottomRight"
            menu={{
              items: [
                { key: 'clear', icon: <Trash2 size={13} />, label: t('console.clearConsole') },
                { key: 'reset', icon: <RotateCcw size={13} />, label: t('console.resetConsole') },
                {
                  key: 'close',
                  icon: <X size={13} />,
                  label: t('console.closeCurrentTerminal'),
                  // The last terminal stays: a console with none has nowhere
                  // to write.
                  disabled: panes.length < 2,
                },
                { type: 'divider' },
                {
                  key: 'clear-all',
                  icon: <Trash2 size={13} />,
                  label: t('console.clearAllTerminals'),
                },
                {
                  key: 'reset-all',
                  icon: <RotateCcw size={13} />,
                  label: t('console.resetAllTerminals'),
                },
                {
                  key: 'close-all',
                  icon: <X size={13} />,
                  label: t('console.closeAllTerminals'),
                },
              ],
              onClick: ({ key }) => {
                if (key === 'clear') {
                  clearTranscript();
                } else if (key === 'reset') {
                  resetConsole();
                } else if (key === 'close') {
                  removePane(activeId);
                } else {
                  // The three that reach every terminal ask before they run.
                  setBatch(BATCH[key]);
                }
              },
            }}
          >
            {/* The trigger is a span so antd can put its ref on a host element;
                the button inside keeps the look and the keyboard focus. */}
            <span className="console__anchor">
              <IconButton label={t('console.clear')}>
                <Trash2 size={13} />
              </IconButton>
            </span>
          </Dropdown>
          <IconButton
            label={t('console.reference.title')}
            aria-pressed={referenceOpen}
            onClick={() => setReferenceOpen((open) => !open)}
          >
            <BookOpen size={13} />
          </IconButton>
          <IconButton
            label={t('console.favoriteTitle')}
            aria-pressed={favoriteOpen}
            onClick={() => setFavoriteOpen((open) => !open)}
          >
            <Bookmark size={13} />
          </IconButton>
          <Dropdown
            open={diyOpen}
            onOpenChange={setDiyOpen}
            trigger={['click']}
            placement="bottomRight"
            popupRender={() => (
              <ConfigProvider theme={antdTheme}>
                <div className="console__diy">
                  <div className="console__diy-title">
                    <PaletteIcon size={14} aria-hidden="true" />
                    {t('console.diy')}
                  </div>
                  <div className="console__diy-row">
                    <span className="console__diy-label">{t('console.background')}</span>
                    <div className="console__diy-controls">
                      <ColorPicker
                        value={background ?? undefined}
                        allowClear={background !== null}
                        onChangeComplete={(color) => {
                          const next = color.toHexString().toUpperCase();
                          setBackground(HEX_COLOR.test(next) ? next : null);
                          setBackgroundImage(null);
                        }}
                        onClear={() => setBackground(null)}
                      >
                        <button type="button" className="console__diy-button">
                          <span
                            className="console__diy-swatch"
                            style={{ background: background ?? 'var(--input-bg)' }}
                          />
                          {background ?? t('console.backgroundFollow')}
                        </button>
                      </ColorPicker>
                    </div>
                  </div>
                  <div className="console__diy-row">
                    <span className="console__diy-label">{t('console.backgroundImage')}</span>
                    <div className="console__diy-controls">
                      <button
                        type="button"
                        className="console__diy-button"
                        onClick={() => backgroundInput.current?.click()}
                      >
                        <ImagePlus size={13} aria-hidden="true" />
                        {t('console.uploadBackground')}
                      </button>
                      {backgroundImage ? (
                        <button
                          type="button"
                          className="console__diy-button"
                          onClick={() => {
                            setBackgroundImage(null);
                            pushToast('success', t('console.backgroundImageCleared'));
                          }}
                        >
                          <ImageOff size={13} aria-hidden="true" />
                          {t('console.clearBackground')}
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              </ConfigProvider>
            )}
          >
            <span className="console__anchor">
              <IconButton
                label={t('console.diy')}
                aria-pressed={background !== null || backgroundImage !== null}
              >
                <PaletteIcon size={13} />
              </IconButton>
            </span>
          </Dropdown>
          <Dropdown
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            trigger={['hover']}
            placement="bottomRight"
            popupRender={() => (
              /* The gear's panel is a popup, and popups here are filled from the
                 app's own tokens rather than the shell's: a white panel holding
                 a switch and a dial has to read its controls from the same
                 theme, or the shell's dark ramp would paint them for a black
                 background they never sit on. */
              <ConfigProvider theme={antdTheme}>
                <div className="console__settings">
                  <div className="console__settings-row">
                    <span className="console__settings-label">{t('console.mode')}</span>
                    <Segmented<ConsoleTheme>
                      className="console__modes"
                      size="small"
                      value={theme}
                      onChange={setTheme}
                      options={[
                        {
                          value: 'default',
                          label: (
                            <span data-tooltip={t('console.modeDefault')}>
                              <Sun size={13} aria-hidden="true" />
                              <span className="sr-only">{t('console.modeDefault')}</span>
                            </span>
                          ),
                        },
                        {
                          value: 'terminal',
                          label: (
                            <span data-tooltip={t('console.modeTerminal')}>
                              <Moon size={13} aria-hidden="true" />
                              <span className="sr-only">{t('console.modeTerminal')}</span>
                            </span>
                          ),
                        },
                      ]}
                    />
                  </div>
                  <label className="console__settings-row">
                    <span className="console__settings-label">{t('console.autocomplete')}</span>
                    <Switch
                      checked={completionEnabled}
                      onChange={toggleCompletion}
                      label={t('console.autocomplete')}
                    />
                  </label>
                  <button
                    type="button"
                    className="console__settings-action"
                    onClick={() => {
                      setSnippetsOpen(true);
                      setSettingsOpen(false);
                    }}
                  >
                    {/* The braces close the row rather than open it: the label
                        starts where the two above start, and the mark sits on
                        the edge the switch and the theme control share. */}
                    {t('console.snippets')}
                    <Braces size={13} aria-hidden="true" />
                  </button>
                </div>
              </ConfigProvider>
            )}
          >
            <span className="console__anchor">
              <IconButton label={t('console.settings')}>
                <Settings size={13} />
              </IconButton>
            </span>
          </Dropdown>
        </div>
      </header>

      {/* The terminals, one at a time or side by side, with the list that names
          them beside it once there is more than one: the way an editor keeps its
          shells. Every terminal stays mounted, so a half-typed line waits where
          it was left — the ones out of sight included. */}
      <div className="console__body">
        <div className="console__main">
          {/* The terminals are laid out by the console's tree: a row, a column,
              or branches of both, each dividing the room its own side holds.
              They stay children of this box in the order the list names them,
              never nested inside the branches, so switching a division on or
              off only moves a terminal — it never builds a new one, and the
              line under its caret waits where it was left. The single view
              draws only the one in front the same way. */}
          <div ref={panesRef} className="console__panes" data-many={split && visible.length > 1}>
            {panes.map((pane) => {
              const at = tiling.panes[pane.id];
              return (
                <div
                  className="console__pane"
                  key={`${pane.id}:${generation}`}
                  data-pane={pane.id}
                  data-active={pane.id === activeId}
                  data-shown={Boolean(at)}
                  style={at ? paneStyle(at) : undefined}
                  onPointerDownCapture={() => {
                    if (pane.id !== activeId) {
                      setActivePane(profile.id, pane.id);
                    }
                  }}
                >
                  <ConsolePane
                    ref={(handle) => {
                      paneRefs.current[pane.id] = handle;
                    }}
                    profile={profile}
                    paneId={pane.id}
                    completion={completionEnabled}
                    inFront={onFront && pane.id === activeId}
                    onHelp={() => setReferenceOpen(true)}
                  />
                  {/* The marks a terminal carries in its corner, out only while
                      the pointer is on it: the two ways to divide it, closing
                      it, and the menu that settles, empties or resets it. A
                      row of terminals reads as terminals, not as toolbars. */}
                  <div className="console__pane-tools" data-menu={menuFor === pane.id}>
                    <button
                      type="button"
                      className="console__pane-tool"
                      aria-label={t('console.splitRight')}
                      data-tooltip={t('console.splitRight')}
                      onClick={() => addBeside(pane.id, 'row')}
                    >
                      <Columns2 size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="console__pane-tool"
                      aria-label={t('console.splitDown')}
                      data-tooltip={t('console.splitDown')}
                      onClick={() => addBeside(pane.id, 'column')}
                    >
                      <Rows2 size={12} aria-hidden="true" />
                    </button>
                    {/* Closing takes the terminal away rather than dividing it,
                        so it stands at the end of the three marks and answers
                        the press at once — no menu in between. The last
                        terminal has no closing to offer, so the mark is not
                        drawn at all. */}
                    {panes.length > 1 ? (
                      <button
                        type="button"
                        className="console__pane-tool console__pane-tool--close"
                        aria-label={t('console.closeTerminal')}
                        data-tooltip={t('console.closeTerminal')}
                        onClick={() => removePane(pane.id)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    ) : null}
                    <Dropdown
                      trigger={['click']}
                      placement="bottomRight"
                      open={menuFor === pane.id}
                      onOpenChange={(open) => setMenuFor(open ? pane.id : null)}
                      menu={{
                        items: [
                          {
                            key: 'clear',
                            icon: <Trash2 size={13} />,
                            label: t('console.clear'),
                          },
                          {
                            key: 'reset',
                            icon: <RotateCcw size={13} />,
                            label: t('console.reset'),
                          },
                          ...(canHide
                            ? ([
                                { type: 'divider' as const },
                                {
                                  key: 'hide',
                                  icon: <EyeOff size={13} />,
                                  label: t('console.hide'),
                                },
                              ] as const)
                            : []),
                        ],
                        onClick: ({ key }) => runPaneAction(pane.id, key),
                      }}
                    >
                      {/* A span keeps antd's ref on a host element, as in the
                          header; the button inside keeps the look and the
                          keyboard focus. */}
                      <span className="console__anchor">
                        <button
                          type="button"
                          className="console__pane-tool"
                          aria-label={t('console.paneActions')}
                          data-tooltip={t('console.paneActions')}
                        >
                          <EllipsisVertical size={12} aria-hidden="true" />
                        </button>
                      </span>
                    </Dropdown>
                  </div>
                </div>
              );
            })}
            {/* The lines between branches, each standing on the boundary its
                share names and carrying only its own branch. */}
            {tiling.dividers.map((line) => (
              <div
                className="console__splitter"
                key={line.id}
                role="separator"
                aria-orientation={line.direction === 'row' ? 'vertical' : 'horizontal'}
                data-branch={line.id}
                data-direction={line.direction}
                style={dividerStyle(line)}
                onPointerDown={(event) => startSplit(event, line)}
              />
            ))}
          </div>

          {/* The read-only note sits under the terminals rather than under the
              whole panel, so the list beside them runs the full height. */}
          {profile.readOnly ? (
            <p className="console__readonly">{t('console.readOnly')}</p>
          ) : null}
        </div>

        {favoriteOpen ? (
          <ConfigProvider theme={antdTheme}>
            <FavoritePanel
              connectionId={profile.id}
              onClose={() => setFavoriteOpen(false)}
              onInsert={insertFavorite}
            />
          </ConfigProvider>
        ) : null}

        {/* One terminal needs no list — it is the console. The list arrives with
            the second one, and every row in it can close that terminal. */}
        {panes.length > 1 ? (
          <aside className="console__terminals" aria-label={t('console.terminals')}>
            <div className="console__terminals-head">
              <span className="console__terminals-title">{t('console.terminals')}</span>
              {/* One switch rather than two: pressed is the side-by-side view,
                  unpressed is the one terminal in front, and the list below
                  says which of them is being read. */}
              <IconButton
                label={t('console.viewSplit')}
                aria-pressed={split}
                onClick={() => setView(split ? 'single' : 'split')}
              >
                <Columns2 size={12} />
              </IconButton>
            </div>
            <div className="console__terminals-list">
              {panes.map((pane) => {
                const settled = hidden.has(pane.id);
                const eyeLabel = settled
                  ? t('console.showTerminal')
                  : t('console.hideTerminal');
                return (
                  <div
                    className="console__terminal"
                    data-active={pane.id === activeId}
                    data-hidden={settled}
                    key={pane.id}
                  >
                    <button
                      type="button"
                      className="console__terminal-pick"
                      aria-current={pane.id === activeId ? 'true' : undefined}
                      onClick={() => choosePane(pane.id)}
                    >
                      <TerminalSquare size={12} aria-hidden="true" />
                      <span className="console__terminal-name">
                        {t('console.terminalName', { n: pane.index })}
                      </span>
                    </button>
                    {/* The eye settles a terminal away without closing it: the
                        row stays, the mark says which way the terminal is, and
                        the last one on the page cannot be put away, since a
                        console showing none has nowhere to write. */}
                    <button
                      type="button"
                      className="console__terminal-eye"
                      aria-label={eyeLabel}
                      data-tooltip={eyeLabel}
                      disabled={!settled && visible.length < 2}
                      onClick={() => togglePaneHidden(pane.id)}
                    >
                      {settled ? (
                        <EyeOff size={12} aria-hidden="true" />
                      ) : (
                        <Eye size={12} aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      className="console__terminal-close"
                      aria-label={t('console.closeTerminal')}
                      data-tooltip={t('console.closeTerminal')}
                      onClick={() => removePane(pane.id)}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </aside>
        ) : null}
      </div>

      <ConsoleBatchDialog
        action={batch}
        terminals={panes.length}
        database={dbLabel(profile, seedDb)}
        onCancel={() => setBatch(null)}
        onConfirm={() => {
          if (batch) {
            runBatch(batch);
          }
        }}
      />
      {/* The library is a dialog over the app rather than a panel inside the
          shell, and its own body is filled from the app's tokens — so its
          fields are read from the app's theme as well. */}
      <ConfigProvider theme={antdTheme}>
        <SnippetLibrary
          open={snippetsOpen}
          onClose={() => setSnippetsOpen(false)}
          onInsert={insertSnippet}
        />
      </ConfigProvider>
      <CommandReference open={referenceOpen} onClose={closeReference} />
    </section>
  );

  // The reference sheet is drawn inside this section rather than a portal, so
  // it takes the shell's palette with everything under this provider; the two
  // dialogs that mount over the app name the app's theme for themselves.
  return <ConfigProvider theme={paneTheme}>{panel}</ConfigProvider>;
}
