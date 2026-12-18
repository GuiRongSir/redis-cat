import { useCallback, useEffect, useRef } from 'react';

/**
 * Header seams as handles, for the plain tables the panels draw by hand.
 *
 * The collection grid sizes its columns through TanStack and keeps a fluid
 * column for the leftover width; a server table is a `width: 100%` element laid
 * out from its own content, so there is nothing to hand a width to. What the
 * reader asks of both is the same, though, and it is what the file list they
 * compared it to does: take hold of a seam, and the columns on either side of it
 * trade width under the pointer, the seam itself lighting up while it is held.
 *
 * The first press freezes the table at the widths it was drawn at — one `<col>`
 * a column, `table-layout: fixed`, the table as wide as the sum — so no later
 * pixel is the browser redistributing space. A double click on a seam hands the
 * table back to its own layout.
 */

/** How close to a seam a press counts as taking hold of it, in pixels. */
const GRIP = 6;

/** The narrowest a column can be dragged, in pixels. */
const FLOOR = 48;

/** A table frozen at the widths it was drawn at, ready to be dragged. */
interface Rig {
  table: HTMLTableElement;
  cols: HTMLTableColElement[];
  widths: number[];
  /** The `<colgroup>` this hook had to add, if the table had none. */
  added: HTMLTableColElement | null;
  /** What the table and its own columns said before the freeze. */
  saved: { layout: string; width: string; minWidth: string; cols: string[]; caps: string[] };
}

/** The cells of the header's last row: one per column, left to right. */
function columnsOf(table: HTMLTableElement): HTMLTableCellElement[] {
  const rows = table.tHead ? Array.from(table.tHead.rows) : [];
  const last = rows[rows.length - 1];
  if (!last) {
    return [];
  }
  const cells = Array.from(last.cells);
  // A row of grouped headings spans columns rather than naming them.
  return cells.some((cell) => cell.colSpan > 1) ? [] : cells;
}

/** The seam under the pointer, if the pointer is over the header at all. */
function seamAt(table: HTMLTableElement, event: MouseEvent): number {
  const rows = table.tHead ? Array.from(table.tHead.rows) : [];
  const head = rows[rows.length - 1];
  if (!head) {
    return -1;
  }
  const band = head.getBoundingClientRect();
  if (event.clientY < band.top || event.clientY > band.bottom) {
    return -1;
  }
  const cells = columnsOf(table);
  for (let index = 0; index < cells.length; index += 1) {
    const rect = cells[index].getBoundingClientRect();
    // A column narrow enough to be a tick box holds a control over most of its
    // own seam; the press belongs to the control there, not to a drag.
    if (rect.width < GRIP * 7) {
      continue;
    }
    if (event.clientX >= rect.right - GRIP && event.clientX <= rect.right + 1) {
      return index;
    }
  }
  return -1;
}

/** Freeze the table at the widths it is drawn at. */
function freeze(table: HTMLTableElement): Rig | null {
  const cells = columnsOf(table);
  if (cells.length < 2) {
    return null;
  }
  const widths = cells.map((cell) => Math.round(cell.getBoundingClientRect().width));
  // Rounding a column at a time can leave the table a pixel off the width it
  // was drawn at; the last column takes the difference, so nothing moves until
  // the reader drags.
  const drawn = Math.round(table.getBoundingClientRect().width);
  widths[widths.length - 1] += drawn - widths.reduce((sum, width) => sum + width, 0);
  const found = Array.from(table.children).find((child) => child.tagName === 'COLGROUP') as
    | HTMLTableColElement
    | undefined;
  let cols: HTMLTableColElement[];
  let added: HTMLTableColElement | null = null;
  let saved: string[] = [];
  if (found) {
    cols = Array.from(found.children) as HTMLTableColElement[];
    // A group that does not name every column cannot be dragged column by
    // column, so that table keeps its own layout.
    if (cols.length !== widths.length) {
      return null;
    }
    saved = cols.map((col) => col.style.width);
  } else {
    const group = document.createElement('colgroup');
    cols = widths.map(() => {
      const col = document.createElement('col');
      group.appendChild(col);
      return col;
    });
    table.insertBefore(group, table.firstChild);
    added = group;
  }
  cols.forEach((col, index) => {
    col.style.width = `${widths[index]}px`;
  });
  const rig: Rig = {
    table,
    cols,
    widths,
    added,
    saved: {
      layout: table.style.tableLayout,
      width: table.style.width,
      minWidth: table.style.minWidth,
      cols: saved,
      caps: cells.map((cell) => cell.style.maxWidth),
    },
  };
  // A heading capped to keep its own long name from pushing the columns beside
  // it out of view is capped while the layout is the browser's; from here the
  // column is whatever the reader drags it to.
  cells.forEach((cell) => {
    cell.style.maxWidth = 'none';
  });
  table.style.tableLayout = 'fixed';
  table.style.width = `${widths.reduce((sum, width) => sum + width, 0)}px`;
  return rig;
}

