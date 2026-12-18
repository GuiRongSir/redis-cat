import { Dropdown, Tabs } from 'antd';
import {
  Activity,
  BellRing,
  Bookmark,
  Copy,
  Database,
  EllipsisVertical,
  MoveHorizontal,
  PanelTop,
  Plus,
  PowerOff,
  Radar,
  Radio,
  RotateCw,
  ScanLine,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  SquareArrowOutDownLeft,
  SquareArrowOutUpRight,
  TerminalSquare,
  Timer,
  Waypoints,
  X,
} from 'lucide-react';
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

import type { ConnectionMode } from '../lib/types';
import { useUiStore } from '../store/ui';
import type { TabView } from '../store/workspace';
import { MenuDivider } from './FilterMenu';
import { TabContextMenu, useContextMenu, type ContextMenuItem } from './TabContextMenu';
import { TabHint, useTabHint } from './TabHint';
import { markerStyle } from './ui';

/** Where a carried tab would land: which seat it would take, and on which side. */
interface DropPlace {
  id: TabView;
  after: boolean;
}

/** How far past the bar's edge a release still counts as being on it. */
const STRIP_SLACK = 12;

/** A seat's own numbers, read when a carry begins: a transform never moves a box
 *  in layout, so these stay the row's measurements for the whole carry. */
interface Seat {
  id: TabView;
  left: number;
  width: number;
}

/** A press on a tab, which becomes a drag once the pointer has travelled. */
interface DragStart {
  id: TabView;
  x: number;
  y: number;
  pointerId: number;
  /** Where on the tab the pointer took hold, so the ghost keeps that grip. */
  dx: number;
  dy: number;
  width: number;
}

interface SubTabBarProps {
  view: TabView;
  /** Whether this connection's session is live. Idle connections show only
   *  info; the session-only sub-pages appear once a session exists. */
  live: boolean;
  /** What kind of server this is. The cluster and sentinel pages are offered on
   *  a connection of that mode and nowhere else, since neither has anything to
   *  report about the other. */
  mode: ConnectionMode;
  /** The pages this connection keeps on the strip, in strip order. */
  strip: TabView[];
  onSelect: (view: TabView) => void;
  /** Bring a page to the front, putting it on the strip if it is not there. */
  onOpen: (view: TabView) => void;
  /** Take a page off the strip. */
  onCloseView: (view: TabView) => void;
  /** Take every page but this one off the strip. */
  onCloseOthers: (view: TabView) => void;
  /** Move a page so it lands at `toIndex` in the strip. */
  onReorder: (view: TabView, toIndex: number) => void;
  /** Move a page out of the strip into a window of its own. */
  onDetachView: (view: TabView) => void;
  /** Reload whichever sub-page is currently active. */
  onRefresh: () => void;
  /** Copy this connection as a link, for a chat or another machine to import. */
  onCopy: () => void;
  /** Open this connection's settings. */
  onEdit: () => void;
  /**
   * The connection this strip belongs to, held at the strip's right end. The
   * session strip carries the name and the live dot when there is a choice
   * between connections; with a single one open it is hidden, so the name moves
   * here rather than disappearing. `null` leaves it out.
   */
  connectionName: string | null;
  /**
   * The colour that connection was marked with. With a single connection open
   * this badge is the only place the name is written, so it carries the mark
   * the session strip would have shown on its tab.
   */
  connectionColor: string | null;
  /**
   * Drop the connection the name names, exactly as the session strip's ✕ did:
   * a live session is disconnected first, and the idle tab it leaves behind then
   * closes. The strip itself no longer carries that ✕ — this menu does.
   */
  onCloseConnection: () => void;
  /**
   * Where this session lives: the strip, or a window of its own. The control
   * sits beside the menu and points the way it would go — out to a window, or
   * back onto the strip. `null` leaves it out.
   */
  windowAction: { kind: 'detach' | 'return'; run: () => void } | null;
}

