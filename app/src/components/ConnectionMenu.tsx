import {
  Pencil,
  Plug,
  PowerOff,
  RotateCcw,
  Server,
  SquareArrowOutUpRight,
  TerminalSquare,
  Trash2,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { CursorMenu, type CursorMenuItem } from './ui';

interface ConnectionMenuProps {
  /** Viewport coordinates the menu is anchored to (cursor or trigger edge). */
  x: number;
  y: number;
  connected: boolean;
  /** Whether the connection holds a workspace tab right now (idle or live). */
  hasTab: boolean;
  onClose: () => void;
  onInfo: () => void;
  onConnect: () => void;
  onDisconnect: () => void;
  /** Drop an idle tab; a live session is disconnected instead. */
  onCloseTab: () => void;
  onConsole: () => void;
  onRefresh: () => void;
  /** Open this connection in a window of its own, away from the strip. */
  onDetach: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

/**
 * Floating action menu for a single connection, opened from the sidebar by a
 * right-click or the hover "more" button.
 */
export function ConnectionMenu({
  x,
  y,
  connected,
  hasTab,
  onClose,
  onInfo,
  onConnect,
  onDisconnect,
  onCloseTab,
  onConsole,
  onRefresh,
  onDetach,
  onEdit,
  onDelete,
}: ConnectionMenuProps) {
  const { t } = useTranslation();

  const items: CursorMenuItem[] = [
    // One slot for the connection's session, whichever way it points: a live
    // session is disconnected, an idle tab is dropped, nothing open is opened.
    connected
      ? { key: 'disconnect', label: t('menu.disconnect'), icon: <PowerOff size={13} />, run: onDisconnect }
      : hasTab
        ? { key: 'closeTab', label: t('menu.closeTab'), icon: <X size={13} />, run: onCloseTab }
        : { key: 'connect', label: t('menu.connect'), icon: <Plug size={13} />, run: onConnect },
    { key: 'refresh', label: t('menu.refresh'), icon: <RotateCcw size={13} />, run: onRefresh },
    { key: 'info', label: t('menu.info'), icon: <Server size={13} />, run: onInfo },
    { key: 'console', label: t('menu.console'), icon: <TerminalSquare size={13} />, run: onConsole },
    // A live session has something to show, so it has somewhere else to show it.
    ...(connected
      ? [
          {
            key: 'openInWindow',
            label: t('menu.openInWindow'),
            icon: <SquareArrowOutUpRight size={13} />,
            run: onDetach,
          },
        ]
      : []),
    { key: 'edit', label: t('menu.edit'), icon: <Pencil size={13} />, run: onEdit },
    { key: 'delete', label: t('menu.delete'), icon: <Trash2 size={13} />, run: onDelete, danger: true },
  ];

  return <CursorMenu x={x} y={y} items={items} onClose={onClose} ariaLabel={t('menu.actions')} />;
}
