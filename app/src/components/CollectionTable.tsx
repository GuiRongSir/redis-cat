import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type Row,
  type SortingState,
} from '@tanstack/react-table';
import {
  Fragment,
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
} from 'react';
import { Checkbox } from 'antd';
import { useTranslation } from 'react-i18next';

import { absoluteIndex, rowsToPaint, stepRowIndex } from '../lib/tableWindow';
import { useVirtualRows } from '../lib/useVirtualRows';

export interface TableColumn<T> {
  id: string;
  /** Header label; column headers stay lowercase in every locale. */
  header: string;
  /** Width in px of a fixed column. Omit to let the column absorb the rest. */
  size?: number;
  minSize?: number;
  /**
   * Whether the width can be dragged. Defaults to "only sized columns", which
   * is what the collection grids want; a log grid sizes nothing and still
   * wants every column draggable.
   */
  resizable?: boolean;
  /** Value the header sorts by; omit to make the column unsorted. */
  sortValue?: (row: T) => string | number;
  render: (row: T) => ReactNode;
}

interface CollectionTableProps<T> {
  rows: T[];
  columns: TableColumn<T>[];
  getRowId: (row: T) => string;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** While the next page is in flight the stale window stays readable but inert. */
  busy?: boolean;
  /** Custom content drawn when the grid has no rows. Defaults to a dash. */
  emptyState?: ReactNode;
  /**
   * Batch ticking. Giving this adds a leading checkbox column and a header
   * control that selects every row the grid can currently see.
   */
  selection?: {
    checked: string[];
    onChange: (ids: string[]) => void;
  };
  /**
   * A row that has opened a full-width strip underneath itself. The grid only
   * draws it; deciding which row is open stays with the caller.
   */
  detail?: {
    expandedId: string | null;
    render: (row: T) => ReactNode;
  };
  /**
   * Trailing per-row controls, offered to every row and never sorted. `size` is
   * the width of the column they get, defaulted to the room two icons take.
   */
  actions?: {
    render: (row: T) => ReactNode;
    size?: number;
  };
  /**
   * Sorting the backend already did: the grid shows the caret and reports the
   * next choice, but leaves the row order exactly as it arrived. A null `id`
   * means no column is sorted and the caller's own order stands.
   */
  remoteSort?: {
    id: string | null;
    desc: boolean;
    onChange: (id: string | null, desc: boolean) => void;
  };
  /**
   * The scrolling box itself, for a caller that has to hold the reader's place
   * while rows appear — a live feed adds them at one end and would otherwise
   * slide the text out from under whoever is reading the other.
   */
  bodyRef?: Ref<HTMLDivElement>;
  /**
   * The reader moving under their own hand, reported off the same box. A live
   * feed needs it to tell following apart from reading: the programmatic hop it
   * takes itself is not the reader leaving.
   */
  onBodyScroll?: () => void;
  /**
   * Draw only the rows inside the scrolling window, holding the rest open with
   * padding. A transcript can hold thousands of lines and every line is six
   * cells plus a control, so rendering all of them is what stalls the window
   * while a busy channel writes.
   *
   * Rows must be a fixed height for this (the grid's own is 27px). An opened
   * detail strip is taller than its row, which the overscan absorbs: it is an
   * occasional single row, not a shape the window has to model.
   */
  virtual?: {
    /** Fixed height of one body row, in pixels. */
    rowHeight: number;
    /** Extra rows drawn above and below the viewport. */
    overscan?: number;
    /** Keep the window at the tail instead of deriving it from scrollTop. */
    pinToEnd?: boolean;
  };
}

/** Ids of the two columns the grid adds around the caller's own. */
const SELECT_COLUMN = 'select';
const ACTIONS_COLUMN = 'actions';

/**
 * Row-model factories, built once. TanStack memoises its row model on the
 * identity of these functions, so handing it a fresh `getCoreRowModel()` on
 * every render throws that cache away, rebuilds every row object, and defeats
 * the row-level memo further down.
 */
const coreRowModel = getCoreRowModel();
const sortedRowModel = getSortedRowModel();

