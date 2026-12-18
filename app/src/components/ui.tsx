import {
  Button as AntdButton,
  Dropdown,
  Modal as AntdModal,
  Select as AntdSelect,
  Switch as AntdSwitch,
  Tag,
} from 'antd';
import type { MenuProps } from 'antd';
import { ChevronDown } from 'lucide-react';
import { forwardRef, useCallback, useEffect, useMemo, useRef } from 'react';
import type { ButtonHTMLAttributes, ComponentProps, CSSProperties, ReactNode } from 'react';

import folderIcon from '../assets/folder.png';
import { useUiStore } from '../store/ui';

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

/**
 * The HTML button attributes an antd button may receive, minus the two names
 * antd claims for its own face (`type` picks the variant, `color` a preset) —
 * `type` comes back below carrying its native meaning.
 */
type ButtonBase = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type' | 'color'> & {
  /** The native attribute. `type` is taken by antd for the button's face. */
  type?: 'button' | 'submit' | 'reset';
};

/**
 * Our variant names onto antd's. `secondary` is the plain bordered button, and
 * `danger` keeps its own red face rather than antd's filled primary red, which
 * is reserved for the one destructive action a dialog commits to.
 */
const BUTTON_TYPE: Record<ButtonVariant, 'primary' | 'default' | 'text'> = {
  primary: 'primary',
  secondary: 'default',
  ghost: 'text',
  danger: 'default',
};

interface ButtonProps extends ButtonBase {
  variant?: ButtonVariant;
  icon?: ReactNode;
  loading?: boolean;
  small?: boolean;
}

/**
 * antd's button behind the app's older vocabulary.
 *
 * The `button` / `button--x` classes stay on the element: a dozen pane-local
 * rules in app.css hang off them to fit a control into its own row, and being
 * unlayered those rules outrank antd's generated styles.
 */
type AntdButtonRef = HTMLAnchorElement | HTMLButtonElement;

export const Button = forwardRef<AntdButtonRef, ButtonProps>(function Button(
  {
    variant = 'secondary',
    icon,
    loading = false,
    small = false,
    className = '',
    type,
    disabled,
    children,
    ...rest
  },
  ref,
) {
  const classes = ['button', `button--${variant}`, small ? 'button--small' : '', className]
    .filter(Boolean)
    .join(' ');
  return (
    <AntdButton
      ref={ref}
      type={BUTTON_TYPE[variant]}
      danger={variant === 'danger'}
      size={small ? 'small' : 'middle'}
      icon={icon}
      loading={loading}
      htmlType={type}
      disabled={disabled}
      className={classes}
      {...rest}
    >
      {children}
    </AntdButton>
  );
});

interface IconButtonProps extends ButtonBase {
  label: string;
  children: ReactNode;
}

/** Icon-only button: antd's text face, sized to its glyph, still labelled. */
export const IconButton = forwardRef<AntdButtonRef, IconButtonProps>(function IconButton(
  { label, className = '', type, children, ...rest },
  ref,
) {
  return (
    <AntdButton
      ref={ref}
      type="text"
      htmlType={type}
      className={`icon-button ${className}`.trim()}
      icon={children}
      aria-label={label}
      data-tooltip={label}
      {...rest}
    />
  );
});

interface FieldProps {
  label: string;
  htmlFor?: string;
  hint?: string;
  error?: string;
  /** Marks the label of a field the form refuses to save without. */
  required?: boolean;
  children: ReactNode;
}

export function Field({ label, htmlFor, hint, error, required = false, children }: FieldProps) {
  return (
    <div className="field">
      <label className="field__label" htmlFor={htmlFor}>
        {label}
        {required ? (
          <span className="field__required" aria-hidden="true">
            *
          </span>
        ) : null}
      </label>
      {children}
      {error ? (
        <span className="field__error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="field__hint">{hint}</span>
      ) : null}
    </div>
  );
}

interface SwitchProps {
  /** Give either this or `defaultChecked`. */
  checked?: boolean;
  /**
   * The uncontrolled form, for a switch inside a grid the pane refuses to hold in
   * state — see the configuration rows, where a draft kept in the panel would
   * rebuild three hundred rows and take the caret out of the field beside them.
   */
  defaultChecked?: boolean;
  onChange: (checked: boolean) => void;
  /**
   * Text on the track, for a switch whose two positions *are* a pair of words the
   * data uses (`yes` / `no`), so the line reads as the value it writes rather than
   * as an abstract on/off. The knob keeps its own surface — these sit beside it.
   */
  checkedText?: string;
  unCheckedText?: string;
  /** Only needed when a `<label>` elsewhere points at the control. */
  id?: string;
  /** Only needed when the control is not inside a `<label>` of its own. */
  label?: string;
  disabled?: boolean;
}

