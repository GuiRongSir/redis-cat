import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { App } from 'vue';
import type {
  FailedFunc,
  InputTipsSearchHandlerFunc,
  InputTipsSelectHandlerFunc,
  Message,
  MessageContentTable,
  SuccessFunc,
} from 'vue-web-terminal';

import { copyToClipboard, readClipboardText } from '../lib/clipboard';
import type { TerminalLevel, TranscriptMessage } from '../lib/terminal';

/**
 * The terminal colours its input with a badge rather than the app's own tokens,
 * so the copy affordance inside a reply is an inline glyph: this layer has no
 * React icon component to hand its Vue renderer.
 */
const COPY_ICON =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="8" width="14" height="14" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';

const FAVORITE_ICON =
  '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg>';

/** Escape the prompt exactly as the terminal does before it prefixes an echo. */
function terminalHtml(value: string): string {
  return String(value)
    .replace(/&(?!\w+;)/g, '&amp;')
    .replace(/ /g, '&nbsp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/\n/g, '<br>')
    .replace(/\t/g, '&nbsp;&nbsp;&nbsp;&nbsp;');
}

/** The four columns of a `help` table, in the order `lib/help` fills them. */
const TABLE_COLUMNS = ['command', 'usage', 'description', 'example'];

/**
 * The terminal whose line held the caret last, across every console and pane on
 * the page. A paste delivered while the focus sits on something that takes no
 * text belongs to that terminal: with one console it was the only candidate,
 * and with several side by side this is what tells them apart.
 */
let caretName: string | null = null;

/** The slice of the terminal's exposed instance this console drives. */
interface TerminalInstance {
  pushMessage: (message: Message | Message[]) => void;
  clearLog: (clearHistory?: boolean) => void;
  getCommand: () => string;
  setCommand: (command: string) => void;
  focus: (enforceFocus?: boolean | MouseEvent) => void;
  /** Puts the transcript box on its last line; `true` ignores the reader's position. */
  jumpToBottom?: (enforce?: boolean) => void;
}

export interface TerminalHandle {
  push: (message: Message | Message[]) => void;
  clear: () => void;
  getCommand: () => string;
  setCommand: (command: string) => void;
  focus: () => void;
}

/** The explanation beside a highlighted tip, when the terminal knows one. */
export interface TipDetail {
  name: string;
  /** Key rows get a wider list than command rows. */
  isKey?: boolean;
  description: string;
  usage: string;
  /** When set, a copy button beside the name copies this instead of the label. */
  copyValue?: string;
  copyLabel?: string;
}

interface VueTerminalProps {
  /** Registered name; the unit the terminal keeps its own command history in. */
  name: string;
  /** Prompt before the caret, without the suffix. */
  context: string;
  contextSuffix: string;
  /** The transcript to start from, read once when the terminal is created. */
  getInitLog: () => Message[];
  exec: (command: string, success: SuccessFunc, failed: FailedFunc) => void;
  search: InputTipsSearchHandlerFunc;
  select: InputTipsSelectHandlerFunc;
  /** Paints both the input line and the echo of a command. */
  format: (command: string) => string;
  /** Explanation for the highlighted tip, or null when it has none. */
  tipDetail?: (value: string) => TipDetail | null;
  copyLabel: string;
  /** Translated label for the "favourite this command" row action. */
  favoriteLabel: string;
  /** Called with the command that produced the reply row. */
  onFavorite: (command: string) => void;
  /**
   * Badge text per level, already translated. The terminal only knows the word
   * `error`; a console that speaks two languages has to supply the label.
   */
  levelLabels: Partial<Record<TerminalLevel, string>>;
}

/**
 * Hang the tip list from the prompt line rather than from the transcript it is
 * parked inside. The list is pinned to the viewport (see app.css), so nothing
 * here moves the line: it stays exactly where it is and the list goes below it
 * while there is room, above it once the line sits against the bottom edge.
 *
 * The terminal's own placement is not usable for this. It measures the list to
 * decide, and it runs after the scroll that the list's height has already
 * caused — which is the jump this replaces. `top: 0; left: 0` leaves the box at
 * the viewport origin, so the translate is written in viewport coordinates.
 */
function positionTips(host: HTMLElement) {
  const tips = host.querySelector<HTMLElement>('.t-cmd-tips');
  const cursor = host.querySelector<HTMLElement>('.t-cursor');
  const screen = host.querySelector<HTMLElement>('.t-window');
  if (!tips || !cursor || !screen) {
    return false;
  }
  const line = cursor.getBoundingClientRect();
  const box = screen.getBoundingClientRect();
  // Until the line has been given an offset it measures as an empty box at the
  // origin, and a list placed against that lands in the window's corner.
  if (line.width <= 0 && line.height <= 0) {
    return false;
  }
  const height = tips.offsetHeight;
  // The explanation hangs off the right of the list, so keep it in view when
  // there is only just room for the list itself.
  const detail = tips.querySelector<HTMLElement>('.tip-detail:not([hidden])');
  const width = tips.offsetWidth + (detail ? detail.offsetWidth + 8 : 0);
  const gap = 2;

  let top = line.bottom + gap;
  if (top + height > box.bottom && line.top - gap - height >= box.top) {
    top = line.top - gap - height;
  }
  let left = line.left;
  if (left + width > box.right) {
    left = Math.max(box.left, box.right - width);
  }
  // Written only when it differs: this attribute is watched (the plugin
  // rewrites the whole `style` string, which drops what was written here), and
  // writing the same value back would feed the watcher its own output.
  const next = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  if (tips.style.transform !== next) {
    tips.style.transform = next;
  }
  if (tips.style.visibility) {
    tips.style.visibility = '';
  }
  return true;
}

/**
 * The console's terminal, which is a Vue component mounted imperatively into a
 * React host. Two details keep the seam narrow:
 *
 * - The Vue tree is built once. Everything it calls back into reads through a
 *   ref, so a re-render of this component never means a rebuilt terminal — and
 *   the prompt is one of those refs: a `SELECT` moves the database under an
 *   open terminal, and rebuilding it to say so would take the caret, and the
 *   line being typed, with it.
 * - Vue and the terminal itself are imported on demand, so they only reach the
 *   window that opens a console.
 */
export const VueTerminal = forwardRef<TerminalHandle, VueTerminalProps>(
  function VueTerminal(props, ref) {
    const hostRef = useRef<HTMLDivElement>(null);
    const handleRef = useRef<TerminalHandle | null>(null);
    // A focus asked for before the terminal exists cannot be served yet: the Vue
    // tree arrives on a dynamic import, long after the host has run its own
    // effects. The request is held and applied as soon as there is a caret to
    // move, so the console one just opened is typing-ready rather than one click
    // short of it.
    const focusRequested = useRef(false);

    const latest = useRef(props);
    latest.current = props;

    // The prompt the Vue tree draws, made reactive at mount so writing to it
    // redraws the line in place. The plugin watches its `context` prop and
    // re-measures the prompt, which is what keeps the caret where it belongs.
    const promptRef = useRef<{ context: string; contextSuffix: string } | null>(null);

    useEffect(() => {
      const prompt = promptRef.current;
      if (!prompt) {
        return;
      }
      prompt.context = props.context;
      prompt.contextSuffix = props.contextSuffix;
    }, [props.context, props.contextSuffix]);

    useImperativeHandle(
      ref,
      () => ({
        push: (message) => handleRef.current?.push(message),
        clear: () => handleRef.current?.clear(),
        getCommand: () => handleRef.current?.getCommand() ?? '',
        setCommand: (command) => handleRef.current?.setCommand(command),
        focus: () => {
          if (handleRef.current) {
            handleRef.current.focus();
          } else {
            focusRequested.current = true;
          }
        },
      }),
      [],
    );

    // The transcript is read once, when the terminal is created: afterwards the
    // terminal is the transcript, and replaying again would duplicate it. It is
    // read then and not handed down, so a terminal rebuilt later starts from the
    // whole transcript rather than from a snapshot its host kept from before.
    const { name } = props;
    const getInitLogRef = useRef(props.getInitLog);
    getInitLogRef.current = props.getInitLog;

    useEffect(() => {
      const host = hostRef.current;
      if (!host) {
        return;
      }
      let cancelled = false;
      let app: App | null = null;
      let releaseInput: (() => void) | null = null;
      let bottomTimer = 0;

      void (async () => {
        const [vue, terminal] = await Promise.all([import('vue'), import('vue-web-terminal')]);
        // StrictMode runs this effect twice; the first run must not mount into
        // a host the cleanup has already handed back.
        if (cancelled) {
          return;
        }

        const instance = vue.ref<TerminalInstance | null>(null);

        // The terminal draws a live echo itself, before handing the command to
        // this host. Matching the HTML it built back to the typed command lets
        // that echo carry the same copy and bookmark actions as a reply.
        const echoCommands = new Map<string, string>();

        // Where the prompt lives for as long as this terminal does: one reactive
        // box the render below reads, so a database switch redraws the prompt
        // without a rebuild.
        const prompt = vue.reactive({
          context: latest.current.context,
          contextSuffix: latest.current.contextSuffix,
        });
        promptRef.current = prompt;

        /**
         * Keeping the view on the newest line.
         *
         * The plugin decides this with a single flag of its own, written by its
         * scroll listener: any scroll that leaves more than a screenful below
         * turns following off, and it is only ever turned back on by reaching
         * the bottom again. A reader who scrolls back through the transcript
         * therefore stops the follow for good — the next command appends below
         * the fold and the view stays where it was. This host keeps its own
         * copy of that state instead, one the command can ask back, and pins
         * the box itself so a reply that grows in several passes (a JSON
         * document renders its rows over more than one frame) is followed all
         * the way down rather than once at the moment it was pushed.
         */
        let follow = true;
        const screen = () => host.querySelector<HTMLElement>('.t-window');
        // A scroll written by this layer must not read back as the reader's own:
        // a reply that grows while it is being pinned leaves the box a little
        // short of the end it had just reached.
        let pinAt = 0;
        const pin = () => {
          const box = screen();
          if (!box || !follow) {
            return;
          }
          const end = box.scrollHeight - box.clientHeight;
          if (end - box.scrollTop > 1) {
            box.scrollTop = end;
            pinAt = performance.now();
          }
        };

        // A reply may scroll inside itself too — the JSON viewer is a box of its
        // own — and a wheel over it says nothing about where this transcript
        // should sit. Such a gesture is left to that box.
        const innerScroll = (target: EventTarget | null) => {
          const box = screen();
          let node = target instanceof Element ? target : null;
          while (node && node !== box) {
            const style = window.getComputedStyle(node);
            if (
              (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
              node.scrollHeight > node.clientHeight + 1
            ) {
              return true;
            }
            node = node.parentElement;
          }
          return false;
        };

        // Only the reader's own hands break the follow. Reading that off scroll
        // positions cannot work: a reply that grows while the box is being
        // pinned leaves the box above the bottom it had just reached, and the
        // JSON viewer scrolls inside itself, reporting a position that says
        // nothing about this box. Each of those would look like a reader who
        // left the end, and the transcript would be stranded mid-reply.
        const release = (event?: Event) => {
          if (event && innerScroll(event.target)) {
            return;
          }
          follow = false;
        };
        const releaseKeys = (event: KeyboardEvent) => {
          if (event.key === 'PageUp' || event.key === 'PageDown') {
            release();
          }
        };
        host.addEventListener('wheel', release, { capture: true, passive: true });
        host.addEventListener('touchstart', release, { capture: true, passive: true });
        host.addEventListener('mousedown', release, true);
        host.addEventListener('keydown', releaseKeys, true);

        // A reply can also settle without a mutation to announce it: the JSON
        // viewer measures itself in its own pass. So after a command the bottom
        // is re-asked on a timer until the height has held still — and a wheel
        // puts an end to the asking at once, through `release` above. A timer
        // rather than a frame callback on purpose: a web view that is not on
        // screen is free to drop a frame it was asked for, and a dropped frame
        // here is a transcript left where the reply was still growing.
        let settleTimer = 0;
        let settleHeight = -1;
        let settleHeld = 0;
        let settleTries = 0;
        const settle = () => {
          settleTimer = 0;
          const box = screen();
          if (!box || !follow) {
            return;
          }
          pin();
          settleTries += 1;
          if (box.scrollHeight === settleHeight) {
            settleHeld += 1;
          } else {
            settleHeight = box.scrollHeight;
            settleHeld = 0;
          }
          if (settleHeld >= 30 || settleTries >= 320) {
            return;
          }
          settleTimer = window.setTimeout(settle, 16);
        };
        const settleStart = () => {
          settleHeight = -1;
          settleHeld = 0;
          settleTries = 0;
          if (!settleTimer) {
            settleTimer = window.setTimeout(settle, 16);
          }
        };
        const followEnd = () => {
          follow = true;
          pin();
          // The plugin's own copy is re-armed by its jump, which is also what
          // it needs to keep the prompt line in view on its own.
          instance.value?.jumpToBottom?.(true);
          settleStart();
        };

        // While the follow is on, the end is asked for again every so often. A
        // web view that was in the background when the reply arrived may have
        // dropped every callback that would have chased it, and a transcript a
        // little taller than its window is cheaper to re-measure than to
        // explain. Only the follow decides: a reader who scrolled back is not
        // pulled down by this, because their own gesture already turned it off.
        const beat = window.setInterval(() => {
          if (follow && !document.hidden) {
            pin();
          }
        }, 400);

        // Coming back to the window is the moment a dropped frame would have
        // shown: ask once, and let the settle carry the rest.
        const wake = () => {
          if (follow) {
            pin();
            settleStart();
          }
        };
        window.addEventListener('focus', wake);
        document.addEventListener('visibilitychange', wake);

        const reply = ({ message }: { message: Message }) => {
          const text = String(message.content);
          const label = message.class ? latest.current.levelLabels[message.class] : undefined;
          // A level is said twice on purpose: the badge names it, the colour of
          // the line makes it findable in a long transcript.
          const tone =
            message.class === 'error' || message.class === 'warning'
              ? ` console__out--${message.class}`
              : '';
          // The badge keeps the level's own class: the terminal paints the five
          // level colours off `.t-content-normal .<level>`, so borrowing that
          // structure is what makes them follow its theme.
          const badge =
            message.class && label
              ? vue.h('span', { class: `console__out-level ${message.class}` }, label)
              : null;
          return vue.h('span', { class: `console__out t-content-normal${tone}` }, [
            badge,
            vue.h('span', { class: 'console__out-text' }, text),
            vue.h('span', { class: 'console__out-tag' }, message.tag ?? ''),
            vue.h('button', {
              type: 'button',
              class: 'console__out-favorite',
              'data-tooltip': latest.current.favoriteLabel,
              'aria-label': latest.current.favoriteLabel,
              innerHTML: FAVORITE_ICON,
              onClick: () => latest.current.onFavorite(text),
            }),
            vue.h('button', {
              type: 'button',
              class: 'console__out-copy',
              'data-tooltip': latest.current.copyLabel,
              'aria-label': latest.current.copyLabel,
              innerHTML: COPY_ICON,
              onClick: () => void copyToClipboard(text),
            }),
          ]);
        };

        // Both echo paths end here: the HTML the terminal built for a live
        // command, and the replayed `html` message that carries its command.
        const echoRow = (html: string, source: string) =>
          vue.h('span', { class: 'console__echo' }, [
            vue.h('span', {
              class: 'console__echo-text t-crude-font t-cmd-line t-cmd-line-content',
              innerHTML: html,
            }),
            vue.h('span', { class: 'console__out-tag' }, ''),
            source
              ? vue.h('button', {
                  type: 'button',
                  class: 'console__out-favorite',
                  'data-tooltip': latest.current.favoriteLabel,
                  'aria-label': latest.current.favoriteLabel,
                  innerHTML: FAVORITE_ICON,
                  onClick: () => latest.current.onFavorite(source),
                })
              : null,
            source
              ? vue.h('button', {
                  type: 'button',
                  class: 'console__out-copy',
                  'data-tooltip': latest.current.copyLabel,
                  'aria-label': latest.current.copyLabel,
                  innerHTML: COPY_ICON,
                  onClick: () => void copyToClipboard(source),
                })
              : null,
          ]);

        const echo = ({ message }: { message: Message }) =>
          echoRow(String(message.content), (message as TranscriptMessage).favoriteCommand ?? '');

        const cmdLine = ({ item }: { item: Message }) =>
          echoRow(String(item.content), echoCommands.get(String(item.content)) ?? '');

        // The `help` table. The plugin's own table viewer draws a grid of 15px
        // dashed cells; this one belongs to the transcript around it, so it is
        // drawn with the app's own spacing and colour instead. A row that fills
        // only its first cell is a group heading — see `helpTable` for the
        // convention.
        const table = ({ message }: { message: Message }) => {
          const content = message.content as MessageContentTable;
          const rows = content.rows.map((row) => {
            if (row[0] !== '' && row.slice(1).every((cell) => cell === '')) {
              return vue.h('tr', { class: 'console__help-group' }, [
                vue.h('td', { colspan: content.head.length }, row[0]),
              ]);
            }
            return vue.h(
              'tr',
              null,
              row.map((cell, index) =>
                vue.h('td', { class: `console__help-${TABLE_COLUMNS[index] ?? 'extra'}` }, cell),
              ),
            );
          });
          return vue.h('table', { class: 'console__help' }, [
            vue.h('thead', null, [
              vue.h('tr', null, content.head.map((cell) => vue.h('td', null, cell))),
            ]),
            vue.h('tbody', null, rows),
          ]);
        };

        // Taken here, next to the creation it belongs to, rather than in the
        // render above: that would hand a fresh array to every redraw of the Vue
        // tree, and the terminal only ever looks at it once.
        const initLog = getInitLogRef.current();

        app = vue.createApp({
          render: () =>
            vue.h(
              terminal.Terminal,
              {
                ref: instance,
                name,
                context: prompt.context,
                contextSuffix: prompt.contextSuffix,
                initLog,
                // The palette is the app's own (app.css maps --t-*), and `dark`
                // is the plugin's set with the closest untouched fallbacks.
                theme: 'dark',
                showHeader: false,
                enableHelpBox: false,
                // Both are ours: `clear` has to empty the stored transcript, and
                // the help table belongs to the console's own verb list.
                enableDefaultCommand: false,
                enableFold: false,
                enableInputTips: true,
                enableCursorBlink: true,
                cursorStyle: 'bar',
                scrollMode: 'auto',
                lineSpace: 4,
                logSizeLimit: 500,
                commandFormatter: (command: string) => latest.current.format(command),
                // Both endings hand the follow back (see followEnd): the reply
                // may be taller than what is left below the fold, and it is the
                // one moment the reader asked for the newest output.
                onExecCmd: (
                  _key: string,
                  command: string,
                  success: SuccessFunc,
                  failed: FailedFunc,
                ) => {
                  const echoText = `${terminalHtml(prompt.context)}${prompt.contextSuffix}${latest.current.format(command)}`;
                  echoCommands.set(echoText, command);
                  if (echoCommands.size > 1000) {
                    const oldest = echoCommands.keys().next().value;
                    if (oldest !== undefined) {
                      echoCommands.delete(oldest);
                    }
                  }
                  latest.current.exec(
                    command,
                    (message) => {
                      success(message);
                      followEnd();
                    },
                    (message) => {
                      failed(message);
                      followEnd();
                    },
                  );
                },
                inputTipsSearchHandler: (...args: Parameters<InputTipsSearchHandlerFunc>) =>
                  latest.current.search(...args),
                inputTipsSelectHandler: (...args: Parameters<InputTipsSelectHandlerFunc>) =>
                  latest.current.select(...args),
              },
              { normal: reply, html: echo, cmdLine, table },
            ),
        });
        app.use(terminal.createTerminal());
        app.mount(host);

        // Open on the last line rather than wherever the plugin's own opening
        // scroll leaves it, and again once the first layout has landed in case
        // the web font moved the line height under it.
        followEnd();
        bottomTimer = window.setTimeout(followEnd, 60);

        // Pressing inside the window activates the caret but leaves the hidden
        // textarea unfocused, and the terminal only forwards the keys it handles
        // itself (arrows, Enter) — so the first typed character would be lost.
        // Claim the focus while the press is still in flight; right clicks are
        // handled by the paste gesture below rather than by this focus grab.
        const claimFocus = (event: MouseEvent) => {
          if (event.button !== 0) {
            return;
          }
          if (event.target instanceof Element && event.target.closest('textarea')) {
            return;
          }
          instance.value?.focus(true);
        };
        host.addEventListener('mousedown', claimFocus, true);

        // A paste is taken over rather than left to WebKit, for two reasons. The
        // field the terminal types into is collapsed to a transparent 1px sliver
        // and tagged unselectable, which alone is enough to lose the default
        // insertion; and a copied block carries line breaks, while this line
        // holds a single command. So the text is folded onto one line, written at
        // the caret the DOM reports, and the field then announces the change —
        // the terminal's own model and its tip search both hang on that event.
        const lineField = () => host.querySelector<HTMLTextAreaElement>('textarea.t-cmd-input');
        const writeToLine = (text: string) => {
          const box = lineField();
          if (!box) {
            return;
          }
          // Where the caret is cannot be trusted until the field holds it: an
          // unfocused field keeps whatever position it was left at, so the text
          // goes to the end of the line instead.
          const held = document.activeElement === box;
          if (!held) {
            instance.value?.focus(true);
          }
          const line = text.replace(/[\r\n]+/g, ' ');
          const from = held ? box.selectionStart ?? box.value.length : box.value.length;
          const to = held ? box.selectionEnd ?? from : from;
          box.value = `${box.value.slice(0, from)}${line}${box.value.slice(to)}`;
          box.selectionStart = box.selectionEnd = from + line.length;
          box.dispatchEvent(new Event('input', { bubbles: true }));
        };

        // The paste is asked of the console rather than of the event's target.
        // When the painted caret is lit but the field behind it has lost the
        // focus — after reaching for a switch or a tab in the header, say — the
        // paste is delivered to whatever does hold it, and WebKit drops the
        // insertion for the same reason. So the console answers whenever it is
        // the surface on screen and no other field is holding the caret.
        //
        // Several terminals can stand side by side, so "the console" is read
        // narrowly: another terminal's line, like any other field on the page,
        // is not this one's to write into.
        const ownsPaste = () => {
          const card = host.querySelector<HTMLElement>('.t-container');
          if (!card || card.offsetParent === null) {
            // A hidden tab never swallows a paste meant for another panel.
            return false;
          }
          const active = document.activeElement;
          if (active instanceof HTMLElement && host.contains(active)) {
            return true;
          }
          if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
            return false;
          }
          if (active instanceof HTMLElement && active.isContentEditable) {
            return false;
          }
          // A button, a tab or nothing at all holds the caret: the gesture goes
          // to the terminal that held it last.
          return caretName === name;
        };

        // Whether this terminal is the one that was typed into last is read off
        // the focus itself, so a click anywhere in the window counts.
        const trackCaret = () => {
          caretName = name;
        };
        host.addEventListener('focusin', trackCaret);

        // One gesture can arrive twice — as a paste event and as the keystroke
        // that caused it — so the read in flight is shared, and the text that
        // has just landed is remembered too: whichever path writes, the other
        // finds the work done and leaves it alone.
        let reading = false;
        let writtenAt = 0;
        const pasteFromClipboard = () => {
          if (reading) {
            return;
          }
          reading = true;
          void readClipboardText()
            .then((clip) => {
              if (clip) {
                writeToLine(clip);
              }
            })
            .finally(() => {
              reading = false;
            });
        };
        const pasteToLine = (event: Event) => {
          if (!ownsPaste()) {
            return;
          }
          const text = (event as ClipboardEvent).clipboardData?.getData('text/plain');
          if (text) {
            event.preventDefault();
            // The keystroke path may have answered this very gesture already;
            // the paste event that follows must not put the text in twice.
            if (writtenAt && performance.now() - writtenAt < 500) {
              writtenAt = 0;
              return;
            }
            writeToLine(text);
            return;
          }
          // A refused paste arrives with nothing in it. Take the gesture over and
          // ask the clipboard directly; nothing else is going to land.
          event.preventDefault();
          pasteFromClipboard();
        };
        document.addEventListener('paste', pasteToLine, true);

        // WebKit puts up its own "Paste" card when the terminal is right-clicked,
        // but the input behind the caret is a 1px sliver it cannot write into:
        // the card appears and nothing lands. Right-clicking inside the console
        // now pastes onto the line instead, the same way Cmd+V already does.
        const rightClickPaste = (event: MouseEvent) => {
          const card = host.querySelector<HTMLElement>('.t-container');
          if (!card || card.offsetParent === null) {
            // A hidden terminal must not consume a right click meant elsewhere.
            return;
          }
          event.preventDefault();
          pasteFromClipboard();
        };
        host.addEventListener('contextmenu', rightClickPaste);

        // The keystroke is answered as well. A refused paste leaves no trace at
        // all — no event, no value — so the native clipboard is read and the
        // text takes the path above; the default is stopped so WebKit cannot put
        // up its own Paste bubble on top. The listener is on the document because
        // Cmd+V goes wherever the focus is.
        const pasteKey = (event: KeyboardEvent) => {
          if (!(event.metaKey || event.ctrlKey) || event.altKey || reading) {
            return;
          }
          if (event.key.toLowerCase() !== 'v') {
            return;
          }
          if (!ownsPaste()) {
            return;
          }
          // Take the keystroke over as well. Left alone, WebKit would run its
          // own paste after this handler — the source of the native "Paste"
          // bubble for an external copy — even though the text is written here.
          event.preventDefault();
          if (reading) {
            return;
          }
          const before = lineField()?.value ?? '';
          reading = true;
          void readClipboardText()
            .then((text) => {
              const field = lineField();
              if (text && field && field.value === before) {
                writeToLine(text);
                writtenAt = performance.now();
              }
            })
            .finally(() => {
              reading = false;
            });
        };
        document.addEventListener('keydown', pasteKey, true);

        // The JSON viewer copies through the browser's own copy command, which
        // this web view can answer with success while putting nothing on the
        // clipboard: the button then reads "copied" and the paste that follows
        // has no text to deliver — the one case a paste handler cannot save.
        // The click is taken over here, so a copy out of a reply leaves through
        // the same clipboard path as every other copy in the app.
        const jsonCopy = (event: MouseEvent) => {
          const button = event.target instanceof Element ? event.target.closest('.jv-button') : null;
          if (!button) {
            return;
          }
          // The viewer keeps the reply it drew on the component that rendered
          // this node; it is the only place the text exists before formatting.
          const viewer = button.closest('.t-json-container') as
            | (HTMLElement & {
                __vueParentComponent?: { props?: { message?: { content?: unknown } } };
              })
            | null;
          const content = viewer?.__vueParentComponent?.props?.message?.content;
          if (content === undefined) {
            // Nothing to hand over: leave the button to its own handler.
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          let text: string;
          if (typeof content === 'string') {
            try {
              text = JSON.stringify(JSON.parse(content), null, 2);
            } catch {
              text = content;
            }
          } else {
            text = JSON.stringify(content, null, 2);
          }
          void copyToClipboard(text);
        };
        host.addEventListener('click', jsonCopy, true);

        // While the tip list is up, Enter picks the highlighted row instead of
        // executing the line. The terminal only binds Tab for that, and sends
        // Enter straight to execution. Space is left alone so it stays an
        // ordinary character and asks for the next suggestion list.
        let enterPicksTip = false;
        const activeTip = () =>
          host.querySelector<HTMLElement>('.t-cmd-tips .t-cmd-tips-item-active');
        const onTipEnterDown = (event: KeyboardEvent) => {
          if (event.key !== 'Enter' || !activeTip()) {
            return;
          }
          enterPicksTip = true;
          event.preventDefault();
          event.stopImmediatePropagation();
          activeTip()?.click();
        };
        const onTipEnterUp = (event: KeyboardEvent) => {
          if (event.key !== 'Enter' || !enterPicksTip) {
            return;
          }
          enterPicksTip = false;
          event.preventDefault();
          event.stopImmediatePropagation();
        };
        host.addEventListener('keydown', onTipEnterDown, true);
        host.addEventListener('keyup', onTipEnterUp, true);

        // The terminal draws the list and this places it, so it keeps following
        // the line it belongs to as the line grows, the transcript scrolls or
        // the window changes size. Only the tree is watched, never attributes:
        // placing writes a style, and watching that would feed this loop its own
        // output. The pin runs where the mutation is reported — the layout read
        // is needed right then — while the placement waits for the pass that
        // moves the caret: the list is drawn before the line's own offset is
        // written, and a placement measured against the old one puts the list
        // back at the window's corner, which is where its `top: 0; left: 0`
        // leaves it.
        // The rows belong to the terminal; the explanation beside them belongs
        // to us. Follow the highlighted row into a panel hung off the list, so
        // the panel moves with the list without its own positioning.
        const syncTipDetail = () => {
          const tips = host.querySelector<HTMLElement>('.t-cmd-tips');
          if (!tips) {
            return;
          }
          const active = tips.querySelector<HTMLElement>(
            '.t-cmd-tips-item-active .t-cmd-tips-content',
          );
          const value = active?.textContent?.trim() ?? '';
          const detail = value ? latest.current.tipDetail?.(value) ?? null : null;
          // Key rows are wider: the short name in the row is only a preview and
          // the panel carries the full one.
          const isKey = detail?.isKey === true;
          if (tips.classList.contains('t-cmd-tips--key') !== isKey) {
            tips.classList.toggle('t-cmd-tips--key', isKey);
          }
          let panel = Array.from(tips.children).find(
            (child): child is HTMLElement => child.classList.contains('tip-detail'),
          );
          if (!detail) {
            if (panel && !panel.hidden) {
              panel.hidden = true;
            }
            return;
          }
          const stamp = `${detail.name}\u0000${detail.description}\u0000${detail.usage}\u0000${detail.copyValue ?? ''}`;
          if (panel && panel.dataset.stamp === stamp) {
            return;
          }
          if (!panel) {
            panel = document.createElement('div');
            panel.className = 'tip-detail';
            tips.appendChild(panel);
          }
          panel.dataset.stamp = stamp;
          panel.hidden = false;
          const children: HTMLElement[] = [];
          const name = document.createElement('div');
          name.className = 'tip-detail__name';
          name.textContent = detail.name;
          const copyValue = detail.copyValue;
          if (copyValue) {
            const row = document.createElement('div');
            row.className = 'tip-detail__name-row';
            const copy = document.createElement('button');
            copy.type = 'button';
            copy.className = 'tip-detail__copy';
            copy.title = detail.copyLabel ?? '';
            copy.setAttribute('aria-label', detail.copyLabel ?? '');
            // The same lucide outline used elsewhere in the console, written
            // here because this panel is built imperatively inside the Vue tree.
            copy.innerHTML =
              '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
            copy.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              void copyToClipboard(copyValue);
            });
            row.append(name, copy);
            children.push(row);
          } else {
            children.push(name);
          }
          const description = document.createElement('div');
          description.className = 'tip-detail__desc';
          description.textContent = detail.description;
          children.push(description);
          const usage = document.createElement('div');
          usage.className = 'tip-detail__usage';
          usage.textContent = detail.usage;
          children.push(usage);
          panel.replaceChildren(...children);
        };

        let placeTimer = 0;
        const place = () => {
          syncTipDetail();
          // Pin first: the list is placed against where the line ends up.
          pin();
          // The list is destroyed and rebuilt whenever it opens, and the plugin
          // writes its own style as one whole `cssText` — which drops the
          // transform that places it, every time the list goes from invisible
          // to visible on a keystroke. Both are why placement has to run in the
          // pass that reports the change, before anything is painted, rather
          // than a frame later.
          const tips = host.querySelector<HTMLElement>('.t-cmd-tips');
          if (tips && !positionTips(host) && !tips.style.transform) {
            // Nothing to place against yet: stay out of sight for the one pass
            // that is still to come rather than be seen in the corner.
            if (tips.style.visibility !== 'hidden') {
              tips.style.visibility = 'hidden';
            }
          }
          if (placeTimer) {
            return;
          }
          placeTimer = window.setTimeout(() => {
            placeTimer = 0;
            positionTips(host);
          }, 0);
        };
        const placed = new MutationObserver((records) => {
          for (const record of records) {
            if (record.type !== 'attributes') {
              place();
              return;
            }
            // The box's own style and a row's highlight are both worth a pass
            // on their own; any other attribute change arrives with a tree
            // change that already runs one.
            const target = record.target;
            if (target instanceof Element && target.closest('.t-cmd-tips')) {
              place();
              return;
            }
          }
        });
        placed.observe(host, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['style', 'class'],
        });
        // Reaching the end again hands the follow back; the wheel and the press
        // above are what take it away. Only this box speaks: a scroll inside a
        // reply (the JSON viewer's) says nothing about where the reader is here.
        const track = (event: Event) => {
          const box = screen();
          if (!box || event.target !== box) {
            return;
          }
          if (box.scrollHeight - box.clientHeight - box.scrollTop <= 1) {
            follow = true;
            return;
          }
          // A box short of the end on its own is a reader scrolling back; one
          // short of it right after this layer pinned it is a reply still
          // growing, and that is the follow's own doing.
          if (performance.now() - pinAt > 120) {
            follow = false;
          }
        };
        host.addEventListener('scroll', track, true);
        window.addEventListener('resize', place);

        handleRef.current = {
          push: (message) => instance.value?.pushMessage(message),
          clear: () => instance.value?.clearLog(false),
          getCommand: () => instance.value?.getCommand() ?? '',
          setCommand: (command) => instance.value?.setCommand(command),
          // `focus` only lights the cursor; the textarea needs the explicit ask.
          focus: () => instance.value?.focus(true),
        };

        if (focusRequested.current) {
          focusRequested.current = false;
          instance.value?.focus(true);
        }

        releaseInput = () => {
          host.removeEventListener('mousedown', claimFocus, true);
          host.removeEventListener('focusin', trackCaret);
          host.removeEventListener('mousedown', release, true);
          host.removeEventListener('wheel', release, true);
          host.removeEventListener('touchstart', release, true);
          host.removeEventListener('keydown', releaseKeys, true);
          document.removeEventListener('paste', pasteToLine, true);
          document.removeEventListener('keydown', pasteKey, true);
          host.removeEventListener('contextmenu', rightClickPaste);
          host.removeEventListener('click', jsonCopy, true);
          host.removeEventListener('keydown', onTipEnterDown, true);
          host.removeEventListener('keyup', onTipEnterUp, true);
          if (caretName === name) {
            caretName = null;
          }
          window.removeEventListener('focus', wake);
          document.removeEventListener('visibilitychange', wake);
          placed.disconnect();
          host.removeEventListener('scroll', track, true);
          window.removeEventListener('resize', place);
          window.clearInterval(beat);
          if (placeTimer) {
            window.clearTimeout(placeTimer);
          }
          if (bottomTimer) {
            window.clearTimeout(bottomTimer);
          }
          if (settleTimer) {
            window.clearTimeout(settleTimer);
          }
        };
      })();

      return () => {
        cancelled = true;
        handleRef.current = null;
        promptRef.current = null;
        releaseInput?.();
        releaseInput = null;
        app?.unmount();
        app = null;
      };
    }, [name]);

    return <div className="console__term-host" ref={hostRef} />;
  },
);
