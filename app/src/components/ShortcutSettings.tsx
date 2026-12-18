import { RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  comboFromEvent,
  formatCombo,
  type ShortcutId,
} from '../lib/shortcuts';
import { useShortcutStore } from '../store/shortcuts';
import { Button } from './ui';

const EDITABLE: { id: ShortcutId; labelKey: string }[] = [
  { id: 'newConnection', labelKey: 'settingsCenter.shortcutNew' },
  { id: 'commandPalette', labelKey: 'settingsCenter.shortcutPalette' },
];

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

/** One editable binding: click to record a combination, with conflict feedback. */
function ShortcutRow({ id, labelKey }: { id: ShortcutId; labelKey: string }) {
  const { t } = useTranslation();
  const combo = useShortcutStore((state) => state.shortcuts[id]);
  const capturing = useShortcutStore((state) => state.capturing);
  const setCapturing = useShortcutStore((state) => state.setCapturing);
  const setShortcut = useShortcutStore((state) => state.setShortcut);
  const [conflict, setConflict] = useState(false);
  const recording = capturing === id;

  useEffect(() => {
    if (!recording) return;
    function onKeyDown(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      const next = comboFromEvent(event);
      // Require a modifier so a plain letter never fires while typing elsewhere.
      if (!next || (!next.includes('mod') && !next.includes('alt'))) return;
      setConflict(!setShortcut(id, next));
      setCapturing(null);
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [recording, id, setShortcut, setCapturing]);

  return (
    <div className="settings-center__row">
      <span>{t(labelKey)}</span>
      <div className="settings-center__edit">
        {conflict ? (
          <span className="settings-center__conflict">{t('settingsCenter.shortcutConflict')}</span>
        ) : null}
        <button
          type="button"
          className={`settings-center__keys mono${recording ? ' is-recording' : ''}`}
          onClick={() => {
            setConflict(false);
            setCapturing(recording ? null : id);
          }}
          aria-label={t('settingsCenter.shortcutRecord')}
        >
          {recording ? t('settingsCenter.shortcutRecording') : formatCombo(combo, isMac)}
        </button>
      </div>
    </div>
  );
}

/**
 * Keyboard shortcut preferences, shown as a group inside Preferences. Click a
 * binding to record a new one; a combination already in use is refused.
 */
export function ShortcutSettings() {
  const { t } = useTranslation();
  const resetShortcuts = useShortcutStore((state) => state.resetShortcuts);

  return (
    <>
      <div className="settings-center__head">
        <div>
          <h2 className="settings-center__title">{t('settingsCenter.shortcuts')}</h2>
          <p className="settings-center__lead">{t('settingsCenter.shortcutsLead')}</p>
        </div>
        <Button icon={<RotateCcw size={13} />} onClick={resetShortcuts}>
          {t('settingsCenter.shortcutReset')}
        </Button>
      </div>
      <div className="settings-center__card">
        {EDITABLE.map(({ id, labelKey }) => (
          <ShortcutRow key={id} id={id} labelKey={labelKey} />
        ))}
        <div className="settings-center__row">
          <span>{t('settingsCenter.shortcutClose')}</span>
          <kbd className="settings-center__keys mono">Esc</kbd>
        </div>
      </div>
    </>
  );
}
