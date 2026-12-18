import { Lock, RotateCw, SquareArrowOutUpRight } from 'lucide-react';
import { Tabs } from 'antd';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';

import { TabContextMenu, useContextMenu, type ContextMenuItem } from './TabContextMenu';
import { TabHint, useTabHint } from './TabHint';
import { markerStyle } from './ui';

export interface TabItem {
  id: string;
  name: string;
  /** Whether the tab's connection currently holds a live session. */
  live: boolean;
  /** Whether the connection blocks writes. */
  readOnly: boolean;
  /** The colour the connection was marked with, or `null` when it has none. */
  color: string | null;
}

/** How far past the strip's edge a release still counts as being on it. */
const STRIP_SLACK = 12;

/** Where the carried tab rides relative to the pointer: just below and right of
 * the hand, clear of the seat it came from. */
const GHOST_SHIFT = 14;

interface TabBarProps {
  tabs: TabItem[];
  activeId: string | null;
  onSelect: (id: string) => void;
  /** Move `id` so it lands at `toIndex` in the strip. */
  onReorder: (id: string, toIndex: number) => void;
  onClose: (id: string) => void;
  /** Reload the active connection's current sub-page. */
  onRefresh: (id: string) => void;
  /** Move the active connection out of the strip into a window of its own. */
  onDetach: (id: string) => void;
  /** Open the connection's read-only switch in its edit dialog. */
  onReadOnlyClick: (id: string) => void;
}

/**
 * Strip of live connection sessions above the workspace content. Tabs can be
 * dragged sideways to reorder them, closed with the ✕ or a middle click, and
 * dragged off the strip altogether: a tab let go away from the strip leaves it
 * for a window of its own. Right-clicking the *active* (connected) tab reveals a
 * small menu at the cursor.
 *
 * One open connection needs no switcher, so the strip gives its whole row to the
 * panels below and disappears until a second session is opened. Closing that one
 * tab is not lost with it — the sidebar's connection row carries the action.
 *
 * antd's card-style tabs supply the chrome and the close control. Reordering has
 * no antd counterpart, so the drag lives on the tab's own label: it captures the
 * pointer, reads which label is underneath and asks the store to move the tab.
 */
