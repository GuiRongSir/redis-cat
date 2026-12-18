import type { ReactNode } from 'react';

interface ExpandedShelfProps {
  children: ReactNode;
}

/**
 * One database's expanded area in list mode. It always occupies the same share
 * of the viewport, whichever of the three shelves is shown, so switching tabs
 * never moves the databases below it. The shelf switch rides at its bottom.
 */
export function ExpandedShelf({ children }: ExpandedShelfProps) {
  return (
    <div className="db-expanded-shelf">
      <div className="db-expanded-shelf__content">{children}</div>
    </div>
  );
}
