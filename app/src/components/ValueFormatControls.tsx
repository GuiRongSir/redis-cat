import { Eye, Plus, Waypoints } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  decoderMenu,
  resolveDecoder,
  resolveViewer,
  viewerMenu,
} from '../lib/formatChoices';
import type { ViewerFormat } from '../lib/viewer';
import { useDecoderStore } from '../store/decoders';
import { useFormatChoiceStore } from '../store/formatChoices';
import { blankDecoder, DecoderDialog } from './DecoderDialog';
import { Select } from './ui';

interface Props {
  decoderId: string;
  viewerFormat: ViewerFormat;
  /** An editor holds unsaved text, so both choices are frozen until it settles. */
  locked: boolean;
  onDecoderChange: (id: string) => void;
  onViewerChange: (format: ViewerFormat) => void;
}

/**
 * Two persistent dropdowns at the bottom-right of the value display area, the
 * viewer format (text → presentation) first and the decoder (raw bytes → text)
 * last. They stay visible for every key type. Neither is drawn as a box — each
 * leads with the icon of what it decides, the pair is split by a rule, and each
 * names itself on hover. Each menu names itself at the top, and the decoder menu
 * carries the way in to a new custom decoder, so the choice can be extended
 * where it is being made.
 */
export function ValueFormatControls({
  decoderId,
  viewerFormat,
  locked,
  onDecoderChange,
  onViewerChange,
}: Props) {
  const { t } = useTranslation();
  const customDecoders = useDecoderStore((s) => s.decoders);
  const loadDecoders = useDecoderStore((s) => s.load);
  // What preferences leave switched on; a choice narrowed out of either list
  // reads as the locked one, so a remembered decoder cannot outlive its switch.
  const enabledDecoders = useFormatChoiceStore((s) => s.decoders);
  const enabledViewers = useFormatChoiceStore((s) => s.viewers);
  // The order the reader dragged the lists into; the menus keep it.
  const decoderOrder = useFormatChoiceStore((s) => s.decoderOrder);
  const viewerOrder = useFormatChoiceStore((s) => s.viewerOrder);
  const [adding, setAdding] = useState(false);
  const [decoderOpen, setDecoderOpen] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);

  // The settings section loads this list as well; a value opened first still
  // needs it before the menu can offer anything custom.
  useEffect(() => {
    if (useDecoderStore.getState().loading) void loadDecoders();
  }, [loadDecoders]);

  const decoderOptions = useMemo(() => {
    const builtins = decoderMenu(decoderOrder, enabledDecoders).map((id) => ({
      value: id,
      label: t(`decoders.${id}`),
    }));
    const customs = customDecoders.map((d) => ({
      value: d.id,
      label: d.name,
    }));
    if (customs.length === 0) {
      return builtins;
    }
    // What the app ships and what the person wrote are two kinds of choice.
    // A custom list opens its own group, whose heading is only a hairline —
    // the rule between the two kinds, not a caption for either.
    return [
      ...builtins,
      {
        label: <span className="value-format-menu__rule" aria-hidden="true" />,
        title: '',
        options: customs,
      },
    ];
  }, [customDecoders, decoderOrder, enabledDecoders, t]);

  const viewerOptions = useMemo(
    () =>
      viewerMenu(viewerOrder, enabledViewers).map((f) => ({
        value: f,
        label: t(`viewers.${f}`),
      })),
    [enabledViewers, t, viewerOrder],
  );

  const decoderPopup = useMemo(
    () => (menu: ReactNode) => (
      <div className="value-format-menu">
        <div className="value-format-menu__head">{t('value.decoderMenuTitle')}</div>
        {menu}
        {/* The way in for a new decoder sits after the list it would join: the
            choices first, then the one action among them. */}
        <button
          type="button"
          className="value-format-menu__add"
          onClick={() => {
            setDecoderOpen(false);
            setAdding(true);
          }}
        >
          <Plus size={12} aria-hidden="true" />
          <span>{t('value.addDecoder')}</span>
        </button>
      </div>
    ),
    [t],
  );

  const viewerPopup = useMemo(
    () => (menu: ReactNode) => (
      <div className="value-format-menu">
        <div className="value-format-menu__head">{t('value.viewerMenuTitle')}</div>
        {menu}
      </div>
    ),
    [t],
  );

  // Neither default touches the payload: `raw` shows the text as it was read and
  // `none` leaves the bytes alone. Anything else is a reading produced for the
  // screen, so that field is marked — the pair otherwise looks the same whether
  // the value on show is the stored one or a decoding of it.
  const viewerMarked = viewerFormat !== 'raw';
  const decoderMarked = decoderId !== 'none';

  return (
    <div className="value-format-controls">
      {/* Each field carries its own name only on hover, so the bar stays a pair
          of words split by a rule rather than two boxed form controls. The icon
          is the only standing label: it sits inside the field's own surface but
          is painted above the select, which cannot be given a prefix of its own. */}
      <span
        className={`value-format-controls__field${
          viewerMarked ? ' value-format-controls__field--marked' : ''
        }`}
        data-tooltip={t('value.viewerLabel')}
      >
        <Eye size={12} className="value-format-controls__icon" aria-hidden="true" />
        <Select
          className="value-format-controls__select"
          size="small"
          ariaLabel={t('value.viewerLabel')}
          value={resolveViewer(viewerFormat, enabledViewers)}
          options={viewerOptions}
          disabled={locked}
          onChange={(v) => onViewerChange(v as ViewerFormat)}
          popupClassName="value-format-menu-popup"
          popupMatchSelectWidth={false}
          popupRender={viewerPopup}
          open={viewerOpen}
          onOpenChange={setViewerOpen}
        />
      </span>
      <span className="value-format-controls__divider" aria-hidden="true" />
      <span
        className={`value-format-controls__field${
          decoderMarked ? ' value-format-controls__field--marked' : ''
        }`}
        data-tooltip={t('value.decoderLabel')}
      >
        <Waypoints size={12} className="value-format-controls__icon" aria-hidden="true" />
        <Select
          className="value-format-controls__select"
          size="small"
          ariaLabel={t('value.decoderLabel')}
          value={resolveDecoder(decoderId, enabledDecoders)}
          options={decoderOptions}
          disabled={locked}
          onChange={(v) => onDecoderChange(v as string)}
          popupClassName="value-format-menu-popup"
          popupMatchSelectWidth={false}
          // The decoder list carries nine builtins plus whatever is custom, and
          // the add button below it; antd's default 256px would scroll it on
          // almost every open. Give it room to show the whole list at once.
          listHeight={360}
          popupRender={decoderPopup}
          open={decoderOpen}
          onOpenChange={setDecoderOpen}
        />
      </span>

      {adding ? (
        <DecoderDialog
          value={blankDecoder()}
          onClose={() => setAdding(false)}
          onSaved={(saved) => onDecoderChange(saved.id)}
        />
      ) : null}
    </div>
  );
}
