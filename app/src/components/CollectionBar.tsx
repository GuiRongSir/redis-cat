import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { Input } from 'antd';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { parseJumpPage } from '../lib/pagination';
import { Button, IconButton } from './ui';

interface CollectionBarProps {
  /**
   * Control that owns the left end of the strip: a view switch, or the measure
   * a grid is filtered against. Omitted where the filter is the whole bar.
   */
  lead?: ReactNode;
  /** Control that sits at the right end beside the row action. */
  trail?: ReactNode;
  /**
   * Replacement for the plain find field. Value grids — the geo grid included —
   * pass the structured filter here; the consumer groups keep the legacy
   * in-page search.
   */
  filter?: ReactNode;
  /** In-page filter text, matched against every rendered column by the parent. */
  search?: string;
  onSearch?: (value: string) => void;
  /** Rows left after filtering, or null when no filter is active. */
  matched: number | null;
  /** Rows in the current paginated result (filtered count when filtering). */
  total: number;
  /** Original key length, shown beside the matched count when provided. */
  allTotal?: number;
  readOnly: boolean;
  /** Leaving this out hides the insert button: a grid with no row to insert has no use for it. */
  onInsert?: () => void;
  /** Bulk removal for keys whose rows are addressed by index. List keys only. */
  onDelete?: () => void;
  /** True while the next page is loading; the pager goes inert meanwhile. */
  paging: boolean;
  page: number;
  pageCount: number;
  onPage: (page: number) => void;
}

/**
 * One-line tool strip above a collection table: filter on the left, row actions
 * and the pager on the right. It replaces the old right-hand tools rail so the
 * grid gets the full width of the inspector, and it mirrors the string panel's
 * bar. A single row is deleted from the row itself; the list's bulk deletion
 * sits here because a window of rows has no one row to hang it from.
 */
export function CollectionBar({
  lead,
  trail,
  filter,
  search = '',
  onSearch,
  matched,
  total,
  allTotal,
  readOnly,
  onInsert,
  onDelete,
  paging,
  page,
  pageCount,
  onPage,
}: CollectionBarProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(String(page));

  useEffect(() => {
    setDraft(String(page));
  }, [page]);

  function jump(raw: string) {
    const next = parseJumpPage(raw, pageCount, page);
    setDraft(String(next));
    if (next !== page) {
      onPage(next);
    }
  }

  return (
    <div className="collection__bar">
      {lead}
      <div className={`collection__find${filter ? ' collection__find--filter' : ''}`}>
        {filter ?? (
          <>
            <Search size={12} aria-hidden="true" />
            <Input
              className="input collection__input mono"
              variant="borderless"
              type="text"
              value={search}
              spellCheck={false}
              autoComplete="off"
              placeholder={t('value.pageSearchPlaceholder')}
              aria-label={t('value.pageSearch')}
              onChange={(event) => onSearch?.(event.target.value)}
            />
            {search ? (
              <IconButton
                className="collection__clear"
                label={t('value.clearSearch')}
                onClick={() => onSearch?.('')}
              >
                <X size={11} />
              </IconButton>
            ) : null}
          </>
        )}
      </div>
      {matched != null ? (
        <span className="collection__match mono">
          {matched} / {allTotal ?? total}
        </span>
      ) : null}

      <div className="collection__tools">
        {trail}
        {!readOnly && onInsert ? (
          <Button
            small
            icon={<Plus size={13} aria-hidden="true" />}
            disabled={paging}
            onClick={onInsert}
          >
            {t('value.insertRow')}
          </Button>
        ) : null}
        {!readOnly && onDelete ? (
          <Button
            small
            icon={<Trash2 size={13} aria-hidden="true" />}
            disabled={paging || total === 0}
            onClick={onDelete}
          >
            {t('value.deleteRow')}
          </Button>
        ) : null}

        {pageCount > 1 ? (
          <form
            className="collection__pager"
            onSubmit={(event) => {
              event.preventDefault();
              jump(draft);
            }}
          >
            <IconButton
              label={t('value.firstPage')}
              disabled={paging || page <= 1}
              onClick={() => onPage(1)}
            >
              <ChevronsLeft size={13} />
            </IconButton>
            <IconButton
              label={t('value.prevPage')}
              disabled={paging || page <= 1}
              onClick={() => onPage(page - 1)}
            >
              <ChevronLeft size={13} />
            </IconButton>
            <Input
              className="collection__page mono"
              variant="borderless"
              type="text"
              inputMode="numeric"
              value={draft}
              aria-label={t('value.jumpTo')}
              data-tooltip={t('value.pageInfo', { page, total: pageCount, count: total })}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => setDraft(String(page))}
            />
            <span className="collection__pages mono">/ {pageCount}</span>
            <IconButton
              label={t('value.nextPage')}
              disabled={paging || page >= pageCount}
              onClick={() => onPage(page + 1)}
            >
              <ChevronRight size={13} />
            </IconButton>
            <IconButton
              label={t('value.lastPage')}
              disabled={paging || page >= pageCount}
              onClick={() => onPage(pageCount)}
            >
              <ChevronsRight size={13} />
            </IconButton>
          </form>
        ) : null}
      </div>
    </div>
  );
}
