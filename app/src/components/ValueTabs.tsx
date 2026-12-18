import { Dropdown } from 'antd';
import { ChevronDown, SquareArrowOutUpRight, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useInspectorStore, type InspectorTab } from '../store/inspector';
import { useKeyspaceStore } from '../store/keyspace';
import { useUiStore } from '../store/ui';
import { useValueStore, valueEntryId } from '../store/value';
import { TabContextMenu, useContextMenu, type ContextMenuItem } from './TabContextMenu';
import { TabHint, useTabHint } from './TabHint';
import { UnsavedCloseDialog } from './UnsavedCloseDialog';

interface ValueTabsProps {
  connectionId: string;
  tabs: InspectorTab[];
  activeId: string | null;
  /** Move one key out into a window of its own; absent where there is nowhere
   *  further to move it. */
  onDetach?: (tab: InspectorTab) => void;
}

/** Which tabs a close gesture would take, before any question is asked. */
type CloseRequest =
  | { kind: 'one'; id: string }
  | { kind: 'others'; id: string }
  | { kind: 'all' };

/** How far past the strip's edge a release still counts as being on it. */
const STRIP_SLACK = 12;

/** A press on a tab, which becomes a carry once the pointer has travelled. */
interface DragStart {
  id: string;
  x: number;
  y: number;
  pointerId: number;
  /** Where on the tab the pointer took hold, so the ghost keeps that grip. */
  dx: number;
  dy: number;
}

/** A seat's own numbers, read when a carry begins: a transform never moves a
 *  box in layout, so these stay the row's measurements for the whole carry. */
interface Seat {
  id: string;
  left: number;
  width: number;
}

function closingIds(request: CloseRequest, tabs: InspectorTab[]): string[] {
  if (request.kind === 'all') {
    return tabs.map((tab) => tab.id);
  }
  if (request.kind === 'others') {
    return tabs.filter((tab) => tab.id !== request.id).map((tab) => tab.id);
  }
  return [request.id];
}

/**
 * The closes both menus offer, in the order they list them: the tab at hand,
 * the others, then the whole strip. One glyph serves all three — the same ×
 * the tab carries — so the rows read as one family, and both menus are built
 * from this list so their order and icons cannot drift apart again.
 */
const CLOSE_ENTRIES: Array<{ kind: CloseRequest['kind']; label: string }> = [
  { kind: 'one', label: 'value.tabs.closeCurrent' },
  { kind: 'others', label: 'value.tabs.closeOthers' },
  { kind: 'all', label: 'value.tabs.closeAll' },
];

/** Aim one close entry at a tab; `all` takes no target, the rest need one. */
function closeRequest(kind: CloseRequest['kind'], id: string | null): CloseRequest | null {
  if (kind === 'all') {
    return { kind: 'all' };
  }
  return id === null ? null : { kind, id };
}

/**
 * Strip of open key inspectors above the value panel. Tabs never wrap: the
 * strip scrolls sideways (wheel included) so a long run of keys stays one row,
 * and each tab carries its own close button. A tab can be carried sideways —
 * the tab dims where it stands, a copy rides with the hand, and the other tabs
 * slide aside to open the seat it would take until it is let go — and a tab let
 * go away from the
 * strip leaves it for a window of its own, where the caller allows that. The
 * card a resting pointer raises says what those two gestures do; once turned
 * off it stays off. Right-clicking a tab offers its closes — this one, the
 * others, the strip — and the menu at the strip's right end offers the same
 * three in the same order, for whichever tab is in front. The middle click
 * closes one tab, mirroring the connection tabs.
 */
