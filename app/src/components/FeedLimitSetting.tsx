import { Dropdown } from 'antd';
import { Settings, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { LimitField } from './LimitField';
import { IconButton } from './ui';

interface FeedLimitSettingProps {
  /** The popup's heading. */
  title: string;
  keepLabel: string;
  unitLabel: string;
  /** The line under the field, carrying the accepted range. */
  hint: string;
  /** What the feed holds now; the store's answer, not this popup's. */
  limit: number;
  max: number;
  onChange: (limit: number) => void;
  /** Set while the figure differs from the page's own default. */
  modified: boolean;
}

/**
 * How many rows a feed keeps, behind the rail's last button.
 *
 * The two transcripts that can outrun the interface — the command stream and
 * the message feed — decide their size the way the notification page does: a
 * typed figure, a bound read under it, and the store as the only place the
 * number settles. The card fits the one decision it holds, so it is drawn as a
 * small panel of its own rather than the subscription page's rail of groups.
 */
export function FeedLimitSetting({
  title,
  keepLabel,
  unitLabel,
  hint,
  limit,
  max,
  onChange,
  modified,
}: FeedLimitSettingProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  // Escape is claimed while the card is up, so the key closes the card rather
  // than the module page behind it.
  useEffect(() => {
    if (!open) {
      return;
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  return (
    <Dropdown
      open={open}
      trigger={['click']}
      placement="bottomRight"
      onOpenChange={setOpen}
      popupRender={() => (
        <div className="feed-set" role="dialog" aria-label={title}>
          <div className="feed-set__head">
            <span className="feed-set__title">{title}</span>
            <IconButton label={t('common.close')} onClick={() => setOpen(false)}>
              <X size={13} aria-hidden="true" />
            </IconButton>
          </div>
          <div className="feed-set__body">
            <LimitField
              label={keepLabel}
              unit={unitLabel}
              limit={limit}
              max={max}
              onChange={onChange}
            />
            <p className="ksn-set__hint">{hint}</p>
          </div>
        </div>
      )}
    >
      {/* antd puts its ref on the trigger, so the button rides inside a host
          element: the button keeps the look, the span carries the position. */}
      <span className="ksn-set__anchor">
        <IconButton
          label={title}
          className={modified ? 'ksn-set__toggle is-narrowed' : 'ksn-set__toggle'}
          aria-expanded={open}
        >
          <Settings size={14} aria-hidden="true" />
        </IconButton>
      </span>
    </Dropdown>
  );
}