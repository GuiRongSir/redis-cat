import { Dropdown } from 'antd';
import { Check, ChevronDown } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';

interface FilterMenuProps {
  /** What the filter narrows down, e.g. 时间; used as the accessible name. */
  label: string;
  /** The current selection, shown on the trigger. */
  current: string;
  /** Glyph identifying the filter. */
  icon: ReactNode;
  /** Set while the value differs from the default, so the trigger stands out. */
  dirty?: boolean;
  /** Nothing for the menu to act on: the trigger steps back and stays shut. */
  disabled?: boolean;
  /**
   * Class carrying the trigger's fixed width. A filter's label changes length
   * the moment a value is chosen, and a row of controls that grows and shrinks
   * with it is unreadable; each trigger holds one width and cuts its own label
   * short instead.
   */
  triggerClassName?: string;
  /** Menu body: `MenuItem` rows, optionally grouped by `MenuSection`. */
  children: ReactNode;
}

/**
 * A filter trigger with a floating option list.
 *
 * antd's dropdown carries the list: it portals out of the module head's
 * overflow, keeps the list glued to the trigger while the page scrolls, and
 * dismisses it on an outside click. The body itself closes once a menu item is
 * chosen — rows that are not items (tree folders) leave it open, so a branch can
 * be folded without losing the menu. A control that is not an item but still
 * settles the filter, such as applying a typed date range, asks for the same by
 * carrying `data-menu-close`.
 */
export function FilterMenu({
  label,
  current,
  icon,
  dirty = false,
  disabled = false,
  triggerClassName = '',
  children,
}: FilterMenuProps) {
  const [open, setOpen] = useState(false);

  // Losing its subject while the menu is open takes the menu with it: the rows
  // would be offering something the trigger no longer allows.
  useEffect(() => {
    if (disabled) {
      setOpen(false);
    }
  }, [disabled]);

  useEffect(() => {
    if (!open) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        // Claim the key so the module page behind does not close as well.
        event.preventDefault();
        setOpen(false);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open]);

  return (
    <Dropdown
      open={open}
      disabled={disabled}
      trigger={['click']}
      placement="bottomLeft"
      onOpenChange={(next) => {
        if (!disabled) {
          setOpen(next);
        }
      }}
      popupRender={() => (
        <div
          className="filter-menu"
          role="menu"
          aria-label={label}
          onClick={(event) => {
            const target = (event.target as HTMLElement).closest(
              '[role="menuitem"], [data-menu-close]',
            );
            if (target) {
              setOpen(false);
            }
            // Checkbox rows keep the menu open: ticking several choices in
            // one go is the point of offering them as checkboxes.
          }}
          onContextMenu={(event) => event.preventDefault()}
        >
          {children}
        </div>
      )}
    >
      <button
        type="button"
        className={`filter-btn${dirty ? ' filter-btn--dirty' : ''}${
          triggerClassName ? ` ${triggerClassName}` : ''
        }`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        data-tooltip={label}
        disabled={disabled}
      >
        <span className="filter-btn__icon" aria-hidden="true">
          {icon}
        </span>
        <span className="filter-btn__label">{current}</span>
        <ChevronDown className="filter-btn__chev" size={11} aria-hidden="true" />
      </button>
    </Dropdown>
  );
}

/**
 * Scroll wrapper for menus longer than a few screens. A class may ride along so
 * the list itself can carry a state — dimmed while nothing is on the wire —
 * without a second box inside the scroll.
 */
export function MenuScroll({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={className ? `filter-menu__scroll ${className}` : 'filter-menu__scroll'}>
      {children}
    </div>
  );
}

/** Hairline break between a menu's default entry and its list. */
export function MenuDivider() {
  return <span className="filter-menu__divider" role="presentation" />;
}

/** Non-selectable label opening a run of related items. */
export function MenuSection({ label }: { label: string }) {
  return (
    <span className="filter-menu__section mono" role="presentation">
      {label}
    </span>
  );
}

interface MenuItemProps {
  selected: boolean;
  onSelect: () => void;
  icon?: ReactNode;
  /** Right-aligned figure or glyph, e.g. how many connections a group holds. */
  meta?: ReactNode;
  /**
   * Render as a tickable row. Checkbox rows leave the menu open so several
   * choices can be made at once; plain items close it.
   */
  checkbox?: boolean;
  children: ReactNode;
}

/** One selectable row: the tick column stays empty until the row is the value. */
export function MenuItem({
  selected,
  onSelect,
  icon,
  meta,
  checkbox = false,
  children,
}: MenuItemProps) {
  return (
    <button
      type="button"
      role={checkbox ? 'menuitemcheckbox' : 'menuitem'}
      className={`filter-menu__item${selected ? ' filter-menu__item--on' : ''}`}
      aria-checked={checkbox ? selected : undefined}
      aria-current={checkbox ? undefined : selected}
      onClick={onSelect}
    >
      {/* The icon column stays even when a row has no glyph, so names line up. */}
      <span className="filter-menu__icon" aria-hidden="true">
        {icon}
      </span>
      <span className="filter-menu__name">{children}</span>
      {meta ? <span className="filter-menu__meta">{meta}</span> : null}
      <span className="filter-menu__tick" aria-hidden="true">
        {selected ? <Check size={12} /> : null}
      </span>
    </button>
  );
}