export function ValueTabs({ connectionId, tabs, activeId, onDetach }: ValueTabsProps) {
  const { t } = useTranslation();
  const activeDb = useKeyspaceStore((state) => state.conns[connectionId]?.activeDb ?? null);
  const selectKey = useKeyspaceStore((state) => state.selectKey);
  const closeTab = useInspectorStore((state) => state.close);
  const closeOthers = useInspectorStore((state) => state.closeOthers);
  const closeAll = useInspectorStore((state) => state.closeAll);
  const move = useInspectorStore((state) => state.move);
  const unsaved = useInspectorStore((state) => state.unsaved);
  // The other cut of the strip, chosen in the settings: each key lets go of the
  // frame that opens the panel and stands on the band as a chip of its own.
  const pill = useUiStore((state) => state.valueTabStyle) === 'pill';
  const stripRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const contextMenu = useContextMenu();
  const hint = useTabHint();
  const [menuTabId, setMenuTabId] = useState<string | null>(null);
  const [openMenu, setOpenMenu] = useState(false);
  // A close that would spend a draft waits here until the reader answers.
  const [pending, setPending] = useState<CloseRequest | null>(null);

  // The tab in hand, and the strip it came from. Both stay empty until the
  // pointer has travelled: a press that stays put is still a click on the key,
  // and lifting the tab for it would be a lie. `off` says the hand has left the
  // strip, and a release there would go on to a window.
  const [dragId, setDragId] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  // The seat the hand is choosing, and whether it would land after that tab.
  // Empty while the pointer is on the carried tab itself or off the strip. The
  // seat is drawn as an opening row, so it needs no state of its own to repaint.
  const dropRef = useRef<{ id: string; after: boolean } | null>(null);
  const movedRef = useRef(false);
  const dragRef = useRef<DragStart | null>(null);
  const stripRectRef = useRef<DOMRect | null>(null);
  /** The strip and its seats, frozen while a carry is underway: the row slides
   *  under the pointer, so a live measurement would chase itself. */
  const bandRef = useRef<DOMRect | null>(null);
  const seatsRef = useRef<Seat[]>([]);
  const ghostRef = useRef<HTMLDivElement>(null);
  const ghostPos = useRef({ x: 0, y: 0 });

  // Type dots come from the loaded envelopes; joining them into one string
  // keeps the selector stable and avoids a subscription per tab.
  const types = useValueStore((state) =>
    tabs
      .map(
        (tab) =>
          state.entries[valueEntryId(connectionId, tab.db, tab.key)]?.envelope?.keyType ?? 'none',
      )
      .join('|'),
  );
  const typeList = types.split('|');

  // Keep the active tab in view when focus moves (new tab, neighbour after a
  // close, keyboard/scrollbar navigation).
  useEffect(() => {
    stripRef.current
      ?.querySelector('[data-tab-active="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId, tabs.length]);

  // A vertical wheel scrolls the strip sideways while it overflows; native
  // listeners are needed because React registers `wheel` as passive.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) {
      return;
    }
    function onWheel(event: WheelEvent) {
      // Scrolling mid-carry would move the seats out from under the frozen
      // measurements, so the strip holds still until the tab is let go.
      if (
        !strip ||
        dragRef.current ||
        event.deltaY === 0 ||
        strip.scrollWidth <= strip.clientWidth
      ) {
        return;
      }
      event.preventDefault();
      strip.scrollLeft += event.deltaY;
    }
    strip.addEventListener('wheel', onWheel, { passive: false });
    return () => strip.removeEventListener('wheel', onWheel);
  }, []);

  // A carry must not leave the page painted as a selection behind it, nor the
  // class behind if the tab is closed mid-drag.
  useEffect(() => () => document.body.classList.remove('tab-dragging'), []);

  const runClose = useCallback(
    (request: CloseRequest) => {
      if (request.kind === 'all') {
        closeAll(connectionId);
        return;
      }
      if (request.kind === 'others') {
        closeOthers(connectionId, request.id);
        return;
      }
      closeTab(connectionId, request.id);
    },
    [connectionId, closeAll, closeOthers, closeTab],
  );

  // A close gesture that would take a draft asks first; everything else still
  // happens where the reader clicked.
  const requestClose = useCallback(
    (request: CloseRequest) => {
      const dirty = closingIds(request, tabs).filter((id) => unsaved[id]);
      if (dirty.length > 0) {
        setPending(request);
        return;
      }
      runClose(request);
    },
    [tabs, unsaved, runClose],
  );

  // The names of the drafts the pending close would spend.
  const pendingNames = pending
    ? closingIds(pending, tabs)
        .filter((id) => unsaved[id])
        .map((id) => tabs.find((tab) => tab.id === id)?.key ?? '')
    : [];

  /**
   * Whether a release here is far enough from the band to mean "off it". The
   * whole band answers, not just the scrolling track: the menu at its right end
   * is part of the strip, and letting go over it is not a trip to a window.
   */
  function fellOut(x: number, y: number): boolean {
    const rect = stripRectRef.current;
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

  function beginDrag(event: ReactPointerEvent<HTMLDivElement>, id: string) {
    // Middle click closes, matching the connection tabs above.
    if (event.button === 1) {
      event.preventDefault();
      hint.close();
      requestClose({ kind: 'one', id });
      return;
    }
    if (event.button !== 0) {
      return;
    }
    hint.close();
    movedRef.current = false;
    dropRef.current = null;
    setOff(false);
    stripRectRef.current = shellRef.current?.getBoundingClientRect() ?? null;
    const strip = stripRef.current;
    bandRef.current = strip?.getBoundingClientRect() ?? null;
    seatsRef.current = strip ? readSeats(strip) : [];
    clearShift();
    const rect = event.currentTarget.getBoundingClientRect();
    ghostPos.current = { x: rect.left, y: rect.top };
    dragRef.current = {
      id,
      x: event.clientX,
      y: event.clientY,
      pointerId: event.pointerId,
      dx: event.clientX - rect.left,
      dy: event.clientY - rect.top,
    };
    // The pointer stays with the tab it started on, so the carry survives the
    // trips across the strip even though the tab itself never leaves its seat.
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  /** The seats as they stand, read from the tabs rather than their labels: the
   *  gap belongs to the seat, and the row that opens is measured in the same
   *  units. */
  function readSeats(strip: HTMLElement): Seat[] {
    return Array.from(strip.querySelectorAll<HTMLElement>('.vtab[data-tab-id]')).flatMap((tab) => {
      const id = tab.dataset.tabId;
      if (!id) {
        return [];
      }
      const rect = tab.getBoundingClientRect();
      return [{ id, left: rect.left, width: rect.width }];
    });
  }

  /** Write the slide onto the seats. A transform rather than a reorder keeps
   *  the pointer's grip and leaves layout untouched until the drop is committed. */
  function applyShift(moved: Map<string, number>, carried: string): void {
    const strip = stripRef.current;
    if (!strip) {
      return;
    }
    strip.querySelectorAll<HTMLElement>('.vtab[data-tab-id]').forEach((tab) => {
      const id = tab.dataset.tabId;
      const dx = id ? (moved.get(id) ?? 0) : 0;
      tab.style.transform = dx ? `translate3d(${dx}px, 0, 0)` : '';
      // The carried tab's box moves into the gap it opened but is not drawn:
      // the label under the pointer is the ghost, and a second seat standing in
      // the slot would say the tab had already landed.
      tab.style.opacity = id === carried ? '0' : '';
    });
  }

  /** Send every seat home without easing: the strip is reordered in the same
   *  frame, and an eased reset would read as the tab flying back and returning. */
  function clearShift(): void {
    const strip = stripRef.current;
    if (!strip) {
      return;
    }
    strip.querySelectorAll<HTMLElement>('.vtab[data-tab-id]').forEach((tab) => {
      if (!tab.style.transform && !tab.style.opacity) {
        return;
      }
      tab.style.transition = 'none';
      tab.style.transform = '';
      tab.style.opacity = '';
      requestAnimationFrame(() => {
        tab.style.transition = '';
      });
    });
  }

  /** Open the seat the carried tab is choosing: the tabs on the way slide over
   *  by one, and the carried tab's box moves into the gap they opened. */
  function makeRoom(carried: string, place: { id: string; after: boolean }): void {
    const seats = seatsRef.current;
    const from = seats.findIndex((seat) => seat.id === carried);
    const target = seats.findIndex((seat) => seat.id === place.id);
    if (from === -1 || target === -1) {
      return;
    }
    // The index in the strip with the carried tab already taken out — the same
    // arithmetic `seatIndex` uses for the drop.
    let to = place.after ? target + 1 : target;
    if (from < to) {
      to -= 1;
    }
    if (to === from) {
      clearShift();
      return;
    }
    const order = seats.map((seat) => seat.id).filter((id) => id !== carried);
    order.splice(to, 0, carried);
    // The gap is read off two seats rather than assumed: the pill cut spaces
    // them wider than the block cut does.
    const gap = seats.length > 1 ? seats[1].left - (seats[0].left + seats[0].width) : 0;
    const home = new Map(seats.map((seat) => [seat.id, seat.left]));
    const width = new Map(seats.map((seat) => [seat.id, seat.width]));
    let left = seats[0].left;
    const moved = new Map<string, number>();
    for (const id of order) {
      moved.set(id, left - (home.get(id) ?? 0));
      left += (width.get(id) ?? 0) + gap;
    }
    applyShift(moved, carried);
  }

  /**
   * The seat the pointer is choosing, measured against the seats frozen when
   * the carry began. The nearest seat wins: the gaps are a few pixels wide, and
   * a pointer resting in one still points at a side. Its own seat is no seat at
   * all, and so is anywhere off the strip.
   */
  function dropAt(x: number, y: number, carried: string) {
    const band = bandRef.current;
    const seats = seatsRef.current;
    if (!band || seats.length === 0) {
      return null;
    }
    if (x < band.left || x > band.right || y < band.top - 20 || y > band.bottom + 20) {
      return null;
    }
    const home = seats.find((seat) => seat.id === carried);
    if (home && x >= home.left && x <= home.left + home.width) {
      return null;
    }
    const others = seats.filter((seat) => seat.id !== carried);
    if (others.length === 0) {
      return null;
    }
    let nearest = others[0];
    let closest = Math.abs(x - (nearest.left + nearest.width / 2));
    for (const seat of others.slice(1)) {
      const distance = Math.abs(x - (seat.left + seat.width / 2));
      if (distance < closest) {
        closest = distance;
        nearest = seat;
      }
    }
    return { id: nearest.id, after: x > nearest.left + nearest.width / 2 };
  }

  /**
   * Where that seat is in the store's reading of a move: the index among the
   * tabs that stay, with the carried one already lifted out of the row.
   */
  function seatIndex(place: { id: string; after: boolean }, carried: string): number | null {
    const from = tabs.findIndex((tab) => tab.id === carried);
    const over = tabs.findIndex((tab) => tab.id === place.id);
    if (from === -1 || over === -1) {
      return null;
    }
    return place.after ? (over > from ? over : over + 1) : over > from ? over - 1 : over;
  }

  function handleDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const start = dragRef.current;
    if (!start) {
      return;
    }
    if (!movedRef.current) {
      // A press only becomes a carry once it has travelled; below that it is a
      // click on the key, and lifting the tab for it would be a lie.
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) {
        return;
      }
      movedRef.current = true;
      // Nothing the pointer rubs across may be painted as a selection.
      document.body.classList.add('tab-dragging');
      setDragId(start.id);
      hint.close();
    }
    // Only a key the caller can move to a window says it is about to leave.
    const leaving = Boolean(onDetach) && fellOut(event.clientX, event.clientY);
    setOff(leaving);
    // Off the strip there is nowhere to land, so the caret goes away with the
    // card and the strip's own outline takes over.
    const place = leaving ? null : dropAt(event.clientX, event.clientY, start.id);
    const was = dropRef.current;
    if (place?.id !== was?.id || place?.after !== was?.after) {
      dropRef.current = place;
      // The row opens where the tab would land; back over its own seat it
      // closes again, and the tab waits there, dimmed, for a new choice.
      if (place) {
        makeRoom(start.id, place);
      } else {
        clearShift();
      }
    }
    // The ghost is moved by hand on every frame: a state update per pixel would
    // re-render the whole strip under the pointer.
    const left = event.clientX - start.dx;
    const top = event.clientY - start.dy;
    ghostPos.current = { x: left, y: top };
    if (ghostRef.current) {
      ghostRef.current.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    }
  }

  function endDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const start = dragRef.current;
    const place = dropRef.current;
    dragRef.current = null;
    dropRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    // The seats go home before the strip is reordered under them, so the row
    // the pointer has already drawn is the row it lands on.
    clearShift();
    setDragId(null);
    setOff(false);
    document.body.classList.remove('tab-dragging');
    if (!start || !movedRef.current) {
      movedRef.current = false;
      return;
    }
    // The click that follows the release belongs to the carry, not the key.
    window.setTimeout(() => {
      movedRef.current = false;
    }, 0);
    if (place) {
      const seat = seatIndex(place, start.id);
      if (seat !== null) {
        move(connectionId, start.id, seat);
      }
      return;
    }
    const tab = tabs.find((entry) => entry.id === start.id);
    if (tab && onDetach && fellOut(event.clientX, event.clientY)) {
      // A key let go away from the strip leaves it for a window of its own.
      onDetach(tab);
    }
  }

  /** A drag the system takes away is dropped where it was, not torn off. */
  function cancelDrag(event: ReactPointerEvent<HTMLDivElement>) {
    dragRef.current = null;
    dropRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    movedRef.current = false;
    clearShift();
    setDragId(null);
    setOff(false);
    document.body.classList.remove('tab-dragging');
  }

  const items: ContextMenuItem[] = useMemo(() => {
    const list: ContextMenuItem[] = [];
    if (onDetach) {
      list.push({
        key: 'detach',
        label: t('value.openInWindow'),
        icon: <SquareArrowOutUpRight size={13} aria-hidden="true" />,
        run: () => {
          const tab = tabs.find((entry) => entry.id === menuTabId);
          if (tab) {
            onDetach(tab);
          }
        },
      });
    }
    // The closes follow the shared order, aimed at the tab under the pointer.
    for (const entry of CLOSE_ENTRIES) {
      const request = closeRequest(entry.kind, menuTabId);
      if (!request) {
        continue;
      }
      list.push({
        key: entry.kind,
        label: t(entry.label),
        icon: <X size={13} aria-hidden="true" />,
        run: () => requestClose(request),
      });
    }
    return list;
  }, [t, menuTabId, requestClose, onDetach, tabs]);

  // A lone key needs no strip: the tab would only repeat the name the panel
  // head is already showing, and a strip of one reads as chrome. The panel's
  // corner close tab takes over from the tab's own × then (see ValuePanel).
  if (tabs.length <= 1) {
    return null;
  }

  // What the hand carries: the key's name, and the window it is headed for once
  // it has left the strip.
  const carried = dragId ? (tabs.find((tab) => tab.id === dragId) ?? null) : null;

  // The strip's own menu: the same three closes in the same order, aimed at
  // the tab in front. It is one menu for the strip rather than one per tab, so
  // a long run of keys does not put the same three commands behind every seat.
  const closeMenu = (
    <div
      className="filter-menu value-tabs__menu"
      role="menu"
      aria-label={t('value.tabs.menu')}
      onContextMenu={(event) => event.preventDefault()}
    >
      {CLOSE_ENTRIES.map((entry) => {
        const request = closeRequest(entry.kind, activeId);
        return request === null ? null : (
          <button
            key={entry.kind}
            type="button"
            role="menuitem"
            className="filter-menu__item"
            onClick={() => {
              setOpenMenu(false);
              requestClose(request);
            }}
          >
            <span className="filter-menu__icon" aria-hidden="true">
              <X size={13} />
            </span>
            <span className="filter-menu__name">{t(entry.label)}</span>
          </button>
        );
      })}
    </div>
  );

  return (
    <div ref={shellRef} className={`vtabs-shell${off ? ' vtabs-shell--detach' : ''}`}>
      <div
        className={`vtabs${pill ? ' vtabs--pill' : ''}`}
        ref={stripRef}
        role="tablist"
        aria-label={t('value.tabs.label')}
      >
        {tabs.map((tab, index) => {
          const active = tab.id === activeId;
          const type = typeList[index] ?? 'none';
          return (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              data-tab-active={active ? 'true' : undefined}
              className={`vtab${active ? ' vtab--active' : ''}${
                dragId === tab.id ? ' vtab--dragging' : ''
              }`}
              // The card explains the gesture the strip cannot show, and waits
              // for the pointer to rest: passing over a tab stays quiet. A strip
              // with nowhere to detach to has only the drag to teach.
              onPointerEnter={(event) => {
                if (dragId || !onDetach) {
                  return;
                }
                hint.enter(event.currentTarget.getBoundingClientRect(), tab.key);
              }}
              onPointerLeave={hint.leave}
              onPointerDown={(event) => beginDrag(event, tab.id)}
              onPointerMove={handleDrag}
              onPointerUp={endDrag}
              onPointerCancel={cancelDrag}
              onClickCapture={(event) => {
                // A completed carry should not also pick the key under the hand.
                if (movedRef.current) {
                  event.stopPropagation();
                  event.preventDefault();
                }
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                hint.close();
                setMenuTabId(tab.id);
                contextMenu.openAtPoint(event.clientX, event.clientY);
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                className="vtab__button"
                onClick={() => selectKey(connectionId, tab.db, tab.key)}
              >
                <span className={`vtab__dot vtab__dot--${type}`} aria-hidden="true" />
                {/* The database only shows when the tab is not in the db being
                    browsed, so the common case stays a bare key name. */}
                {tab.db !== activeDb ? (
                  <span className="vtab__db mono">db{tab.db}</span>
                ) : null}
                <span className="vtab__name">{tab.key}</span>
              </button>
              <button
                type="button"
                className="vtab__close"
                aria-label={t('value.tabs.close', { name: tab.key })}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => requestClose({ kind: 'one', id: tab.id })}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
      <Dropdown
        open={openMenu}
        trigger={['click']}
        placement="bottomRight"
        onOpenChange={setOpenMenu}
        popupRender={() => closeMenu}
      >
        <button
          type="button"
          className={`vtabs__menu${openMenu ? ' vtabs__menu--open' : ''}`}
          aria-label={t('value.tabs.menu')}
          aria-haspopup="menu"
          aria-expanded={openMenu}
          data-tooltip={t('value.tabs.menu')}
        >
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      </Dropdown>
      <TabHint control={hint} />
      <TabContextMenu
        anchor={contextMenu.anchor}
        items={items}
        onClose={() => {
          contextMenu.closeNow();
          setMenuTabId(null);
        }}
      />
      <UnsavedCloseDialog
        open={pending !== null && pendingNames.length > 0}
        message={
          pendingNames.length > 1
            ? t('value.unsavedBodyMany', { count: pendingNames.length })
            : t('value.unsavedBody', { name: pendingNames[0] ?? '' })
        }
        onCancel={() => setPending(null)}
        onConfirm={() => {
          const request = pending;
          setPending(null);
          if (request) {
            runClose(request);
          }
        }}
      />
      {carried
        ? createPortal(
            <div
              ref={ghostRef}
              className="drag-preview drag-preview--tab"
              style={{
                transform: `translate3d(${ghostPos.current.x}px, ${ghostPos.current.y}px, 0)`,
              }}
            >
              <span className="vtab__name">{carried.key}</span>
              {/* Off the strip the pill is no longer an address but an offer:
                  the key would leave for a window of its own. */}
              {off ? (
                <span className="ghost__drop">
                  <SquareArrowOutUpRight size={13} aria-hidden="true" />
                  <span>{t('tabs.dropWindow')}</span>
                </span>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}