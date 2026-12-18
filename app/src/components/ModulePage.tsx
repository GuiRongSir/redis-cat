import { X } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useUiStore } from '../store/ui';
import { IconButton } from './ui';

interface ModulePageProps {
  /** Glyph identifying the module, set in the head's mark chip. */
  icon?: ReactNode;
  title: string;
  /** Short figure beside the title, e.g. how many records are in view. */
  meta?: ReactNode;
  /** One action kept with the identity block rather than among the tools. */
  titleTools?: ReactNode;
  /** Filters, search fields and actions, filling the head. */
  tools?: ReactNode;
  /**
   * Leave the head's identity block out — the mark, the title and the figure —
   * and let the tools start the row instead. A page whose whole head is one
   * toolbar reads its controls before it reads its own name, which the rail
   * icon already gave. The title still names the page for a screen reader.
   */
  toolsOnly?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Shell for the modules that take the whole main area: a head carrying the
 * module's identity and its tools, then a scroll body. The page steps aside
 * rather than unmounting the workspace behind it, so keys stay loaded and
 * scroll positions survive the visit.
 *
 * A module owns the top of the window, where the tab strip would be, so its
 * head is a "deep" drag region: the title and the space between tools move the
 * window, while every control in the row keeps its own click.
 */
export function ModulePage({
  icon,
  title,
  meta,
  titleTools,
  tools,
  toolsOnly = false,
  className = '',
  children,
}: ModulePageProps) {
  const { t } = useTranslation();
  const showWorkspace = useUiStore((state) => state.showWorkspace);

  // Escape leaves the page, unless a control inside already took the key —
  // a search field clears its own text first.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        showWorkspace();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showWorkspace]);

  return (
    <section className={`module${className ? ` ${className}` : ''}`} aria-label={title}>
      <header
        className={`module__head${toolsOnly ? ' module__head--tools' : ''}`}
        data-tauri-drag-region="deep"
      >
        {toolsOnly ? null : (
          <>
            <span className="module__mark" aria-hidden="true">
              {icon}
            </span>
            <h1 className="module__title">{title}</h1>
            {titleTools ? <span className="module__title-tools">{titleTools}</span> : null}
            {meta ? <span className="module__meta">{meta}</span> : null}
          </>
        )}
        {/* The tools are a control surface from end to end — selects and
            pickers built from plain `div`s included — so the head's drag ends
            where they begin. */}
        {tools ? (
          <div className="module__tools" data-tauri-drag-region="false">
            {tools}
          </div>
        ) : null}
        <IconButton className="module__close" label={t('module.close')} onClick={showWorkspace}>
          <X size={14} />
        </IconButton>
      </header>
      <div className="module__body">{children}</div>
    </section>
  );
}