/**
 * Where one more click on a header goes: ascending, then descending, then back to
 * no sort of ours at all. A cycle that only had the two directions would leave no
 * way to release a column and get the order the rows arrived in back.
 */
function nextSort(
  id: string,
  sorted: false | 'asc' | 'desc',
): { id: string | null; desc: boolean } {
  if (sorted === 'asc') {
    return { id, desc: true };
  }
  if (sorted === 'desc') {
    return { id: null, desc: false };
  }
  return { id, desc: false };
}

interface BodyRowProps<T> {
  row: Row<T>;
  /**
   * The caller's id for this row. The table's own id is only a place in the
   * window while the grid is sliced, so per-row state keys off this one.
   */
  rowId: string;
  /** Whether the stripe falls on this row, counted over the whole list. */
  alt: boolean;
  selected: boolean;
  checked: boolean;
  expanded: boolean;
  /** The grid's first row takes focus while nothing at all is selected. */
  fallbackFocus: boolean;
  columnCount: number;
  rowRefs: { current: Map<string, HTMLTableRowElement> };
  detail?: CollectionTableProps<T>['detail'];
  onSelect: (id: string) => void;
  onMove: (delta: number) => void;
}

/**
 * One grid row, memoised. Selecting a row only flips `selected` on two of them;
 * without this every click rebuilt the whole body — ninety rows of cells plus
 * their inline action buttons — which is what made stepping through a
 * collection feel heavy. The row object stays referentially stable as long as
 * the caller keeps `rows` and `columns` stable, so the comparison holds.
 */
const BodyRow = memo(function BodyRow<T>({
  row,
  rowId,
  alt,
  selected,
  checked,
  expanded,
  fallbackFocus,
  columnCount,
  rowRefs,
  detail,
  onSelect,
  onMove,
}: BodyRowProps<T>) {
  return (
    <Fragment>
      <tr
        ref={(element) => {
          if (element) {
            rowRefs.current.set(row.id, element);
          } else {
            rowRefs.current.delete(row.id);
          }
        }}
        className={`ct__row${selected ? ' ct__row--active' : ''}${
          checked ? ' ct__row--checked' : ''
        }${alt ? ' ct__row--alt' : ''}`}
        tabIndex={selected || fallbackFocus ? 0 : -1}
        aria-current={selected ? 'true' : undefined}
        aria-expanded={detail ? expanded : undefined}
        onClick={() => onSelect(rowId)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onSelect(rowId);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            onMove(event.key === 'ArrowDown' ? 1 : -1);
          }
        }}
      >
        {row.getVisibleCells().map((cell) => (
          <td key={cell.id} className={`ct__td ct__td--${cell.column.id}`}>
            {flexRender(cell.column.columnDef.cell, cell.getContext())}
          </td>
        ))}
      </tr>
      {expanded && detail ? (
        <tr className="ct__detail">
          <td colSpan={columnCount}>{detail.render(row.original)}</td>
        </tr>
      ) : null}
    </Fragment>
  );
}) as <T>(props: BodyRowProps<T>) => ReactElement;

/**
 * Collection grid (list / set / zset / hash) built on TanStack Table: column
 * definitions, sorting and column sizing come from the library, while the DOM
 * stays a plain table so the inspector can style it as part of the panel.
 *
 * Fixed columns carry explicit widths (user-resizable); the trailing column has
 * none, so it fills whatever width the panel has left instead of leaving a gap.
 *
 * The same grid also serves the operation history, which brings ticking, an
 * opened detail strip, per-row actions and sorting done by SQLite.
 */
