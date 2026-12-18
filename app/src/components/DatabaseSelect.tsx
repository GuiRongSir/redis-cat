import { Input } from 'antd';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { DB_PAGE, dbMenu, MAX_DB } from '../lib/keyspace';
import { Select, type SelectOption } from './ui';

interface DbPages {
  options: SelectOption[];
  /** Numbers the server keeps that the menu has not drawn yet. */
  more: number;
  /** Draw the next page, or null once every number is already there. */
  extend: (() => void) | null;
}

/**
 * The numbers a database picker offers so far. The arithmetic is `dbMenu`'s;
 * this only remembers how many pages have been asked for.
 */
export function useDbPages(max: number, held: number | number[]): DbPages {
  const [asked, setAsked] = useState(DB_PAGE);
  const menu = dbMenu(max, held, asked);
  return {
    options: menu.numbers.map((db) => ({ value: db, label: `db${db}` })),
    more: menu.more,
    extend: menu.extend ? () => setAsked(menu.shown + DB_PAGE) : null,
  };
}

interface DbPageFooterProps {
  pages: DbPages;
  /** A number chosen from the footer's own row. */
  onPick: (db: number) => void;
}

/**
 * The foot of a database menu: another page when there is one, and a field for
 * a number the pages have not reached. Both live inside the popup, so the list
 * neither closes under the pointer nor costs another click to reopen.
 */
export function DbPageFooter({ pages, onPick }: DbPageFooterProps) {
  const { t } = useTranslation();
  const [typed, setTyped] = useState('');
  const db = typed === '' ? null : Number(typed);
  const usable = db !== null && db <= MAX_DB;

  function apply() {
    if (db === null || db > MAX_DB) {
      return;
    }
    onPick(db);
    setTyped('');
  }

  return (
    <div className="db-page">
      {pages.extend ? (
        <button type="button" className="db-page__more" onClick={pages.extend}>
          {t('common.dbMore', { left: pages.more })}
        </button>
      ) : null}
      <div className="db-page__entry">
        <Input
          className="input mono db-page__input"
          type="text"
          inputMode="numeric"
          value={typed}
          aria-label={t('common.dbCustom')}
          placeholder={t('common.dbCustomHint')}
          onChange={(event) => setTyped(event.target.value.replace(/\D/g, '').slice(0, 3))}
          onKeyDown={(event) => {
            // The menu reads keys of its own; a number typed here is not one.
            event.stopPropagation();
            if (event.key === 'Enter') {
              event.preventDefault();
              apply();
            }
          }}
        />
        <button
          type="button"
          className="db-page__go"
          disabled={!usable}
          onClick={apply}
        >
          {t('common.dbCustomApply')}
        </button>
      </div>
    </div>
  );
}

interface DatabaseSelectProps {
  value?: number;
  onChange: (db: number) => void;
  /** Highest number this picker offers: a cluster offers only zero. */
  max: number;
  id?: string;
  ariaLabel?: string;
  /** Shown in place of a value, never as one. */
  placeholder?: string;
  className?: string;
  disabled?: boolean;
  size?: 'small' | 'middle' | 'large';
}

/** One database, drawn a page at a time with a field for the rest. */
export function DatabaseSelect({
  value,
  onChange,
  max,
  id,
  ariaLabel,
  placeholder,
  className,
  disabled,
  size,
}: DatabaseSelectProps) {
  const pages = useDbPages(max, value ?? 0);
  const [open, setOpen] = useState(false);

  return (
    <Select
      id={id}
      ariaLabel={ariaLabel}
      className={className}
      // The trigger is often a narrow column; the menu must not inherit that
      // measure, or the field below it shrinks to nothing.
      popupClassName="db-popup"
      value={value}
      options={pages.options}
      placeholder={placeholder}
      disabled={disabled}
      size={size}
      open={open}
      onOpenChange={setOpen}
      popupRender={(menu: ReactNode) => (
        <>
          {menu}
          <DbPageFooter
            pages={pages}
            onPick={(db) => {
              onChange(db);
              setOpen(false);
            }}
          />
        </>
      )}
      onChange={(next) => onChange(Number(next))}
    />
  );
}