export function TabBar({
  tabs,
  activeId,
  onSelect,
  onReorder,
  onClose,
  onRefresh,
  onDetach,
  onReadOnlyClick,
}: TabBarProps) {
  const { t } = useTranslation();
  const [dragId, setDragId] = useState<string | null>(null);
  /** Whether the tab in hand has left the strip, and would stay off it. */
  const [off, setOff] = useState(false);
  const movedRef = useRef(false);
  const shellRef = useRef<HTMLElement>(null);
  /** The strip's bounds, read once when a carry begins. */
  const stripRef = useRef<DOMRect | null>(null);
  /** The name in hand, once it has left the strip for open air. */
  const ghostRef = useRef<HTMLDivElement>(null);
  const ghostPos = useRef({ x: 0, y: 0 });
  const menu = useContextMenu();
  const hint = useTabHint();

  // The card the strip teaches with is the one the sub-tabs teach with: the
  // same lesson, the same answer turning both off.
  useEffect(() => {
    if (tabs.length <= 1) {
      hint.close();
    }
  }, [tabs.length, hint]);

  // A carry must not leave the page painted as a selection behind it, nor the
  // class behind if the tab is closed mid-drag.
  useEffect(() => () => document.body.classList.remove('tab-dragging'), []);

  const items: ContextMenuItem[] = useMemo(
    () => [
      {
        key: 'refresh',
        label: t('subTabs.refresh'),
        icon: <RotateCw size={13} aria-hidden="true" />,
        run: () => {
          if (activeId) {
            onRefresh(activeId);
          }
        },
      },
      {
        key: 'openInWindow',
        label: t('tabs.openInWindow'),
        icon: <SquareArrowOutUpRight size={13} aria-hidden="true" />,
        run: () => {
          if (activeId) {
            onDetach(activeId);
          }
        },
      },
    ],
    [t, activeId, onRefresh, onDetach],
  );

  if (tabs.length <= 1) {
    return null;
  }

  function beginDrag(event: ReactPointerEvent<HTMLSpanElement>, id: string) {
    // Middle click closes the tab (mirrors browser behaviour).
    if (event.button === 1) {
      event.preventDefault();
      onClose(id);
      return;
    }
    if (event.button !== 0) {
      return;
    }
    movedRef.current = false;
    setDragId(id);
    setOff(false);
    // A carry is the answer to the card, so the card goes with the press.
    hint.close();
    stripRef.current = shellRef.current?.getBoundingClientRect() ?? null;
    document.body.classList.add('tab-dragging');
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleDrag(event: ReactPointerEvent<HTMLSpanElement>) {
    if (!dragId) {
      return;
    }
    const under = document.elementFromPoint(event.clientX, event.clientY);
    const overId = under?.closest('[data-tab-id]')?.getAttribute('data-tab-id');
    if (overId && overId !== dragId) {
      const overIndex = tabs.findIndex((tab) => tab.id === overId);
      if (overIndex !== -1) {
        movedRef.current = true;
        onReorder(dragId, overIndex);
      }
    }
    // The ghost is moved by hand on every frame: a state update per pixel would
    // re-render the whole strip under the pointer.
    ghostPos.current = { x: event.clientX + GHOST_SHIFT, y: event.clientY + GHOST_SHIFT };
    if (ghostRef.current) {
      ghostRef.current.style.transform = placeGhost(ghostPos.current);
    }
    // Only a live session has a page a window could show, so only its tab
    // says it is about to leave.
    const live = tabs.find((tab) => tab.id === dragId)?.live ?? false;
    setOff(live && fellOut(event.clientX, event.clientY));
  }

  /** The ghost's placement, in the one form both the first paint and every
   * move after it agree on. */
  function placeGhost(pos: { x: number; y: number }): string {
    return `translate3d(${pos.x}px, ${pos.y}px, 0)`;
  }

  /**
   * Whether a release here is far enough from the strip to mean "off it". The
   * strip answers to its own bounds widened by a thumb's slop, so a reorder
   * that drifts a few pixels is still a reorder.
   */
  function fellOut(x: number, y: number): boolean {
    const rect = stripRef.current;
    if (!rect) {
      return false;
    }
    return (
      x < rect.left - STRIP_SLACK ||
      x > rect.right + STRIP_SLACK ||
      y < rect.top - STRIP_SLACK ||
      y > rect.bottom + STRIP_SLACK
    );
  }

  function endDrag(event: ReactPointerEvent<HTMLSpanElement>) {
    const id = dragId;
    if (id && event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragId(null);
    setOff(false);
    document.body.classList.remove('tab-dragging');
    if (!id) {
      return;
    }
    // A tab let go away from the strip leaves it for a window of its own. Only
    // a live session has a page that a window could show.
    const tab = tabs.find((entry) => entry.id === id);
    if (tab?.live && fellOut(event.clientX, event.clientY)) {
      onDetach(id);
    }
  }

  /** A drag the system takes away is dropped where it was, not torn off. */
  function cancelDrag(event: ReactPointerEvent<HTMLSpanElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setDragId(null);
    setOff(false);
    document.body.classList.remove('tab-dragging');
  }

  // What the hand carries is the tab itself, cut down to what names it: the
  // mark it took from its connection, its name, and the window it is headed
  // for. The strip behind it is the only thing that says where it would land.
  const carried = off ? tabs.find((tab) => tab.id === dragId) ?? null : null;

  return (
    <nav
      ref={shellRef}
      className={`tabbar-shell${off ? ' tabbar-shell--detach' : ''}`}
      aria-label={t('tabs.label')}
      data-tauri-drag-region="deep"
    >
      <Tabs
        type="editable-card"
        hideAdd
        className="tabbar"
        activeKey={activeId ?? undefined}
        onChange={onSelect}
        onEdit={(_target, action) => {
          if (action === 'remove' && typeof _target === 'string') {
            onClose(_target);
          }
        }}
        items={tabs.map((tab) => {
          const active = tab.id === activeId;
          const marked = tab.color !== null;
          return {
            key: tab.id,
            label: (
              <span
                data-tab-id={tab.id}
                // A tab moves along the strip, not across the desktop: the
                // window's deep drag region stops here.
                data-tauri-drag-region="false"
                className={`tab__button${marked ? ' tab--marked' : ''}${
                  dragId === tab.id ? ' tab--dragging' : ''
                }`}
                style={markerStyle(tab.color)}
                // Only a live session has a page a window could carry off, so
                // only its tab is told the gesture, and only once the pointer
                // rests: passing over the strip stays quiet.
                onPointerEnter={(event) => {
                  if (dragId || !tab.live) {
                    return;
                  }
                  hint.enter(event.currentTarget.getBoundingClientRect(), tab.name);
                }}
                onPointerLeave={hint.leave}
                onPointerDown={(event) => beginDrag(event, tab.id)}
                onPointerMove={handleDrag}
                onPointerUp={endDrag}
                onPointerCancel={cancelDrag}
                onClick={(event) => {
                  // A completed drag should not also fire a selection click.
                  if (movedRef.current) {
                    movedRef.current = false;
                    event.stopPropagation();
                  }
                }}
                onContextMenu={
                  active && tab.live && !dragId
                    ? (event) => {
                        event.preventDefault();
                        // A menu opening over the strip would cover the card.
                        hint.close();
                        menu.openAtPoint(event.clientX, event.clientY);
                      }
                    : undefined
                }
              >
                {marked ? <span className="tab__mark" aria-hidden="true" /> : null}
                <span
                  className={`status-dot${tab.live ? ' status-dot--live' : ''}`}
                  aria-hidden="true"
                />
                {tab.readOnly ? (
                  <button
                    type="button"
                    className="tab__readonly"
                    aria-label={t('tabs.readOnlySettings')}
                    title={t('tabs.readOnlySettings')}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onReadOnlyClick(tab.id);
                    }}
                  >
                    <Lock size={13} aria-hidden="true" />
                  </button>
                ) : null}
                <span className="tab__name">{tab.name}</span>
              </span>
            ),
          };
        })}
      />
      <TabContextMenu anchor={menu.anchor} items={items} onClose={menu.closeNow} />
      <TabHint control={hint} />

      {carried
        ? createPortal(
            <div
              ref={ghostRef}
              className="drag-preview drag-preview--tab"
              style={{ ...markerStyle(carried.color), transform: placeGhost(ghostPos.current) }}
            >
              {carried.color ? <span className="tab-ghost__mark" aria-hidden="true" /> : null}
              {carried.readOnly ? (
                <Lock size={13} className="tab__readonly-icon" aria-hidden="true" />
              ) : null}
              <span className="tab__name">{carried.name}</span>
              {/* The hand has left the strip, so the ghost says what the next
                  release would do rather than only drawing the glyph for it. */}
              <span className="ghost__drop">
                <SquareArrowOutUpRight size={13} aria-hidden="true" />
                <span>{t('tabs.dropWindow')}</span>
              </span>
            </div>,
            document.body,
          )
        : null}
    </nav>
  );
}
