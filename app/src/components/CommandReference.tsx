import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Input, Segmented, type InputRef } from 'antd';
import { Blend, BookOpen, Copy, Layers, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { copyToClipboard } from '../lib/clipboard';
import { countHelp, helpSections, searchHelp, type HelpGroup } from '../lib/help';
import { IconButton } from './ui';

interface CommandReferenceProps {
  open: boolean;
  /** Told when the window is dismissed, so the console can take the caret back. */
  onClose: () => void;
}

/** What the sidebar is reading: one group of the catalog, or all of it. */
type Filter = HelpGroup | 'all';

/** A surface of its own, or a wash to read the transcript through. */
type ReadingMode = 'solid' | 'clear';

/// Where the window remembers how big it was left, and whether it reads through
/// the transcript or sits on a surface of its own.
const READ_THROUGH_KEY = 'rediscat.console.reference.readThrough';
const SIZE_KEY = 'rediscat.console.reference.size';

/// Below this the window's columns stop holding their words.
const MIN_WIDTH = 560;
const MIN_HEIGHT = 340;

/** Keep a dragged window inside the viewport, with a margin to grab it by. */
function between(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** The reading mode the window was last left in. */
function readMode(): ReadingMode {
  try {
    return localStorage.getItem(READ_THROUGH_KEY) === '1' ? 'clear' : 'solid';
  } catch {
    return 'solid';
  }
}

/** The size the window was last left at, as stored between launches. */
function readSize(): { width: number; height: number } | null {
  try {
    const raw = localStorage.getItem(SIZE_KEY);
    if (!raw) {
      return null;
    }
    const [width, height] = raw.split('x').map(Number);
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      return null;
    }
    return { width, height };
  } catch {
    return null;
  }
}

/** Remember a window preference; storage can be unavailable in locked-down webviews. */
function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // A window that cannot remember its size is still a working window.
  }
}

/**
 * The `help` catalog in a window of its own.
 *
 * Deliberately not a dialog: there is no scrim, the transcript behind it stays
 * readable, and nothing in the console is held back while it is open, so a
 * reader can compare a command with the line they are typing. It closes only
 * when asked — the ✕ or Escape — and its title bar drags it aside. The window
 * is moved by writing `left`/`top` to the element instead of through state: a
 * pointer move per frame must not re-render the whole catalog.
 */
