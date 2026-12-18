import { useEffect, useState } from 'react';
import { Input } from 'antd';
import { useTranslation } from 'react-i18next';

import { parseJumpPage } from '../lib/pagination';

interface PageJumpProps {
  /** One-based current page. */
  page: number;
  pageCount: number;
  /** Called with the one-based target when the typed page is valid and different. */
  onPage: (page: number) => void;
  /** Tooltip explaining the page position, e.g. "第 {{page}} / {{total}} 页". */
  info?: string;
  disabled?: boolean;
  /** Extra class for the input, so the control blends into each pager. */
  className?: string;
}

/**
 * Editable "current / total" page indicator: type a page and press Enter to
 * jump. Shared by the pager strips that previously showed a plain page label.
 */
export function PageJump({ page, pageCount, onPage, info, disabled, className }: PageJumpProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(String(page));

  useEffect(() => {
    setDraft(String(page));
  }, [page]);

  function jump() {
    if (disabled) return;
    const next = parseJumpPage(draft, pageCount, page);
    setDraft(String(next));
    if (next !== page) {
      onPage(next);
    }
  }

  return (
    <form
      className="page-jump"
      onSubmit={(event) => {
        event.preventDefault();
        jump();
      }}
    >
      <Input
        className={`page-jump__input mono${className ? ` ${className}` : ''}`}
        variant="borderless"
        type="text"
        inputMode="numeric"
        value={draft}
        aria-label={t('value.jumpTo')}
        data-tooltip={info}
        disabled={disabled}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => setDraft(String(page))}
      />
      <span className="page-jump__total mono">/ {pageCount}</span>
    </form>
  );
}