/**
 * On/off switch. antd states it with the track colour and the knob's position;
 * the `switch` class stays for the panes that resize it into their own row.
 */
export function Switch({
  checked,
  defaultChecked,
  checkedText,
  unCheckedText,
  onChange,
  id,
  label,
  disabled,
}: SwitchProps) {
  return (
    <AntdSwitch
      id={id}
      className="switch"
      checked={checked}
      defaultChecked={defaultChecked}
      checkedChildren={checkedText}
      unCheckedChildren={unCheckedText}
      disabled={disabled}
      aria-label={label}
      onChange={onChange}
    />
  );
}

interface ToggleRowProps {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

export function ToggleRow({ id, label, hint, checked, disabled, onChange }: ToggleRowProps) {
  return (
    <label className="toggle-row" htmlFor={id}>
      <span className="toggle-row__text">
        <span className="toggle-row__label">{label}</span>
        {hint ? <span className="toggle-row__hint">{hint}</span> : null}
      </span>
      <Switch id={id} checked={checked} disabled={disabled} onChange={onChange} />
    </label>
  );
}

interface SettingRowProps {
  /** Names the preference; a search result scrolls to the row that carries it. */
  id?: string;
  label: string;
  hint?: string;
  /** Let the control take the row's spare width, for a slider to measure. */
  wide?: boolean;
  children: ReactNode;
}

/**
 * One preference as a line: what it is on the left, the control that sets it on
 * the right. Rows stack in a card, so they keep a shared height and the
 * controls down the right edge line up as one column.
 */
export function SettingRow({ id, label, hint, wide = false, children }: SettingRowProps) {
  return (
    <div className={`setting-row${wide ? ' setting-row--wide' : ''}`} data-setting={id}>
      <span className="setting-row__text">
        <span className="setting-row__label">{label}</span>
        {hint ? <span className="setting-row__hint">{hint}</span> : null}
      </span>
      <div className="setting-row__control">{children}</div>
    </div>
  );
}

interface ModalProps {
  open: boolean;
  onClose: () => void;
  labelledBy: string;
  className?: string;
  width?: number | string;
  /** Raise above another open dialog when one modal opens from inside another.
   *  Antd portals all share the same default z-index and stack by mount order,
   *  so a dialog first opened earlier in the session would otherwise stay
   *  underneath a detail dialog opened later. Selects inside the modal inherit
   *  this value through antd's z-index context and keep their popups on top. */
  zIndex?: number;
  children: ReactNode;
}

/**
 * antd's modal supplies the mask, centring, motion and focus trap; the panel
 * inside stays the app's own, so every dialog keeps its head/body/foot layout.
 *
 * rc-dialog only reaches for focus once its open animation ends, and only when
 * focus is not already inside — so the `[data-autofocus]` field is claimed
 * immediately and `afterOpenChange` just makes sure it sticks.
 */
export function Modal({
  open,
  onClose,
  labelledBy,
  className = '',
  width,
  zIndex,
  children,
}: ModalProps) {
  const layerRef = useRef<HTMLDivElement>(null);

  // Any dialog can carry an "unlock Pro" shortcut that leads to the licence
  // page. Once that navigation happens, this dialog must step aside or its
  // mask covers the page it just linked to. The store's counter is the signal;
  // the ref skips the initial mount so a dialog never closes itself on open.
  const licenseNavSeq = useUiStore((state) => state.licenseNavSeq);
  const seenLicenseNav = useRef(licenseNavSeq);
  useEffect(() => {
    if (licenseNavSeq === seenLicenseNav.current) {
      return;
    }
    seenLicenseNav.current = licenseNavSeq;
    onClose();
  }, [licenseNavSeq, onClose]);

  const focusMarked = useCallback(() => {
    layerRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, []);

  useEffect(() => {
    if (open) {
      focusMarked();
    }
  }, [open, focusMarked]);

  return (
    <AntdModal
      open={open}
      onCancel={onClose}
      footer={null}
      closable={false}
      centered
      width={width}
      zIndex={zIndex}
      className={`modal ${className}`.trim()}
      aria-labelledby={labelledBy}
      afterOpenChange={(next) => {
        if (next) {
          focusMarked();
        }
      }}
    >
      {/* display: contents, so the panel stays the layout box it always was. */}
      <div className="modal__layer" ref={layerRef}>
        {children}
      </div>
    </AntdModal>
  );
}

interface VersionBranchIconProps {
  size?: number | string;
  'aria-hidden'?: boolean | 'true' | 'false';
}

/** The version-control glyph: a blue tip on a two-way grey commit line. */
export function VersionBranchIcon({ size = 16, ...rest }: VersionBranchIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden={rest['aria-hidden']}
    >
      <path
        d="M6 6.5v10.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M6 13h4c3.5 0 4.5-1 5-5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="17.5" cy="5.5" r="2.5" stroke="currentColor" strokeWidth="2" />
      <circle cx="6" cy="20.5" r="2.5" stroke="currentColor" strokeWidth="2" />
      <circle cx="6" cy="3.5" r="2.5" stroke="#4280ED" strokeWidth="2" />
    </svg>
  );
}

export function BrandMark({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3.4" y="3.4" width="17.2" height="17.2" rx="4" />
      <circle cx="12" cy="10.2" r="3.3" />
      <path d="M12 13.5v5.3M12 16.6h2.5" />
    </svg>
  );
}

/** The directory mark, taken as given rather than redrawn: the 32×32 PNG the
 *  user supplied, whose folder fills 28×23 of that box. Vite inlines a file
 *  this small as a data URI, so it never leaves `'self'` and needs nothing
 *  from the asset protocol. Its colours are the icon's own, which is what keeps
 *  a folder looking like a folder in either display mode and stops it answering
 *  the hover or selection of the row it sits in. `image` is the picture the
 *  reader chose in place of it, which stands in at the same size and keeps its
 *  own proportions; `size` is the square it is fitted into. */
export function FolderGlyph({
  size = 18,
  image = null,
}: {
  size?: number;
  image?: string | null;
}) {
  return (
    <img
      className={image ? 'folder-glyph__image' : undefined}
      src={image ?? folderIcon}
      width={size}
      height={size}
      alt=""
      draggable={false}
    />
  );
}

/** The database mark: the cylinder the user drew — an open top, two shelves,
 *  rounded feet — redrawn on the same 24 grid and with the same stroke as the
 *  icons beside it rather than shipped as a picture. A bitmap carries its own
 *  colours and so reads at a fixed weight on either theme — a pale block on the
 *  dark one, a white one that vanished on the light — while these strokes take
 *  the ink of the row they sit in and sit under the chevron and the tools as one
 *  of the same family. `size` is the square it is fitted into. `visited` says
 *  this database has been opened at least once: the body then takes a faint
 *  fill, so a column of databases reports which ones the panel has already read
 *  without a second mark in the row. `image` is the picture the reader chose in
 *  place of the drawn mark, and `color` the tint they chose for it — the picture
 *  answers with its own colours, so the tint then steps aside. The bitmaps that
 *  came before stay in assets, unused. */
export function DbGlyph({
  size = 16,
  visited = false,
  image = null,
  color = null,
}: {
  size?: number;
  visited?: boolean;
  image?: string | null;
  color?: string | null;
}) {
  if (image) {
    return (
      <img
        className="db-glyph__image"
        src={image}
        width={size}
        height={size}
        alt=""
        draggable={false}
      />
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={visited ? 1.9 : 1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={color ? { color } : undefined}
      aria-hidden="true"
    >
      {/* The whole can, washed in the row's ink before its own lines are laid
          over it, so a read database still shows its shelves through the fill. */}
      {visited ? (
        <path
          d="M4 5.6c0-1.657 3.582-3 8-3s8 1.343 8 3v12.8c0 1.657-3.582 3-8 3s-8-1.343-8-3z"
          fill="currentColor"
          fillOpacity={0.16}
          stroke="none"
        />
      ) : null}
      {/* The two walls between the rims. */}
      <path d="M4 5.6v12.8c0 1.657 3.582 3 8 3s8-1.343 8-3V5.6" />
      {/* The open top, and the shelves read through it. */}
      <ellipse cx="12" cy="5.6" rx="8" ry="2.9" />
      <path d="M4 9.87c0 1.657 3.582 3 8 3s8-1.343 8-3" />
      <path d="M4 14.13c0 1.657 3.582 3 8 3s8-1.343 8-3" />
    </svg>
  );
}

/** The exchange mark: the pair of arrows over a slot, the user's own drawing of
 *  something going out and something coming back, redrawn as strokes on the
 *  same 24 grid as the icons beside it. A picture of it was tried first, but a
 *  bitmap carries its own fixed grey and blurs at this size; strokes take the
 *  colour of the button they sit in and stay sharp on either theme. `size` is
 *  the square it is fitted into. */
export function TransferGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 6.5 7 3 10.5 6.5" />
      <path d="M7 3v9" />
      <path d="M13.5 8.5 17 12 20.5 8.5" />
      <path d="M17 12V3" />
      <rect x="3" y="15" width="18" height="6" rx="2" />
    </svg>
  );
}

/** The fold mark: the solid triangle the user supplied, base to the left and
 *  point to the right, turned a quarter down once open. It is painted through
 *  a mask rather than shown as a picture — see `.caret` in app.css for why —
 *  so `size` is the square it is fitted into and the colour comes from the row
 *  around it. */
export function Caret({ open = false, size = 6 }: { open?: boolean; size?: number }) {
  return (
    <i
      className={`caret${open ? ' caret--open' : ''}`}
      style={{ '--caret-size': `${size}px` } as CSSProperties}
      aria-hidden="true"
    />
  );
}

/**
 * The live-update mark the operator chose: a chart board with a rising line
 * and its nodes, on a short base. Drawn here because the icon set has no
 * single glyph for that shape; it keeps the same stroke and colour contract as
 * the lucide icons beside it.
 */
export function LiveUpdateIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="14" rx="2" />
      <path d="m7 14 3.5-3.5 2.5 2 4-5" />
      <circle cx="7" cy="14" r="1" fill="currentColor" stroke="none" />
      <circle cx="10.5" cy="10.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="13" cy="12.5" r="1" fill="currentColor" stroke="none" />
      <circle cx="17" cy="7.5" r="1" fill="currentColor" stroke="none" />
      <path d="M8 21h8" />
    </svg>
  );
}