/** Hand the table back to its own layout, as it was before the first press. */
function thaw(rig: Rig): void {
  if (rig.added) {
    rig.added.remove();
  } else {
    rig.cols.forEach((col, index) => {
      col.style.width = rig.saved.cols[index] ?? '';
    });
  }
  const cells = columnsOf(rig.table);
  cells.forEach((cell, index) => {
    cell.style.maxWidth = rig.saved.caps[index] ?? '';
  });
  rig.table.style.tableLayout = rig.saved.layout;
  rig.table.style.width = rig.saved.width;
  rig.table.style.minWidth = rig.saved.minWidth;
}

/**
 * A header seam as a handle on one hand-drawn table. The callback it returns
 * goes on the `<table>`: a component with more than one table calls this once
 * per table.
 */
export function useColumnResize(): (node: HTMLTableElement | null) => void {
  const detach = useRef<(() => void) | null>(null);

  const off = useCallback(() => {
    detach.current?.();
    detach.current = null;
  }, []);

  useEffect(() => off, [off]);

  return useCallback(
    (node: HTMLTableElement | null) => {
      off();
      if (!node) {
        return;
      }
      let rig: Rig | null = null;
      let held: { index: number; startX: number; width: number } | null = null;
      let lit: HTMLTableCellElement | null = null;

      /** The seam the pointer is over, lit; every other one left alone. */
      const mark = (cell: HTMLTableCellElement | null, on: boolean) => {
        if (lit !== cell) {
          lit?.removeAttribute('data-grip');
          lit = cell;
        }
        if (cell) {
          cell.setAttribute('data-grip', on ? 'on' : '');
        }
      };

      const track = (event: PointerEvent) => {
        if (held) {
          return;
        }
        const index = seamAt(node, event);
        mark(index < 0 ? null : (columnsOf(node)[index] ?? null), false);
      };

      const move = (event: PointerEvent) => {
        if (!rig || !held) {
          return;
        }
        const dx = Math.round(event.clientX - held.startX);
        const index = held.index;
        if (index === rig.widths.length - 1) {
          // Nothing sits to the right of the last seam, so that column grows
          // the table itself and the body scrolls to keep up.
          const width = Math.max(FLOOR, held.width + dx);
          rig.widths[index] = width;
          rig.cols[index].style.width = `${width}px`;
          rig.table.style.width = `${rig.widths.reduce((sum, item) => sum + item, 0)}px`;
          return;
        }
        // The seam's own two columns trade width with each other, so the table
        // keeps its width and every other seam stays exactly where it was.
        const room = rig.widths[index] + rig.widths[index + 1];
        const width = Math.min(Math.max(held.width + dx, FLOOR), room - FLOOR);
        rig.widths[index] = width;
        rig.widths[index + 1] = room - width;
        rig.cols[index].style.width = `${width}px`;
        rig.cols[index + 1].style.width = `${room - width}px`;
      };

      const release = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', release);
        window.removeEventListener('pointercancel', release);
        held = null;
        node.classList.remove('table-resize--on');
        mark(lit, false);
      };

      const press = (event: PointerEvent) => {
        if (event.button !== 0) {
          return;
        }
        const index = seamAt(node, event);
        if (index < 0) {
          return;
        }
        // The browser would otherwise start a text selection at the seam and
        // drag it across the rows as the pointer moves.
        event.preventDefault();
        if (!rig) {
          rig = freeze(node);
        }
        const frozen = rig;
        if (!frozen) {
          return;
        }
        held = { index, startX: event.clientX, width: frozen.widths[index] };
        node.classList.add('table-resize--on');
        mark(columnsOf(node)[index] ?? null, true);
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', release);
        window.addEventListener('pointercancel', release);
      };

      const reset = (event: MouseEvent) => {
        if (seamAt(node, event) < 0 || !rig) {
          return;
        }
        thaw(rig);
        rig = null;
        mark(null, false);
      };

      const away = () => {
        if (!held) {
          mark(null, false);
        }
      };

      node.classList.add('table-resize');
      node.addEventListener('pointermove', track);
      node.addEventListener('pointerdown', press);
      node.addEventListener('pointerleave', away);
      node.addEventListener('dblclick', reset);

      detach.current = () => {
        node.classList.remove('table-resize', 'table-resize--on');
        node.removeEventListener('pointermove', track);
        node.removeEventListener('pointerdown', press);
        node.removeEventListener('pointerleave', away);
        node.removeEventListener('dblclick', reset);
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', release);
        window.removeEventListener('pointercancel', release);
        if (rig) {
          thaw(rig);
          rig = null;
        }
        mark(null, false);
      };
    },
    [off],
  );
}
