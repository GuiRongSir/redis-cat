import { FileText } from 'lucide-react';

import keyIcon from '../assets/key.png';
import { typeGlyph } from '../lib/keyType';
import type { KeyType } from '../lib/types';
import { useUiStore } from '../store/ui';

interface KeyMarkProps {
  /** The key's type; `null` when the row could not read one. */
  type: KeyType | null;
}

/**
 * What a key row leads with, drawn the way the settings ask for.
 *
 * All four styles fill the same 20px column, so a name starts at one place
 * whichever one is chosen. Only two of them need the type to say anything: a
 * row whose type could not be read keeps the file glyph there, while a dot and
 * the shared key still have something to show and show it.
 *
 * The dot takes its hue from the same tokens the type pill uses, so it is a
 * colour already attached to that type everywhere else. The key is the picture
 * the user supplied, in its own colour — one mark for every row is exactly
 * what that style is for, and it stays a picture rather than a mask so the
 * gold does not turn into the row's ink.
 */
export function KeyMark({ type }: KeyMarkProps) {
  const iconStyle = useUiStore((state) => state.keyIconStyle);
  // An unread type is spelled `none` by the search rows; it is the absence of
  // an answer, so it is not worth a tooltip of its own.
  const label = type && type !== 'none' ? type : undefined;

  if (iconStyle === 'dot') {
    return (
      <span className="tree-row__mark" title={label}>
        <span className={`tree-row__dot${type ? ` tree-row__dot--${type}` : ''}`} />
      </span>
    );
  }

  if (iconStyle === 'key') {
    return (
      <span className="tree-row__mark" title={label}>
        <img
          className="tree-row__key"
          src={keyIcon}
          width={18}
          height={18}
          alt=""
          draggable={false}
        />
      </span>
    );
  }

  if (!type) {
    return (
      <span className="tree-row__icon" aria-hidden="true">
        <FileText size={13} />
      </span>
    );
  }

  if (iconStyle === 'full') {
    return (
      <span
        className={`value-type tree-row__type tree-row__type--full value-type--${type}`}
        title={label}
      >
        {type}
      </span>
    );
  }

  return (
    <span className={`value-type tree-row__type value-type--${type}`} title={label}>
      {typeGlyph(type)}
    </span>
  );
}
