import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ArrowRightLeft,
  Copy,
  CopyPlus,
  Download,
  EllipsisVertical,
  ExternalLink,
  Pencil,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { IconButton } from './ui';

interface ValueMoreMenuProps {
  onCopyKey: () => void;
  onCopyCommand?: () => void;
  onDuplicate?: () => void;
  onExport?: () => void;
  /** Hands this one key to the batch panel's transfer group. */
  onMigrate?: () => void;
  onRename: () => void;
  onDetach?: () => void;
  onDelete: () => void;
  onClose?: () => void;
  readOnly: boolean;
}

function Item({
  icon,
  label,
  onClick,
  danger = false,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      className={`key-filter__option${danger ? ' key-filter__option--danger' : ''}`}
      role="menuitem"
      onClick={onClick}
    >
      {icon}
      <span className="key-filter__option-label">{label}</span>
    </button>
  );
}

/** Overflow actions for one key, kept off the crowded toolbar. Portalled so a
 *  scrolling value pane cannot clip it. */
export function ValueMoreMenu({
  onCopyKey,
  onCopyCommand,
  onDuplicate,
  onExport,
  onMigrate,
  onRename,
  onDetach,
  onDelete,
  onClose,
  readOnly,
}: ValueMoreMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    const close = () => setOpen(false);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      close();
    };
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
    // The menu is portalled with translateX(-100%), so `left` is its right edge.
    // Pin that to the trigger's right edge to hang it directly under the button.
    const minWidth = 210;
    const left = Math.min(Math.max(minWidth + 8, rect.right), window.innerWidth - 8);
    setAnchor({ left, top: rect.bottom + 4 });
    setOpen(true);
  }

  function run(action: () => void) {
    setOpen(false);
    action();
  }

  return (
    <>
      <IconButton
        className="value-more-trigger"
        ref={triggerRef}
        label={t('value.more')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
      >
        <EllipsisVertical size={14} aria-hidden="true" />
      </IconButton>
      {open && anchor
        ? createPortal(
            <div
              className="key-filter__menu key-filter__more-menu value-more-menu"
              role="menu"
              ref={menuRef}
              style={{ left: anchor.left, top: anchor.top }}
            >
              {onClose ? (
                <>
                  <Item
                    icon={<X size={13} aria-hidden="true" />}
                    label={t('value.close')}
                    onClick={() => run(onClose)}
                  />
                  <span className="key-filter__more-sep" aria-hidden="true" />
                </>
              ) : null}
              <Item
                icon={<Copy size={13} aria-hidden="true" />}
                label={t('value.copyKey')}
                onClick={() => run(onCopyKey)}
              />
              {onCopyCommand ? (
                <Item
                  icon={<Terminal size={13} aria-hidden="true" />}
                  label={t('value.copyCommand')}
                  onClick={() => run(onCopyCommand)}
                />
              ) : null}
              {onDuplicate ? (
                <Item
                  icon={<CopyPlus size={13} aria-hidden="true" />}
                  label={t('value.duplicate')}
                  onClick={() => run(onDuplicate)}
                />
              ) : null}
              {!readOnly ? (
                <Item
                  icon={<Pencil size={13} aria-hidden="true" />}
                  label={t('value.rename')}
                  onClick={() => run(onRename)}
                />
              ) : null}
              {onExport ? (
                <Item
                  icon={<Download size={13} aria-hidden="true" />}
                  label={t('value.export')}
                  onClick={() => run(onExport)}
                />
              ) : null}
              {onMigrate ? (
                <Item
                  icon={<ArrowRightLeft size={13} aria-hidden="true" />}
                  label={t('value.migrate')}
                  onClick={() => run(onMigrate)}
                />
              ) : null}
              {onDetach ? (
                <Item
                  icon={<ExternalLink size={14} aria-hidden="true" />}
                  label={t('value.openInWindow')}
                  onClick={() => run(onDetach)}
                />
              ) : null}
              {!readOnly ? (
                <>
                  <span className="key-filter__more-sep" aria-hidden="true" />
                  <Item
                    icon={<Trash2 size={13} aria-hidden="true" />}
                    label={t('value.deleteKey')}
                    danger
                    onClick={() => run(onDelete)}
                  />
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
