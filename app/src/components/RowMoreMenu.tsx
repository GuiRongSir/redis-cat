import { Copy, EllipsisVertical, Eye, Pencil, RotateCw, Terminal, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { RowConfirm } from './RowDeleteConfirm';
import { IconButton } from './ui';

/** One line of the row's overflow menu. `danger` items are asked about first. */
export interface RowMenuAction {
  key: string;
  icon: ReactNode;
  label: string;
  /** Shortcut hint drawn on the trailing side of the line. */
  shortcut?: string;
  /** Draws a hairline above this item. */
  divider?: boolean;
  /** Deletes a row, so the menu asks before running it. */
  danger?: boolean;
  /** When dangerous, the sentence put to the reader. */
  subject?: string;
  run: () => void;
}

interface RowMoreMenuProps {
  label: string;
  actions: RowMenuAction[];
  /** Actions also offered as icons immediately left of the overflow button. */
  leads?: RowMenuAction[];
}

interface Anchor {
  left: number;
  top: number;
  rect: DOMRect;
}

/**
 * The single overflow control shared by value grids. The drawer is portalled
 * so a scrolled table cannot clip it, and destructive choices go through the
 * same question rather than trusting a bare icon.
 */
export function RowMoreMenu({ label, actions, leads = [] }: RowMoreMenuProps) {
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [pending, setPending] = useState<{ action: RowMenuAction; rect: DOMRect } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const closeConfirm = useCallback(() => setPending(null), []);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const close = () => setOpen(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        close();
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);

  function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      return;
    }
    setAnchor({ left: rect.right, top: rect.bottom + 4, rect });
    setOpen(true);
  }

  function choose(action: RowMenuAction, rect: DOMRect) {
    setOpen(false);
    if (action.danger) {
      setPending({ action, rect });
      return;
    }
    action.run();
  }

  return (
    <>
      {leads.map((lead) => (
        <IconButton
          key={lead.key}
          className={`ct__act${lead.danger ? ' ct__act--danger' : ''}`}
          label={lead.label}
          onClick={(event) => choose(lead, event.currentTarget.getBoundingClientRect())}
        >
          {lead.icon}
        </IconButton>
      ))}
      <IconButton
        ref={triggerRef}
        className="ct__act"
        label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
      >
        <EllipsisVertical size={13} aria-hidden="true" />
      </IconButton>
      {open && anchor
        ? createPortal(
            <div
              className="key-filter__menu key-filter__more-menu row-more-menu"
              role="menu"
              ref={menuRef}
              style={{ left: anchor.left, top: anchor.top }}
            >
              {actions.map((action) => (
                <button
                  key={action.key}
                  type="button"
                  role="menuitem"
                  className={`key-filter__option${action.danger ? ' key-filter__option--danger' : ''}${
                    action.divider ? ' row-more__item--divided' : ''
                  }`}
                  onClick={(event) => choose(action, event.currentTarget.getBoundingClientRect())}
                >
                  {action.icon}
                  <span className="key-filter__option-label">{action.label}</span>
                  {action.shortcut ? (
                    <kbd className="row-more__shortcut">{action.shortcut}</kbd>
                  ) : null}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
      {pending ? (
        <RowConfirm
          anchor={pending.rect}
          label={pending.action.label}
          subject={pending.action.subject ?? ''}
          onCancel={closeConfirm}
          onConfirm={() => {
            const { action } = pending;
            closeConfirm();
            action.run();
          }}
        />
      ) : null}
    </>
  );
}

/** Icons reused by the standard row actions across the value grids. */
export const rowMenuIcons = {
  refresh: <RotateCw size={13} aria-hidden="true" />,
  edit: <Pencil size={13} aria-hidden="true" />,
  copy: <Copy size={13} aria-hidden="true" />,
  command: <Terminal size={13} aria-hidden="true" />,
  delete: <Trash2 size={13} aria-hidden="true" />,
  view: <Eye size={13} aria-hidden="true" />,
};
