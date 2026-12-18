import { useCallback, useState } from 'react';

import { CursorMenu, type CursorMenuItem } from './ui';

export type { CursorMenuItem as ContextMenuItem };

/** Cursor point a right-click opened the menu at. */
export interface MenuAnchor {
  x: number;
  y: number;
}

/**
 * Open/close state for a right-click context menu on a tab. There is no hover
 * behaviour: the menu opens at the cursor on right-click and stays until an
 * item is chosen or it is dismissed (outside click, Escape, scroll), so moving
 * the pointer into it never closes it.
 */
export interface ContextMenuHandle {
  anchor: MenuAnchor | null;
  /** Open at a cursor point (right-click). */
  openAtPoint: (x: number, y: number) => void;
  /** Close immediately (item chosen, Escape, scroll, outside click). */
  closeNow: () => void;
}

export function useContextMenu(): ContextMenuHandle {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);

  const openAtPoint = useCallback((x: number, y: number) => setAnchor({ x, y }), []);
  const closeNow = useCallback(() => setAnchor(null), []);

  return { anchor, openAtPoint, closeNow };
}

interface TabContextMenuProps {
  anchor: MenuAnchor | null;
  items: CursorMenuItem[];
  onClose: () => void;
}

/**
 * The menu right-clicking a tab leaves at the cursor. Same shape as the
 * sidebar's connection menu, so the two read as one control.
 */
export function TabContextMenu({ anchor, items, onClose }: TabContextMenuProps) {
  if (!anchor) {
    return null;
  }

  return <CursorMenu x={anchor.x} y={anchor.y} items={items} onClose={onClose} />;
}