export type BadgeTone = 'accent' | 'muted' | 'success' | 'warning' | 'danger';

const TAG_COLOR: Record<BadgeTone, string | undefined> = {
  // The emphasised chip is antd's `processing` preset: the primary hue as a
  // tinted background, which is what the app asks for wherever a badge marks
  // something live rather than merely neutral.
  accent: 'processing',
  muted: undefined,
  success: 'success',
  warning: 'warning',
  danger: 'error',
};

export function Badge({ children, tone = 'accent' }: { children: ReactNode; tone?: BadgeTone }) {
  return (
    <Tag className={`badge badge--${tone}`} color={TAG_COLOR[tone]} bordered={false}>
      {children}
    </Tag>
  );
}

export interface CursorMenuAction {
  key: string;
  label: string;
  icon?: ReactNode;
  run: () => void;
  /** An action that destroys something; antd paints the row red. */
  danger?: boolean;
  /** A line that explains rather than acts: it cannot be chosen. */
  hint?: boolean;
}

/** A hairline between groups of actions: it names nothing and cannot be chosen. */
export interface CursorMenuDivider {
  key: string;
  divider: true;
}

export type CursorMenuItem = CursorMenuAction | CursorMenuDivider;

interface CursorMenuProps {
  /** Viewport point the menu is parked at — usually where the cursor was. */
  x: number;
  y: number;
  items: CursorMenuItem[];
  onClose: () => void;
  /** Names the popup for a screen reader; the trigger usually has no text. */
  ariaLabel?: string;
}

