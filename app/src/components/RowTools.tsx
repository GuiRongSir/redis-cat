import { useState } from 'react';
import { Check, Copy, Plus, RotateCw, Trash2 } from 'lucide-react';

import { copyToClipboard } from '../lib/clipboard';

interface RowToolsProps {
  /** Key name, or `prefix*` pattern for a folder, put on the clipboard. */
  value: string;
  copyLabel: string;
  /** Opens the create form with this row's own prefix written in. */
  onCreate?: () => void;
  createLabel?: string;
  onRefresh?: () => void;
  refreshLabel?: string;
  onRemove?: () => void;
  removeLabel?: string;
}

/**
 * Action strip on a browse row: create a key under this node, refresh one node,
 * copy its key name or subtree pattern, delete the data below it. It only
 * appears on the hovered or focused row and swallows the click, so a tool never
 * doubles as a fold/select gesture.
 */
export function RowTools({
  value,
  copyLabel,
  onCreate,
  createLabel,
  onRefresh,
  refreshLabel,
  onRemove,
  removeLabel,
}: RowToolsProps) {
  const [copied, setCopied] = useState(false);

  function copy() {
    // copyToClipboard already surfaces the "copied" toast; the icon swap is a
    // quiet, immediate secondary confirmation right on the row.
    void copyToClipboard(value).then((ok) => {
      if (ok) {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      }
    });
  }

  return (
    <div
      className="tree-row__tools"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {onCreate ? (
        <button
          type="button"
          className="tree-row__tool"
          data-tooltip={createLabel}
          aria-label={createLabel}
          onClick={onCreate}
        >
          <Plus size={12} aria-hidden="true" />
        </button>
      ) : null}
      {onRefresh ? (
        <button
          type="button"
          className="tree-row__tool"
          data-tooltip={refreshLabel}
          aria-label={refreshLabel}
          onClick={onRefresh}
        >
          <RotateCw size={12} aria-hidden="true" />
        </button>
      ) : null}
      <button
        type="button"
        className={`tree-row__tool${copied ? ' tree-row__tool--done' : ''}`}
        data-tooltip={copyLabel}
        aria-label={copyLabel}
        onClick={copy}
      >
        {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      </button>
      {onRemove ? (
        <button
          type="button"
          className="tree-row__tool tree-row__tool--danger"
          data-tooltip={removeLabel}
          aria-label={removeLabel}
          onClick={onRemove}
        >
          <Trash2 size={12} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