// info leads because an idle connection lands there; the rest need a live
// session and are hidden until one exists. The server pages (slowlog / acl)
// trail the primary keys/console tabs; the client list is a tab of the status
// page, not a page of its own. The order is also the menu's, so a page is found
// where it has always sat whether it is on the strip or not.
const VIEWS: {
  id: TabView;
  icon: typeof Activity;
  session: boolean;
  /** Offered only on a connection of one of these modes. */
  only?: ConnectionMode[];
}[] = [
  { id: 'info', icon: Server, session: false },
  { id: 'status', icon: Activity, session: true },
  { id: 'keys', icon: Database, session: true },
  { id: 'console', icon: TerminalSquare, session: true },
  { id: 'pubsub', icon: Radio, session: true },
  { id: 'notify', icon: BellRing, session: true },
  { id: 'monitor', icon: ScanLine, session: true },
  { id: 'slowlog', icon: Timer, session: true },
  { id: 'acl', icon: ShieldCheck, session: true, only: ['standalone', 'sentinel'] },
  { id: 'cluster', icon: Waypoints, session: true, only: ['cluster'] },
  { id: 'sentinel', icon: Radar, session: true, only: ['sentinel'] },
];

/**
 * Second-level tab strip inside a connection tab. Only the pages the reader has
 * put on the strip are drawn; every page the connection can show but is not
 * showing waits in the menu at the strip's right end, where the connection's
 * own actions (refresh, copy the name, settings, disconnect) live. Each
 * connection keeps its own strip and the page it was left on across launches.
 *
 * The strip stays a bar of equal tabs: a page in front cannot be taken off, so
 * there is always at least one, and a page a session cannot show is hidden
 * rather than removed from the strip the reader set. A page leaves the strip
 * through its own ✕, which is why the menu only lists the pages that are not
 * already in the bar. A page can be carried sideways — the tab lifts off the
 * bar and follows the pointer while the seat it would take is marked — and the
 * strip keeps the order it was dropped in; it is the same preference the menu
 * manages.
 *
 * antd's Tabs is used as the bar only: the panes live in the module page below,
 * so no item carries content and the strip is a pure switcher. Right-clicking
 * any session page — whether it is the one in front or not — offers that page's
 * own commands at the cursor: a reload when it is showing, and a window of its
 * own when it can leave the strip.
 *
 * The strip is also the window's title bar in practice, so it is a "deep" drag
 * region: the gaps between tabs, and the empty track after them, move the
 * window. A tab itself is a control and keeps its click.
 */