export function CommandReference({ open, onClose }: CommandReferenceProps) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLElement>(null);
  const searchRef = useRef<InputRef>(null);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  const resizeRef = useRef<{
    x: number;
    y: number;
    width: number;
    height: number;
    left: number;
    top: number;
  } | null>(null);
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<Filter>('all');
  // The window's reading mode is a preference, not a per-visit choice, so it
  // starts where it was last left.
  const [mode, setMode] = useState<ReadingMode>(readMode);

  // Both the table in the transcript and this window read the same catalog, so
  // the two can never come to disagree about what the console supports.
  const sections = useMemo(() => helpSections((key) => t(key)), [t]);
  const found = useMemo(() => searchHelp(sections, query), [sections, query]);
  const shown = useMemo(
    () => (group === 'all' ? found : found.filter((section) => section.group === group)),
    [found, group],
  );

  // A fresh window every time it is asked for: no search left over from the
  // last look, back in the middle of the screen where it started, and at the
  // size it was left at. Written before the first paint, so reopening it never
  // flashes at the default measure.
  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    setQuery('');
    setGroup('all');
    const panel = panelRef.current;
    if (panel) {
      panel.style.left = '';
      panel.style.top = '';
      panel.style.transform = '';
      panel.style.width = '';
      panel.style.height = '';
      const size = readSize();
      if (size) {
        panel.style.width = `${Math.min(size.width, window.innerWidth - 16)}px`;
        panel.style.height = `${Math.min(size.height, window.innerHeight - 16)}px`;
      }
    }
    searchRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  /** The title bar is the handle; its own controls are not. */
  function grabbable(event: ReactPointerEvent<HTMLElement>): boolean {
    const target = event.target as HTMLElement;
    return event.button === 0 && !target.closest('button, .reference__style');
  }

  /** Remember the reading mode; it outlives both the window and the visit. */
  function changeMode(next: ReadingMode) {
    setMode(next);
    remember(READ_THROUGH_KEY, next === 'clear' ? '1' : '0');
  }

  function startDrag(event: ReactPointerEvent<HTMLElement>) {
    const panel = panelRef.current;
    if (!panel || !grabbable(event)) {
      return;
    }
    const box = panel.getBoundingClientRect();
    dragRef.current = { dx: event.clientX - box.left, dy: event.clientY - box.top };
    // Until now the window was centred by a transform; from the first press it
    // is placed by coordinates, so the drag can follow the pointer.
    panel.style.transform = 'none';
    panel.style.left = `${box.left}px`;
    panel.style.top = `${box.top}px`;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: ReactPointerEvent<HTMLElement>) {
    const held = dragRef.current;
    const panel = panelRef.current;
    if (!held || !panel) {
      return;
    }
    const box = panel.getBoundingClientRect();
    const left = event.clientX - held.dx;
    const top = event.clientY - held.dy;
    panel.style.left = `${between(left, 8, window.innerWidth - box.width - 8)}px`;
    panel.style.top = `${between(top, 8, window.innerHeight - box.height - 8)}px`;
  }

  function endDrag(event: ReactPointerEvent<HTMLElement>) {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  /** The corner grip: the window grows and shrinks from its bottom right. */
  function startResize(event: ReactPointerEvent<HTMLElement>) {
    const panel = panelRef.current;
    if (!panel || event.button !== 0) {
      return;
    }
    const box = panel.getBoundingClientRect();
    resizeRef.current = {
      x: event.clientX,
      y: event.clientY,
      width: box.width,
      height: box.height,
      left: box.left,
      top: box.top,
    };
    // A window still centred by its transform is placed by coordinates first,
    // so growing it only ever moves its right and bottom edges.
    panel.style.transform = 'none';
    panel.style.left = `${box.left}px`;
    panel.style.top = `${box.top}px`;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveResize(event: ReactPointerEvent<HTMLElement>) {
    const held = resizeRef.current;
    const panel = panelRef.current;
    if (!held || !panel) {
      return;
    }
    const width = between(
      held.width + event.clientX - held.x,
      MIN_WIDTH,
      window.innerWidth - held.left - 8,
    );
    const height = between(
      held.height + event.clientY - held.y,
      MIN_HEIGHT,
      window.innerHeight - held.top - 8,
    );
    panel.style.width = `${width}px`;
    panel.style.height = `${height}px`;
  }

  function endResize(event: ReactPointerEvent<HTMLElement>) {
    const live = resizeRef.current !== null;
    resizeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!live) {
      return;
    }
    const box = panelRef.current?.getBoundingClientRect();
    if (box) {
      remember(SIZE_KEY, `${Math.round(box.width)}x${Math.round(box.height)}`);
    }
  }

  if (!open) {
    return null;
  }

  const total = countHelp(found);

  /** A quiet copy beside a usage or an example: it only shows on the hovered row. */
  function copyButton(text: string, label: string) {
    return (
      <button
        type="button"
        className="reference__copy"
        data-tooltip={label}
        aria-label={label}
        onClick={() => void copyToClipboard(text)}
      >
        <Copy size={11} aria-hidden="true" />
      </button>
    );
  }

  return (
    <section
      ref={panelRef}
      className={`reference${mode === 'clear' ? ' reference--clear' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-labelledby="reference-title"
    >
      <header
        className="reference__head"
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <BookOpen size={14} aria-hidden="true" />
        <h2 id="reference-title" className="reference__title">
          {t('console.reference.title')}
        </h2>
        <span className="reference__count">
          {t('console.reference.count', { count: total })}
        </span>
        {/* The two reading modes, switched the way the console's own palette
            is: a small segmented pair, each half named in the button itself. */}
        <div className="reference__style" role="group" aria-label={t('console.reference.mode')}>
          <Segmented<ReadingMode>
            className="reference__modes"
            size="small"
            value={mode}
            onChange={changeMode}
            options={[
              {
                value: 'solid',
                label: (
                  <span className="reference__mode-text">
                    <Layers size={12} aria-hidden="true" />
                    <span>{t('console.reference.solid')}</span>
                  </span>
                ),
              },
              {
                value: 'clear',
                label: (
                  <span className="reference__mode-text">
                    <Blend size={12} aria-hidden="true" />
                    <span>{t('console.reference.readThrough')}</span>
                  </span>
                ),
              },
            ]}
          />
        </div>
        <kbd className="reference__shortcut mono" title={t('console.reference.close')}>
          Esc {t('console.reference.close')}
        </kbd>
        <IconButton
          label={t('console.reference.close')}
          className="reference__close"
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </IconButton>
      </header>

      <div className="reference__body">
        <nav className="reference__side" aria-label={t('console.reference.groups')}>
          <Input
            ref={searchRef}
            className="reference__search"
            size="small"
            allowClear
            prefix={<Search size={13} aria-hidden="true" />}
            placeholder={t('console.reference.search')}
            aria-label={t('console.reference.search')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="reference__groups">
            <button
              type="button"
              className="reference__group"
              aria-current={group === 'all' ? 'true' : undefined}
              onClick={() => setGroup('all')}
            >
              <span className="reference__group-name">{t('console.reference.all')}</span>
              <span className="reference__group-count">{total}</span>
            </button>
            {sections.map((section) => (
              <button
                key={section.group}
                type="button"
                className="reference__group"
                aria-current={group === section.group ? 'true' : undefined}
                onClick={() => setGroup(section.group)}
              >
                <span className="reference__group-name">{section.label}</span>
                <span className="reference__group-count">
                  {countHelp(found.filter((item) => item.group === section.group))}
                </span>
              </button>
            ))}
          </div>
        </nav>

        <div className="reference__main">
          <div className="reference__columns">
            <span>{t('console.help.head.command')}</span>
            <span>{t('console.help.head.usage')}</span>
            <span>{t('console.help.head.description')}</span>
            <span>{t('console.help.head.example')}</span>
          </div>
          {shown.length === 0 ? (
            <p className="reference__empty">{t('console.reference.empty')}</p>
          ) : (
            shown.map((section) => (
              <section key={section.group} className="reference__section">
                <h3 className="reference__heading">{section.label}</h3>
                {section.entries.map((entry) => (
                  <div key={entry.name} className="reference__row">
                    <code className="reference__name">{entry.name}</code>
                    <span className="reference__usage">
                      <span className="reference__text">{entry.usage}</span>
                      {copyButton(entry.usage, t('console.reference.copyUsage'))}
                    </span>
                    <span className="reference__desc">{entry.description}</span>
                    <span className="reference__example">
                      <span className="reference__text">{entry.example}</span>
                      {copyButton(entry.example, t('console.reference.copyExample'))}
                    </span>
                  </div>
                ))}
              </section>
            ))
          )}
        </div>
      </div>
      <span
        className="reference__grip"
        aria-hidden="true"
        onPointerDown={startResize}
        onPointerMove={moveResize}
        onPointerUp={endResize}
        onPointerCancel={endResize}
      />
    </section>
  );
}
