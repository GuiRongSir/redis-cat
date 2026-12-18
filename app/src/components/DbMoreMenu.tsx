import { useEffect, useRef, useState } from 'react';
import { CheckSquare, EllipsisVertical, ListChecks, Trash2 } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

interface DbMoreMenuProps {
  /** Batch mode is on: the key checkboxes are showing. */
  bulkMode: boolean;
  /** The whole current view is already selected. */
  allSelected: boolean;
  onToggleBulk: () => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
  /** Absent on a read-only profile. */
  onFlush?: () => void;
}

/**
 * The database's overflow menu, riding with the database's own tools right after
 * the live-update toggle: the batch flow — a latch and, once on, selecting or
 * clearing the whole view — and emptying the database when the profile allows
 * writes. Keeping it out of the filter row leaves that field as wide as the term
 * it holds.
 *
 * The drawer is portalled to the body and fixed to the trigger's own edges, so a
 * scrolling column can never clip it; any press outside, Escape, and a page that
 * moves underneath it all close it.
 */
export function DbMoreMenu({
  bulkMode,
  allSelected,
  onToggleBulk,
  onSelectAll,
  onClearSelection,
  onFlush,
}: DbMoreMenuProps) {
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
    setAnchor({ left: rect.right, top: rect.bottom + 4 });
    setOpen(true);
  }

  return (
    <>
      <button
        type="button"
        className={`db-row__tool${bulkMode ? ' db-row__tool--on' : ''}`}
        ref={triggerRef}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('keyspace.more')}
        data-tooltip={t('keyspace.more')}
        onClick={toggle}
      >
        <EllipsisVertical size={12} aria-hidden="true" />
      </button>
      {open && anchor
        ? createPortal(
            <div
              className="key-filter__menu key-filter__more-menu"
              role="menu"
              ref={menuRef}
              style={{ left: anchor.left, top: anchor.top }}
            >
              <button
                type="button"
                className={`key-filter__option${bulkMode ? ' key-filter__option--on' : ''}`}
                role="menuitemcheckbox"
                aria-checked={bulkMode}
                onClick={onToggleBulk}
              >
                <ListChecks size={13} aria-hidden="true" />
                <span className="key-filter__option-label">
                  {t(bulkMode ? 'keyspace.bulkSelectExit' : 'keyspace.bulkSelect')}
                </span>
              </button>
              {bulkMode ? (
                <button
                  type="button"
                  className="key-filter__option"
                  role="menuitem"
                  onClick={() => {
                    if (allSelected) {
                      onClearSelection();
                    } else {
                      onSelectAll();
                    }
                  }}
                >
                  <CheckSquare size={13} aria-hidden="true" />
                  <span className="key-filter__option-label">
                    {t(allSelected ? 'batch.deselectAll' : 'batch.selectAll')}
                  </span>
                </button>
              ) : null}
              {onFlush ? (
                <>
                  <span className="key-filter__more-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className="key-filter__option key-filter__option--danger"
                    role="menuitem"
                    onClick={() => {
                      setOpen(false);
                      onFlush();
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    <span className="key-filter__option-label">{t('keyspace.flush')}</span>
                  </button>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