/**
 * A menu opened at a point, which is what a right-click leaves behind.
 *
 * antd's dropdown owns the portal, the placement, the clamping to the window
 * and the outside click. What it cannot know is where the cursor was, so the
 * trigger is a 1px box parked at that point and the menu aligns to it.
 */
export function CursorMenu({ x, y, items, onClose, ariaLabel }: CursorMenuProps) {
  const menuItems: MenuProps['items'] = useMemo(
    () =>
      items.map((item) =>
        'divider' in item
          ? { key: item.key, type: 'divider' as const }
          : {
              key: item.key,
              label: item.label,
              icon: item.icon,
              danger: item.danger,
              disabled: item.hint,
              className: item.hint ? 'cursor-menu__hint' : undefined,
            },
      ),
    [items],
  );

  // Escape is the one dismissal a context menu does not get from antd.
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <Dropdown
      open
      trigger={['contextMenu']}
      onOpenChange={(next) => {
        if (!next) {
          onClose();
        }
      }}
      menu={{
        items: menuItems,
        selectable: false,
        onClick: ({ key }) => {
          // The menu is open because a point was named, not because a trigger
          // was pressed: antd has nothing to close it with, so it closes here
          // after the chosen item has run.
          const chosen = items.find((item) => item.key === key);
          if (chosen && !('divider' in chosen)) {
            chosen.run();
          }
          onClose();
        },
      }}
      overlayClassName="cursor-menu"
    >
      <span className="menu-anchor" style={{ left: x, top: y }} aria-label={ariaLabel} />
    </Dropdown>
  );
}

