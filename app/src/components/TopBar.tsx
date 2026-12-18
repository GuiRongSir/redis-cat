import { useTranslation } from 'react-i18next';

import { isFullPagePanel, useUiStore } from '../store/ui';
import { IconButton } from './ui';

/**
 * Sidebar glyph drawn in lucide's 24px grid: a rounded frame with a solid
 * rail on the left (a quarter of the frame's width, inset from the edges),
 * matching the "window with sidebar" mark requested for the toggle.
 */
function SidebarToggleIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <rect x="5.5" y="6.5" width="4.5" height="11" rx="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/**
 * The thin strip above the left column that carries the app's name. It sits
 * under the traffic lights (the window uses an overlaid title bar), doubles as
 * the window's drag region and ends with the sidebar toggle.
 *
 * The region is "deep" so the whole strip drags the window, the name included —
 * a bare region only answers to clicks on the element itself, and nearly every
 * point of the strip is covered by the name or the toggle. Controls are still
 * controls: Tauri stops at a button before a drag begins.
 *
 * When the sidebar collapses the strip narrows to 65% of its expanded
 * footprint (see `.topbar--bare`), which still fits the standard insets: the
 * name, the 6px gap and the expand toggle clear the traffic lights at x=57
 * and stay within the strip's right edge with ~18px to spare. Both states
 * show the same window-with-sidebar glyph; the tooltip carries the direction.
 */
export function TopBar() {
  const { t } = useTranslation();
  const collapsed = useUiStore((state) => state.sidebarCollapsed);
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const ownsWidth = useUiStore((state) => isFullPagePanel(state.activePanel));

  // Full-page modules own the whole main area, so the strip gets out of the way.
  if (ownsWidth) {
    return null;
  }

  return (
    <div className={`topbar${collapsed ? ' topbar--bare' : ''}`} data-tauri-drag-region="deep">
      <span className="topbar__name">Redis Cat</span>
      <IconButton
        className="topbar__panel"
        label={t(collapsed ? 'topbar.showPanel' : 'topbar.hidePanel')}
        onClick={toggleSidebar}
      >
        <SidebarToggleIcon size={13} />
      </IconButton>
    </div>
  );
}