export function CollectionTable<T>({
  rows,
  columns,
  getRowId,
  selectedId,
  onSelect,
  busy = false,
  emptyState,
  selection,
  detail,
  actions,
  remoteSort,
  bodyRef,
  onBodyScroll,
  virtual,
}: CollectionTableProps<T>) {
  const { t } = useTranslation();
  const [sorting, setSorting] = useState<SortingState>([]);
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());

  // The width of the scrolling box, watched. A table that is told to be 100%
  // wide spreads whatever the columns leave over across all of them, which is
  // what made dragging one seam move the seams on either side of it: every
  // column was being resized by the browser. Measured, the grid can give each
  // column the width it was handed and keep the one fluid column at the rest.
  const [boxWidth, setBoxWidth] = useState(0);
  const watcher = useRef<ResizeObserver | null>(null);

  // The body's rows all answer to the same fixed height, which is what lets the
  // window be arithmetic instead of a measurement per row.
  const windowed = Boolean(virtual);
  const rowHeight = virtual?.rowHeight ?? 27;
  const boxRef = useRef<HTMLDivElement | null>(null);
  const { scrollRef, window: win } = useVirtualRows({
    count: rows.length,
    rowHeight,
    overscan: virtual?.overscan,
    pinToEnd: virtual?.pinToEnd,
  });

  // Virtualisation used to stop at the DOM: the table modelled every row and
  // the window only trimmed what was painted, so a hundred thousand lines cost
  // a hundred thousand row objects per frame. Slice the rows first and let the
  // table model the window alone. Sorting is the one exception — it has to
  // compare the whole list — so a sorted grid keeps the full model and trims
  // after it, exactly as before.
  const slicing = windowed && sorting.length === 0;
  const start = slicing ? win.startIndex : 0;
  const end = slicing ? win.endIndex : rows.length;
  const data = useMemo(
    () => (slicing ? rows.slice(start, end) : rows),
    [rows, slicing, start, end],
  );

  // The caller's ref and the measuring hook both need the scrolling box, and a
  // ref is either an object or a callback — so one node answers to both.
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      boxRef.current = node;
      // A grid that draws every row has nothing to measure; subscribing it to
      // scrolls would only make it re-render on each one.
      if (windowed) {
        scrollRef(node);
      }
      if (typeof bodyRef === 'function') {
        bodyRef(node);
      } else if (bodyRef) {
        (bodyRef as MutableRefObject<HTMLDivElement | null>).current = node;
      }
      watcher.current?.disconnect();
      watcher.current = null;
      if (!node) {
        return;
      }
      setBoxWidth(node.clientWidth);
      if (typeof ResizeObserver === 'undefined') {
        return;
      }
      const observer = new ResizeObserver(([entry]) => setBoxWidth(entry.contentRect.width));
      observer.observe(node);
      watcher.current = observer;
    },
    [bodyRef, scrollRef, windowed],
  );

  // The select-all tick reads the page's rows as it paints, so the columns no
  // longer have to be rebuilt every time a live feed appends a line — which was
  // once per event, and rebuilt every row model under it.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // Sizing starts from the declared widths; a column without one only gains an
  // entry once the reader drags it. Widths stay whole pixels: the drag snaps
  // them before they reach the DOM, so a hairline never shimmers between two
  // half-pixel positions.
  const [sizing, setSizing] = useState<Record<string, number>>(() =>
    Object.fromEntries(
      columns.filter((column) => column.size != null).map((column) => [column.id, column.size!]),
    ),
  );

  /**
   * The width each column is drawn at. A column with none declared absorbs an
   * equal share of what the fixed ones leave, and the table is told to be
   * exactly as wide as the sum — so the browser has no spare width left to
   * spread, and a drag only ever moves the seam it holds.
   */
  function layout(): { widths: (number | null)[]; total: number | null } {
    const headers = table.getFlatHeaders();
    const declared = headers.map(
      (header) => sizing[header.column.id] ?? header.column.columnDef.size ?? null,
    );
    if (boxWidth <= 0) {
      return { widths: declared, total: null };
    }
    // Whole pixels throughout: a fraction of one left over is the width the
    // browser would spread across every column again.
    const available = Math.floor(boxWidth);
    const fluid = declared.filter((width) => width === null).length;
    const fixed = declared.reduce<number>((sum, width) => sum + (width ?? 0), 0);
    let widths = declared;
    if (fluid > 0) {
      // A fluid column never shrinks past its own minimum: below that the table
      // grows and scrolls instead of squeezing a column down to nothing.
      const floor = headers.reduce(
        (sum, header, index) =>
          sum + (declared[index] === null ? (header.column.columnDef.minSize ?? 60) : 0),
        0,
      );
      const room = Math.max(floor, available - fixed);
      const share = Math.floor(room / fluid);
      let spare = room - share * fluid;
      widths = declared.map((width) => {
        if (width !== null) {
          return width;
        }
        const next = share + (spare > 0 ? 1 : 0);
        spare = Math.max(0, spare - 1);
        return next;
      });
    } else if (declared.length > 0 && fixed < available) {
      // Every column was given a width and they still do not fill the grid: the
      // last one takes the remainder rather than every seam moving a little.
      widths = [...declared];
      widths[widths.length - 1] = (widths[widths.length - 1] ?? 0) + (available - fixed);
    }
    const total = widths.reduce<number>((sum, width) => sum + (width ?? 0), 0);
    return { widths, total: Math.max(total, available) };
  }

  /**
   * The grip's own drag. It reads the width the column is actually drawn at
   * before the pointer moves — the library would have started from the width a
   * column was declared at, which a fluid column never had, and the seam would
   * jump the first time it was held.
   */
  function startResize(
    event: ReactPointerEvent<HTMLSpanElement>,
    id: string,
    minSize: number,
  ) {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }
    // The browser would otherwise start a text selection at the grip and drag
    // it across the rows as the pointer moves; resizing only touches the header.
    event.preventDefault();
    const cell = event.currentTarget.parentElement;
    if (!cell) {
      return;
    }
    const startX = event.clientX;
    const startWidth = cell.getBoundingClientRect().width;
    setResizing(id);
    const move = (next: PointerEvent) => {
      const width = Math.max(minSize, Math.round(startWidth + next.clientX - startX));
      setSizing((current) => (current[id] === width ? current : { ...current, [id]: width }));
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      setResizing(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
  }

  /** A double click hands the column back to its declared width. */
  function resetWidth(id: string) {
    setSizing((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  const [resizing, setResizing] = useState<string | null>(null);

  const resolveRowId = useCallback((row: T) => getRowId(row), [getRowId]);
  // A sliced model is keyed by its place in the whole list, which spares the
  // table from stringifying a caller's key for rows it is not drawing.
  const resolveSliceId = useCallback(
    (_row: T, index: number) => String(start + index),
    [start],
  );

  const tableColumns = useMemo<ColumnDef<T>[]>(() => {
    const core: ColumnDef<T>[] = columns.map((column) => ({
      id: column.id,
      header: column.header,
      size: column.size,
      minSize: column.minSize ?? 60,
      // An unsized column that gets dragged takes the width it was dropped at.
      enableResizing: column.resizable ?? column.size != null,
      enableSorting: column.sortValue != null,
      accessorFn: (row: T) => (column.sortValue ? column.sortValue(row) : row),
      cell: ({ row }) => column.render(row.original),
    }));
    if (!selection && !actions) {
      return core;
    }
    const decorated = [...core];
    if (actions) {
      const width = actions.size ?? 84;
      const column: ColumnDef<T> = {
        id: ACTIONS_COLUMN,
        header: t('table.actions'),
        size: width,
        minSize: width,
        enableResizing: false,
        enableSorting: false,
        cell: ({ row }) => (
          <span className="ct__row-actions" onClick={(event) => event.stopPropagation()}>
            {actions.render(row.original)}
          </span>
        ),
      };
      decorated.push(column);
    }
    if (selection) {
      const bound = selection;
      const column: ColumnDef<T> = {
        id: SELECT_COLUMN,
        size: 30,
        minSize: 30,
        enableResizing: false,
        enableSorting: false,
        header: () => {
          // Nothing ticked is the common case, so the header settles on its
          // first row; the whole list is only collected when a click needs it.
          const all =
            rowsRef.current.length > 0 &&
            rowsRef.current.every((row) => bound.checked.includes(getRowId(row)));
          const everyId = () => rowsRef.current.map((row) => getRowId(row));
          return (
            <Checkbox
              className="ct__check"
              aria-label={t('table.selectAll')}
              checked={all}
              onChange={(event) => {
                const ids = everyId();
                bound.onChange(
                  event.target.checked
                    ? [...new Set([...bound.checked, ...ids])]
                    : bound.checked.filter((id) => !ids.includes(id)),
                );
              }}
            />
          );
        },
        cell: ({ row }) => {
          const id = getRowId(row.original);
          return (
            <Checkbox
              className="ct__check"
              aria-label={t('table.selectRow')}
              checked={bound.checked.includes(id)}
              onClick={(event) => event.stopPropagation()}
              onChange={(event) =>
                bound.onChange(
                  event.target.checked
                    ? [...bound.checked, id]
                    : bound.checked.filter((checked) => checked !== id),
                )
              }
            />
          );
        },
      };
      decorated.unshift(column);
    }
    return decorated;
  }, [actions, columns, getRowId, selection, t]);

  const table = useReactTable({
    data,
    columns: tableColumns,
    state: { sorting, columnSizing: sizing },
    onSortingChange: setSorting,
    // Every column starts ascending, whatever its data type; a second click
    // flips it to descending and a third clears it.
    sortDescFirst: false,
    getCoreRowModel: coreRowModel,
    // A remotely sorted grid must not reorder the page it was handed.
    ...(remoteSort ? {} : { getSortedRowModel: sortedRowModel }),
    getRowId: slicing ? resolveSliceId : resolveRowId,
  });

  const model = table.getRowModel().rows;
  // Where the selected row sits in the whole list. A sliced model covers the
  // window alone, so a hit shifts back by the window's start; a miss leaves -1
  // and the keyboard handler looks the caller's key up in the full list once.
  const hit = model.findIndex((row) =>
    slicing ? getRowId(row.original) === selectedId : row.id === selectedId,
  );
  const selectedIndex = absoluteIndex(start, hit);
  // A window can come up empty for a frame while a shrinking list catches up
  // with a stale scroll offset, so emptiness is read off the rows themselves.
  const empty = rows.length === 0;

  interface Step {
    /** The caller's id of the row that takes the selection. */
    id: string;
    /** The table's id, for finding that row in the DOM. */
    ref: string;
    /** Its place in the whole list, for the scroll offset. */
    place: number;
  }

  /**
   * The row one step away in the whole list rather than in the model: the model
   * of a sliced grid holds the window alone, so stepping has to be worked out
   * against every row and only then mapped back onto the rendered ones. The
   * selection's key is looked up in the full list only when the selected row
   * has scrolled out of the window — a key press, never a frame.
   */
  function stepSlice(delta: number): Step | null {
    const anchor =
      selectedIndex >= 0
        ? selectedIndex
        : selectedId == null
          ? -1
          : rows.findIndex((row) => getRowId(row) === selectedId);
    const place = stepRowIndex(anchor, delta, rows.length);
    const row = rows[place];
    return row ? { id: getRowId(row), ref: String(place), place } : null;
  }

  /** The same step over a full model, which is already in display order. */
  function stepModel(delta: number): Step | null {
    const row = model[selectedIndex < 0 ? 0 : selectedIndex + delta];
    return row ? { id: row.id, ref: row.id, place: row.index } : null;
  }

  function move(delta: number) {
    const next = slicing ? stepSlice(delta) : stepModel(delta);
    if (!next) {
      return;
    }
    onSelect(next.id);
    const element = rowRefs.current.get(next.ref);
    if (element) {
      element.focus();
      return;
    }
    // A windowed row outside the window is not in the DOM yet: bring it into
    // view first, then focus it on the frame it lands in.
    const box = boxRef.current;
    if (!windowed || !box) {
      return;
    }
    box.scrollTop = Math.max(0, next.place * rowHeight - rowHeight);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => rowRefs.current.get(next.ref)?.focus());
    }
  }

  // Row bodies compare their props, so the keyboard handler must keep a single
  // identity; the ref always holds the closure for the current row model.
  const moveRef = useRef(move);
  moveRef.current = move;
  const handleMove = useCallback((delta: number) => moveRef.current(delta), []);

  // Every column's drawn width, and the width of the table that holds them.
  const { widths, total } = layout();

  return (
    <div
      ref={attach}
      className={`ct${busy ? ' ct--busy' : ''}${resizing ? ' ct--resizing' : ''}`}
      aria-busy={busy}
      onScroll={onBodyScroll}
    >
      <table className="ct__table mono" style={total === null ? undefined : { width: total }}>
        <colgroup>
          {table.getFlatHeaders().map((header, index) => (
            <col
              key={header.id}
              style={widths[index] == null ? undefined : { width: widths[index] as number }}
            />
          ))}
        </colgroup>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => {
                const column = header.column;
                const sorted = remoteSort
                  ? column.id === remoteSort.id
                    ? remoteSort.desc
                      ? 'desc'
                      : 'asc'
                    : false
                  : column.getIsSorted();
                return (
                  <th
                    key={header.id}
                    className={`ct__th ct__th--${header.column.id}`}
                    aria-sort={
                      header.column.getCanSort()
                        ? sorted === 'asc'
                          ? 'ascending'
                          : sorted === 'desc'
                            ? 'descending'
                            : 'none'
                        : undefined
                    }
                  >
                    {header.column.getCanSort() ? (
                      <button
                        type="button"
                        className="ct__sort"
                        onClick={
                          remoteSort
                            ? () => {
                                const next = nextSort(column.id, sorted);
                                remoteSort.onChange(next.id, next.desc);
                              }
                            : header.column.getToggleSortingHandler()
                        }
                      >
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        <span
                          className={`ct__carets${sorted ? ` ct__carets--${sorted}` : ''}`}
                          aria-hidden="true"
                        >
                          <span
                            className={`ct__caret ct__caret--up${
                              sorted === 'asc' ? ' ct__caret--on' : ''
                            }`}
                          />
                          <span
                            className={`ct__caret ct__caret--down${
                              sorted === 'desc' ? ' ct__caret--on' : ''
                            }`}
                          />
                        </span>
                      </button>
                    ) : (
                      <span className="ct__label">
                        {flexRender(header.column.columnDef.header, header.getContext())}
                      </span>
                    )}
                    {header.column.getCanResize() ? (
                      <span
                        className={`ct__resizer${
                          resizing === column.id ? ' ct__resizer--on' : ''
                        }`}
                        aria-hidden="true"
                        onPointerDown={(event) =>
                          startResize(event, column.id, column.columnDef.minSize ?? 60)
                        }
                        onDoubleClick={() => resetWidth(column.id)}
                      />
                    ) : null}
                  </th>
                );
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {empty ? (
            <tr>
              <td
                className={`ct__empty${emptyState ? ' ct__empty--custom' : ''}`}
                colSpan={tableColumns.length}
              >
                {emptyState ?? '—'}
              </td>
            </tr>
          ) : (
            <>
              {/* The rows above the window, held open so the scrollbar keeps
                  the length of the whole transcript. */}
              {virtual && win.padTop > 0 ? (
                <tr className="ct__spacer" aria-hidden="true">
                  <td colSpan={tableColumns.length} style={{ height: win.padTop }} />
                </tr>
              ) : null}
              {rowsToPaint(model, win, windowed && !slicing).map((row) => {
                // Per-row state answers to the caller's id; the model's own id
                // is only a window place, and `place` restores the real one.
                const rowId = getRowId(row.original);
                const place = start + row.index;
                return (
                  <BodyRow
                    key={row.id}
                    row={row}
                    rowId={rowId}
                    alt={place % 2 === 1}
                    selected={rowId === selectedId}
                    checked={selection?.checked.includes(rowId) ?? false}
                    expanded={detail?.expandedId === rowId}
                    fallbackFocus={
                      slicing
                        ? selectedId == null && row.index === 0
                        : selectedIndex < 0 && row.index === 0
                    }
                    columnCount={tableColumns.length}
                    rowRefs={rowRefs}
                    detail={detail}
                    onSelect={onSelect}
                    onMove={handleMove}
                  />
                );
              })}
              {virtual && win.padBottom > 0 ? (
                <tr className="ct__spacer" aria-hidden="true">
                  <td colSpan={tableColumns.length} style={{ height: win.padBottom }} />
                </tr>
              ) : null}
            </>
          )}
        </tbody>
      </table>
    </div>
  );
}