/**
 * The colour a connection was marked with, handed to its surfaces as the
 * variables they paint with. `--conn-on` is the ink a solid fill of that colour
 * carries: the palette holds a pale amber and a grey beside its deep hues, so
 * white is not readable on all of them.
 */
export function markerStyle(color: string | null): CSSProperties | undefined {
  if (!color) {
    return undefined;
  }
  return { '--conn-color': color, '--conn-on': markerInk(color) } as CSSProperties;
}

/** Whether a marker fill takes white text or the app's near-black. */
function markerInk(color: string): string {
  const hex = color.replace('#', '');
  if (hex.length !== 6) {
    return '#ffffff';
  }
  const value = Number.parseInt(hex, 16);
  const red = (value >> 16) & 0xff;
  const green = (value >> 8) & 0xff;
  const blue = value & 0xff;
  // Rec. 601 weights tell the palette's pale hues from its deep ones, which is
  // all this decides; the true ratio would want sRGB linearisation.
  return (red * 299 + green * 587 + blue * 114) / 255000 > 0.62 ? '#1f2328' : '#ffffff';
}

export interface SelectOption {
  value?: number | string;
  /** A node is allowed: a choice can carry its colour dot into both box and popup. */
  label: ReactNode;
  /** A choice the list shows but this key cannot ask for, greyed in the popup. */
  disabled?: boolean;
  /** A heading's own popup title; the heading node can be a bare hairline rule. */
  title?: string;
  /** Present on a heading: the choices grouped under it, rendered in order. */
  options?: SelectOption[];
}

interface SelectProps {
  /** Left unset where a flow refuses to run until the choice is made. */
  value?: number | string;
  options: SelectOption[];
  /** Shown in place of a value, never as one. */
  placeholder?: string;
  /** Omitted for a select that only reports state, such as a locked mode. */
  onChange?: (value: number | string) => void;
  id?: string;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
  /** `small` is the dense measure a row of tools keeps around itself. */
  size?: 'small' | 'middle' | 'large';
  /** Wraps the option list, e.g. to put a heading above it. */
  popupRender?: (menu: ReactNode) => ReactNode;
  popupClassName?: string;
  /** `false` sizes the menu to its content instead of the field. */
  popupMatchSelectWidth?: boolean | number;
  /** How tall the option list grows before it scrolls (antd defaults to 256). */
  listHeight?: number;
  /** Controlled visibility, for a menu whose own content closes it. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * antd's select. It takes the same `{ value, label }[]` the app was already
 * passing, and replaces the OS popup with a themed, scrollable menu.
 */
export function Select({
  value,
  options,
  placeholder,
  onChange,
  id,
  ariaLabel,
  className = '',
  disabled = false,
  size,
  popupRender,
  popupClassName,
  popupMatchSelectWidth,
  listHeight,
  open,
  onOpenChange,
}: SelectProps) {
  return (
    <AntdSelect
      id={id}
      aria-label={ariaLabel}
      className={`select ${className}`.trim()}
      value={value}
      placeholder={placeholder}
      options={options}
      disabled={disabled}
      size={size}
      suffixIcon={<ChevronDown size={14} />}
      popupRender={popupRender as ComponentProps<typeof AntdSelect>['popupRender']}
      classNames={popupClassName ? { popup: { root: popupClassName } } : undefined}
      popupMatchSelectWidth={popupMatchSelectWidth}
      listHeight={listHeight}
      open={open}
      onOpenChange={onOpenChange}
      onChange={onChange ? (next) => onChange(next as number | string) : undefined}
    />
  );
}
