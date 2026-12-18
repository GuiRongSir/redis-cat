import type { ReactNode } from 'react';

import { percentText } from '../lib/format';
import { useColumnResize } from '../lib/useColumnResize';

/**
 * The compact badge a key's type wears in a row: one hue, one weight, and a
 * width that follows the name. The browser's list, the dump's report and the
 * live analysis all lead their type column with it, so a type reads the same
 * wherever it is printed.
 */
export const TYPE_BADGE = 'value-type tree-row__type tree-row__type--full';

interface ShareBarProps {
  share: number;
}

/** A figure and the bar it fills, for a slice of the whole. */
export function ShareBar({ share }: ShareBarProps) {
  return (
    <span className="rdb-share">
      <span className="rdb-share__bar" aria-hidden="true">
        <span
          className="rdb-share__fill"
          // The bar follows the true figure, not the printed one: a sliver too
          // thin to see keeps a pixel so it is not mistaken for nothing.
          style={{ width: `${Math.min(100, share * 100)}%`, minWidth: share > 0 ? 1 : 0 }}
        />
      </span>
      <span className="mono">{percentText(share)}</span>
    </span>
  );
}

interface DataTableProps {
  columns: string[];
  rows: { id: string; cells: ReactNode[] }[];
}

/**
 * A read-only table. Neither the offline report nor the live analysis has
 * anything to select, so these rows carry no row state; the key list, which
 * does, keeps the shared collection grid instead.
 */
export function DataTable({ columns, rows }: DataTableProps) {
  const resize = useColumnResize();
  return (
    <div className="server-table-wrap rdb-table-wrap">
      <table ref={resize} className="server-table rdb-table">
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column}>{column}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td className="rdb-table__empty" colSpan={columns.length}>
                —
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={row.id}>
                {row.cells.map((cell, index) => (
                  <td key={index}>{cell}</td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