export function SubTabBar({
  view,
  live,
  mode,
  strip,
  onSelect,
  onOpen,
  onCloseView,
  onCloseOthers,
  onReorder,
  onDetachView,
  onRefresh,
  onCopy,
  onEdit,
  connectionName,
  connectionColor,
  onCloseConnection,
  windowAction,
}: SubTabBarProps) {
  const { t } = useTranslation();
  // Two ways to cut the same pages; the pill is the reader's choice, so the
  // ink-bar cut stays the shape a fresh install opens with.
  const pill = useUiStore((state) => state.tabStyle) === 'pill';
  const windowLabel = windowAction
    ? t(windowAction.kind === 'detach' ? 'menu.openInWindow' : 'window.returnToTabs')
    : '';
  const menu = useContextMenu();
  const hint = useTabHint();
  const [open, setOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  // The page whose context menu is open. A right-click lands on the tab under
  // the pointer, which need not be the one in front, so the menu's commands
  // read this instead of `view`.
  const [menuView, setMenuView] = useState<TabView>(view);
  // The tab lifted off the bar, and the seat it would land in. Both stay empty
  // until the pointer has travelled: a press that stays put is still a click on
  // the label, and lifting the tab for it would be a lie.
  const [dragId, setDragId] = useState<TabView | null>(null);
  // Whether the tab in hand has left the bar, and would go on to a window.
  const [off, setOff] = useState(false);
  const dragRef = useRef<DragStart | null>(null);
  const dropRef = useRef<DropPlace | null>(null);
  /** The bar's bounds, read once when a carry begins. */
  const barRef = useRef<DOMRect | null>(null);
  /** The row of seats, read at the same moment: the drop is measured against
   *  these, since the row slides under the pointer as the carry goes. */
  const seatsRef = useRef<Seat[]>([]);
  const bandRef = useRef<DOMRect | null>(null);
  // A drag ends in a click; the click must not also switch the page.
  const movedRef = useRef(false);
  const shellRef = useRef<HTMLElement>(null);
  // The label that follows the pointer. It is moved by its own style rather
  // than by state, so carrying a tab does not re-render the bar on every pixel.
  const ghostRef = useRef<HTMLDivElement>(null);
  const ghostPos = useRef({ x: 0, y: 0 });

  // A drag that ends anywhere but on the tab itself still has to give the page
  // its text back.
  useEffect(() => () => document.body.classList.remove('sub-tabs-dragging'), []);

  // Idle connections have nothing to show on the session pages, so those tabs
  // are hidden outright rather than greyed out — only info remains reachable.
  // A mode's own page (topology on a cluster, the watched master on a sentinel)
  // would have nothing to read on any other mode, so it is hidden the same way.
  // ACL accounts are per node, so a cluster has no single list to edit and the
  // page is hidden there too.
  const visible = (live ? VIEWS : VIEWS.filter((entry) => !entry.session)).filter(
    (entry) => !entry.only || entry.only.includes(mode),
  );

  // The bar follows the strip's own order, so a page dropped somewhere new stays
  // there — the strip is the one record of the order, the menu manages its
  // contents. A page the session cannot show is skipped, and the page in front is
  // always drawn, even if a stored strip no longer names it, so the bar never
  // empties.
  const shown = strip.flatMap((id) => visible.filter((entry) => entry.id === id));
  const front = visible.find((entry) => entry.id === view);
  if (front && !shown.includes(front)) {
    shown.push(front);
  }

  // A page already in the bar is not listed again: the menu only holds the
  // pages that are still waiting to be opened.
  const waiting = visible.filter((entry) => entry.id !== view && !strip.includes(entry.id));

  // The page in front can be closed too, but only onto another page: taking the
  // last one off would leave the bar empty, so both commands are offered only
  // when one of them has something to take away — the way the pages group lists
  // only the pages still waiting.
  const canCloseCurrent = shown.length > 1;
  const canCloseOthers = strip.some((entry) => entry !== view);
  // Moving a page out needs the same neighbour to land on as closing it does.
  // The connection's own page stays where it is: it is the connection itself,
  // and the shells that carry the strip are what edit it.
  const canDetachView = canCloseCurrent && view !== 'info';

  /** A page's ✕ is live everywhere but in front: the front page is taken off
   *  onto a neighbour, so it needs one to land on — the last page on the bar
   *  keeps its ✕'s seat but not its ✕. */
  const closable = (id: TabView) => id !== view || canCloseCurrent;

  /** Close the page in front and land on its neighbour in the bar. */
  const closeCurrent = useCallback(() => {
    const index = shown.findIndex((entry) => entry.id === view);
    const next = shown[index + 1]?.id ?? shown[index - 1]?.id;
    if (!next) {
      return;
    }
    onCloseView(view);
    onSelect(next);
  }, [view, shown, onCloseView, onSelect]);

  /**
   * Whether a release here is far enough from the bar to mean "off it". The
   * whole band answers, not just the nav: the connection's name and menu sit at
   * its right end, and letting go over them is not a trip to a window.
   */
  function fellOut(x: number, y: number): boolean {
    const rect = barRef.current;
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

  /** A page can leave only where another one stays behind, and never info. */
  function canLeave(id: TabView): boolean {
    return id !== 'info' && shown.length > 1;
  }

  // Read here rather than inside the memo, so a close that leaves too few pages
  // behind rebuilds the list instead of keeping a stale command.
  const menuCanLeave = canLeave(menuView);

  const items: ContextMenuItem[] = useMemo(
    () => [
      // A refresh reads the page in front, so it is offered only on that tab:
      // a page waiting behind has nothing on screen to reload.
      ...(menuView === view
        ? [
            {
              key: 'refresh',
              label: t('subTabs.refresh'),
              icon: <RotateCw size={13} aria-hidden="true" />,
              run: onRefresh,
            },
          ]
        : []),
      // Closing takes the page the menu was opened on, whether it is the one in
      // front or not: the front page hands the view to a neighbour on its way
      // out, a page behind it leaves the view where it is.
      ...(canCloseCurrent
        ? [
            {
              key: 'close',
              label: t('subTabs.closeCurrent'),
              icon: <X size={13} aria-hidden="true" />,
              run: menuView === view ? closeCurrent : () => onCloseView(menuView),
            },
          ]
        : []),
      // Any page that can leave the strip can leave it from here too, whether
      // it is the one in front or not.
      ...(menuCanLeave
        ? [
            {
              key: 'openInWindow',
              label: t('subTabs.openInWindow'),
              icon: <SquareArrowOutUpRight size={13} aria-hidden="true" />,
              run: () => onDetachView(menuView),
            },
          ]
        : []),
      {
        // Not a command: a drag has no button to hover, so the menu is the one
        // place the strip can say how its order is changed.
        key: 'drag-hint',
        label: t('subTabs.dragHint'),
        icon: <MoveHorizontal size={13} aria-hidden="true" />,
        hint: true,
        run: () => {},
      },
    ],
    [
      t,
      menuView,
      view,
      canCloseCurrent,
      menuCanLeave,
      onRefresh,
      onDetachView,
      closeCurrent,
      onCloseView,
    ],
  );

  /**
   * The seat the pointer is choosing, or nothing when it has left the band. The
   * bar is read as one row of seats: the pointer's half of the seat it is over
   * picks the side, the empty track after the last tab means the end, and its
   * own seat means no move at all. Leaving the band drops nothing — the tab
   * goes back where it was, exactly as a connection does outside every folder.
   *
   * The seats are the ones read when the carry began: the row slides under the
   * pointer as it goes, and a live measurement would end up chasing itself.
   */
  function dropAt(x: number, y: number, carried: TabView): DropPlace | null {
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
    // The nearest seat rather than the one under the pointer: the gaps between
    // two tabs are a few pixels wide, and a pointer resting in one still points
    // at a side. This also carries the empty track past the last tab.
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

  /** The seats as they stand, taken from the tabs themselves rather than their
   *  labels: the gap and the padding belong to the seat, and the row that opens
   *  has to be measured in the same units. */
  function readSeats(nav: HTMLElement): Seat[] {
    return Array.from(nav.querySelectorAll<HTMLElement>('.ant-tabs-tab')).flatMap((tab) => {
      const id = tab.querySelector<HTMLElement>('[data-view-id]')?.dataset.viewId;
      if (!id) {
        return [];
      }
      const rect = tab.getBoundingClientRect();
      return [{ id: id as TabView, left: rect.left, width: rect.width }];
    });
  }

  /** Write the slide onto the seats. A transform is used rather than a reorder,
   *  so the pointer keeps the tab it took hold of and nothing in the layout moves
   *  until the drop is committed. */
  function applyShift(moved: Map<TabView, number>, carried: TabView): void {
    const root = shellRef.current;
    if (!root) {
      return;
    }
    root.querySelectorAll<HTMLElement>('.ant-tabs-tab').forEach((tab) => {
      const id = tab.querySelector<HTMLElement>('[data-view-id]')?.dataset.viewId;
      const dx = id ? (moved.get(id as TabView) ?? 0) : 0;
      tab.style.transform = dx ? `translate3d(${dx}px, 0, 0)` : '';
      // The carried tab's box moves into the gap it opened but is not drawn: the
      // label under the pointer is the ghost, and a second seat standing in the
      // slot would say the tab had already landed.
      tab.style.opacity = id === carried ? '0' : '';
    });
  }

  /** Send every seat home. The strip is re-ordered in the same frame, so the
   *  reset must not be eased: an eased one would read as the tab flying back to
   *  its old seat and returning. */
  function clearShift(): void {
    const root = shellRef.current;
    if (!root) {
      return;
    }
    root.querySelectorAll<HTMLElement>('.ant-tabs-tab').forEach((tab) => {
      if (!tab.style.transform && !tab.style.opacity) {
        return;
      }
      tab.style.transition = 'none';
      tab.style.transform = '';
      tab.style.opacity = '';
      // Hand the seat its easing back once this frame is over.
      requestAnimationFrame(() => {
        tab.style.transition = '';
      });
    });
  }

  /**
   * Open the seat the carried tab is choosing: the seats on the way slide over by
   * one, and the carried tab's own box moves into the gap they opened — it is
   * drawn as a ghost under the pointer, so its box is left undrawn and the gap
   * reads as the slot the tab would land in.
   *
   * A carry that lands back in its own seat opens nothing, and its tab stays
   * there, dimmed.
   */
  function makeRoom(carried: TabView, place: DropPlace): void {
    const seats = seatsRef.current;
    const from = seats.findIndex((seat) => seat.id === carried);
    const target = seats.findIndex((seat) => seat.id === place.id);
    if (from === -1 || target === -1) {
      return;
    }
    // The index in the strip with the carried tab already taken out — the same
    // arithmetic the drop itself does.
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
    const moved = new Map<TabView, number>();
    for (const id of order) {
      moved.set(id, left - (home.get(id) ?? 0));
      left += (width.get(id) ?? 0) + gap;
    }
    applyShift(moved, carried);
  }

  /**
   * Land the tab where the pointer chose. The store takes the index in the strip
   * with the tab already taken out, so every seat after it shifts by one.
   */
  function commitDrop(id: TabView, place: DropPlace) {
    const from = shown.findIndex((entry) => entry.id === id);
    const target = shown.findIndex((entry) => entry.id === place.id);
    if (from === -1 || target === -1) {
      return;
    }
    let to = place.after ? target + 1 : target;
    if (from < to) {
      to -= 1;
    }
    onReorder(id, to);
  }

  function beginDrag(event: ReactPointerEvent<HTMLSpanElement>, id: TabView) {
    if (event.button !== 0) {
      return;
    }
    hint.close();
    movedRef.current = false;
    dropRef.current = null;
    setOff(false);
    const shell = shellRef.current;
    barRef.current = shell?.getBoundingClientRect() ?? null;
    const nav = shell?.querySelector<HTMLElement>('.ant-tabs-nav') ?? null;
    bandRef.current = nav?.getBoundingClientRect() ?? null;
    seatsRef.current = nav ? readSeats(nav) : [];
    clearShift();
    const rect = event.currentTarget.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    ghostPos.current = { x: rect.left, y: rect.top };
    dragRef.current = {
      id,
      x,
      y,
      pointerId: event.pointerId,
      dx: x - rect.left,
      dy: y - rect.top,
      width: rect.width,
    };
    // The pointer stays with the tab it started on, so the drag survives the
    // trips across the bar even though the tab itself never leaves its seat.
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleDrag(event: ReactPointerEvent<HTMLSpanElement>) {
    const start = dragRef.current;
    if (!start) {
      return;
    }
    if (!movedRef.current) {
      // A press only becomes a drag once it has travelled; below that it is a
      // click on the label, and lifting the tab for it would be a lie.
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 4) {
        return;
      }
      movedRef.current = true;
      // Nothing the pointer rubs across may be painted as a selection.
      document.body.classList.add('sub-tabs-dragging');
      setDragId(start.id);
      hint.close();
    }
    const left = event.clientX - start.dx;
    const top = event.clientY - start.dy;
    ghostPos.current = { x: left, y: top };
    if (ghostRef.current) {
      ghostRef.current.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    }
    const place = dropAt(event.clientX, event.clientY, start.id);
    const was = dropRef.current;
    // Outside the bar the tab is not looking for a seat any more: it is on its
    // way out to a window of its own.
    setOff(canLeave(start.id) && fellOut(event.clientX, event.clientY));
    if (place?.id === was?.id && place?.after === was?.after) {
      return;
    }
    dropRef.current = place;
    // The row opens where the tab would land; back over its own seat it closes
    // again, and the tab waits there, dimmed, for the pointer to choose.
    if (place) {
      makeRoom(start.id, place);
    } else {
      clearShift();
    }
  }

  function endDrag(event: ReactPointerEvent<HTMLSpanElement>) {
    const start = dragRef.current;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const place = dropRef.current;
    dropRef.current = null;
    document.body.classList.remove('sub-tabs-dragging');
    // The seats go home before the strip is re-ordered under them, so the row
    // the pointer has already drawn is the row it lands on.
    clearShift();
    setDragId(null);
    setOff(false);
    if (!start || !movedRef.current) {
      return;
    }
    if (place) {
      commitDrop(start.id, place);
    } else if (fellOut(event.clientX, event.clientY) && canLeave(start.id)) {
      // A page let go away from the bar leaves it for a window of its own.
      onDetachView(start.id);
    }
  }

  /** A drag the system takes away is dropped where it was, not torn off. */
  function cancelDrag(event: ReactPointerEvent<HTMLSpanElement>) {
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dropRef.current = null;
    document.body.classList.remove('sub-tabs-dragging');
    clearShift();
    setDragId(null);
    setOff(false);
  }

  /** The label that leaves the bar with the pointer, drawn over everything. */
  function renderGhost() {
    const carried = dragId ? visible.find((entry) => entry.id === dragId) : undefined;
    if (!carried) {
      return null;
    }
    const Icon = carried.icon;
    const { x, y } = ghostPos.current;
    return createPortal(
      <div
        ref={ghostRef}
        className="sub-tabs__ghost"
        style={{ minWidth: dragRef.current?.width, transform: `translate3d(${x}px, ${y}px, 0)` }}
        aria-hidden="true"
      >
        <Icon size={13} />
        <span>{t(`subTabs.${carried.id}`)}</span>
        {/* Past the bar's edge the pill stops naming the page and starts
            promising what the release would do: a window of its own. */}
        {off ? (
          <span className="ghost__drop">
            <SquareArrowOutUpRight size={13} aria-hidden="true" />
            <span>{t('tabs.dropWindow')}</span>
          </span>
        ) : null}
      </div>,
      document.body,
    );
  }

  const menuBody = (
    <div
      className="filter-menu sub-tabs__menu"
      role="menu"
      aria-label={t('subTabs.menu')}
      onContextMenu={(event) => event.preventDefault()}
    >
      {/* Two groups, each with a name: the pages this connection can still put
          on the strip, then the commands on its pages and on the connection
          itself. The name is what parts them, so neither needs a surface of its
          own. */}
      {waiting.length > 0 ? (
        <div className="sub-tabs__menu-group">
          <div className="sub-tabs__menu-head">
            <PanelTop size={11} aria-hidden="true" />
            <span>{t('subTabs.pagesGroup')}</span>
            <span className="sub-tabs__menu-count">{waiting.length}</span>
          </div>
          {waiting.map(({ id, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="menuitem"
              className="filter-menu__item"
              onClick={() => {
                onOpen(id);
                setOpen(false);
              }}
            >
              <span className="filter-menu__icon" aria-hidden="true">
                <Icon size={13} />
              </span>
              <span className="filter-menu__name">{t(`subTabs.${id}`)}</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="sub-tabs__menu-group">
        <div className="sub-tabs__menu-head">
          <SlidersHorizontal size={11} aria-hidden="true" />
          <span>{t('subTabs.actionsGroup')}</span>
        </div>
        <button
          type="button"
          role="menuitem"
          className="filter-menu__item"
          onClick={() => {
            onRefresh();
            setOpen(false);
          }}
        >
          <span className="filter-menu__icon" aria-hidden="true">
            <RotateCw size={13} />
          </span>
          <span className="filter-menu__name">{t('subTabs.refresh')}</span>
        </button>
        {canDetachView ? (
          <button
            type="button"
            role="menuitem"
            className="filter-menu__item"
            onClick={() => {
              setOpen(false);
              onDetachView(view);
            }}
          >
            <span className="filter-menu__icon" aria-hidden="true">
              <SquareArrowOutUpRight size={13} />
            </span>
            <span className="filter-menu__name">{t('subTabs.openInWindow')}</span>
          </button>
        ) : null}
        {canCloseCurrent ? (
          <button
            type="button"
            role="menuitem"
            className="filter-menu__item"
            onClick={() => {
              closeCurrent();
              setOpen(false);
            }}
          >
            <span className="filter-menu__icon" aria-hidden="true">
              <X size={13} />
            </span>
            <span className="filter-menu__name">{t('subTabs.closeCurrent')}</span>
          </button>
        ) : null}
        {canCloseOthers ? (
          <button
            type="button"
            role="menuitem"
            className="filter-menu__item"
            onClick={() => {
              onCloseOthers(view);
              setOpen(false);
            }}
          >
            <span className="filter-menu__icon" aria-hidden="true">
              <X size={13} />
            </span>
            <span className="filter-menu__name">{t('subTabs.closeOthers')}</span>
          </button>
        ) : null}
        <button
          type="button"
          role="menuitem"
          className="filter-menu__item"
          onClick={() => {
            onCopy();
            setOpen(false);
          }}
        >
          <span className="filter-menu__icon" aria-hidden="true">
            <Copy size={13} />
          </span>
          <span className="filter-menu__name">{t('subTabs.copy')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="filter-menu__item"
          onClick={() => {
            onEdit();
            setOpen(false);
          }}
        >
          <span className="filter-menu__icon" aria-hidden="true">
            <Settings size={13} />
          </span>
          <span className="filter-menu__name">{t('subTabs.connectionSettings')}</span>
        </button>
      </div>
      <MenuDivider />
      <button
        type="button"
        role="menuitem"
        className="filter-menu__item sub-tabs__menu-danger"
        onClick={() => {
          onCloseConnection();
          setOpen(false);
        }}
      >
        <span className="filter-menu__icon" aria-hidden="true">
          {live ? <PowerOff size={13} /> : <X size={13} />}
        </span>
        <span className="filter-menu__name">
          {live ? t('menu.disconnect') : t('menu.closeTab')}
        </span>
      </button>
    </div>
  );

  // The plus that puts another page on the strip. It stands right after the last
  // tab, and only while a page is still waiting, so the strip shows at a glance
  // that there is more to open without a menu being read first.
  const addMenu = (
    <div
      className="filter-menu sub-tabs__add-menu"
      role="menu"
      aria-label={t('subTabs.pagesGroup')}
      onContextMenu={(event) => event.preventDefault()}
    >
      {waiting.map(({ id, icon: Icon }) => (
        <button
          key={id}
          type="button"
          role="menuitem"
          className="filter-menu__item"
          onClick={() => {
            setAddOpen(false);
            onOpen(id);
          }}
        >
          <span className="filter-menu__icon" aria-hidden="true">
            <Icon size={13} />
          </span>
          <span className="filter-menu__name">{t(`subTabs.${id}`)}</span>
        </button>
      ))}
    </div>
  );

  const addButton =
    waiting.length > 0 ? (
      <Dropdown
        open={addOpen}
        trigger={['click']}
        placement="bottomLeft"
        onOpenChange={setAddOpen}
        popupRender={() => addMenu}
      >
        <button
          type="button"
          // Inside the band's deep drag region; this is a control, not a handle.
          data-tauri-drag-region="false"
          className={`sub-tabs__add${addOpen ? ' sub-tabs__add--open' : ''}`}
          aria-label={t('subTabs.openPage')}
          aria-haspopup="menu"
          aria-expanded={addOpen}
          data-tooltip={t('subTabs.openPage')}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
      </Dropdown>
    ) : null;

  return (
    <nav
      ref={shellRef}
      className={`sub-tabs-shell${off ? ' sub-tabs-shell--detach' : ''}`}
      aria-label={t('subTabs.title')}
      data-tauri-drag-region="deep"
    >
      <Tabs
        className={`sub-tabs${pill ? ' sub-tabs--pill' : ''}`}
        activeKey={view}
        onChange={(key) => onSelect(key as TabView)}
        tabBarExtraContent={addButton}
        items={shown.map(({ id, icon: Icon, session }) => ({
          key: id,
          label: (
            <span
              data-view-id={id}
              // A tab moves along the strip, not across the desktop: the window's
              // deep drag region stops here.
              data-tauri-drag-region="false"
              className={`sub-tabs__item${dragId === id ? ' sub-tabs__item--dragging' : ''}`}
              // The card explains the gesture the strip cannot show, and waits
              // for the pointer to rest: passing over a tab stays quiet. It only
              // speaks where both halves of the lesson apply.
              onPointerEnter={(event) => {
                if (dragId || !canLeave(id)) {
                  return;
                }
                hint.enter(event.currentTarget.getBoundingClientRect(), t(`subTabs.${id}`));
              }}
              onPointerLeave={hint.leave}
              onPointerDown={(event) => beginDrag(event, id)}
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
                // Every session page carries the menu, not only the one in front: the
                // commands inside read the tab that was right-clicked.
                // A menu opening mid-drag would cover the bar being dragged.
                session && !dragId
                  ? (event) => {
                      event.preventDefault();
                      hint.close();
                      setMenuView(id);
                      menu.openAtPoint(event.clientX, event.clientY);
                    }
                  : undefined
              }
            >
              <Icon size={13} aria-hidden="true" />
              <span>{t(`subTabs.${id}`)}</span>
              {/* Every page carries the ✕'s seat, the one in front included — a
                  tab wider than its neighbour would make the row reshuffle every
                  time the reader switches page. The front page wears its ✕ at
                  rest rather than under the pointer: it is the page being read,
                  and taking it off lands on a neighbour. */}
              <button
                type="button"
                className={`sub-tabs__tab-close${
                  id === view && canCloseCurrent ? ' sub-tabs__tab-close--front' : ''
                }${closable(id) ? '' : ' sub-tabs__tab-close--off'}`}
                aria-label={closable(id) ? t('subTabs.takeOff') : undefined}
                aria-hidden={!closable(id)}
                tabIndex={closable(id) ? undefined : -1}
                data-tooltip={closable(id) ? t('subTabs.takeOff') : undefined}
                // The ✕ is a target of its own: pressing it must not start a drag.
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  // The tab's own click would switch to the page being closed.
                  event.stopPropagation();
                  if (id === view) {
                    if (canCloseCurrent) {
                      closeCurrent();
                    }
                  } else {
                    onCloseView(id);
                  }
                }}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ),
        }))}
      />
      {renderGhost()}
      <TabHint control={hint} />
      <TabContextMenu anchor={menu.anchor} items={items} onClose={menu.closeNow} />
      {connectionName ? (
        <span
          className={`sub-tabs__conn${connectionColor ? ' sub-tabs__conn--marked' : ''}`}
          style={markerStyle(connectionColor)}
        >
          <span className={`status-dot${live ? ' status-dot--live' : ''}`} aria-hidden="true" />
          <Bookmark size={13} aria-hidden="true" />
          <span className="sub-tabs__conn-name" title={connectionName}>
            {connectionName}
          </span>
        </span>
      ) : null}
      {windowAction ? (
        <button
          type="button"
          className="sub-tabs__act"
          aria-label={windowLabel}
          data-tooltip={windowLabel}
          onClick={windowAction.run}
        >
          {windowAction.kind === 'detach' ? (
            <SquareArrowOutUpRight size={14} aria-hidden="true" />
          ) : (
            <SquareArrowOutDownLeft size={14} aria-hidden="true" />
          )}
        </button>
      ) : null}
      <Dropdown
        open={open}
        trigger={['click']}
        placement="bottomRight"
        onOpenChange={setOpen}
        popupRender={() => menuBody}
      >
        <button
          type="button"
          className={`sub-tabs__menu-btn${open ? ' sub-tabs__menu-btn--open' : ''}`}
          aria-label={t('subTabs.menu')}
          aria-haspopup="menu"
          aria-expanded={open}
          data-tooltip={t('subTabs.menu')}
        >
          <EllipsisVertical size={15} aria-hidden="true" />
        </button>
      </Dropdown>
    </nav>
  );
}
