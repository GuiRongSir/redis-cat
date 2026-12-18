import { AutoComplete, InputNumber } from 'antd';
import { Minus, Plus } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { IconButton, SettingRow, Switch } from './ui';
import { EDITOR_FONTS, editorFontFamily } from '../lib/editorFonts';
import {
  EDITOR_FONT_SIZE_MAX,
  EDITOR_FONT_SIZE_MIN,
  clampEditorFontSize,
  useUiStore,
} from '../store/ui';

/**
 * The payload editors' typography, and the three things about their surface a
 * reader may want gone: the gutter, the fold chevrons, the link hand.
 *
 * Both fields commit on a pick, Enter or leaving them. Typing a name letter by
 * letter would otherwise restyle the editors on every keystroke, and typing `1`
 * on the way to `14` would be clamped to the minimum before the `4` arrives.
 */
export function EditorSettings() {
  const { t } = useTranslation();
  const editorFont = useUiStore((state) => state.editorFont);
  const editorFontSize = useUiStore((state) => state.editorFontSize);
  const editorLineNumbers = useUiStore((state) => state.editorLineNumbers);
  const editorFolding = useUiStore((state) => state.editorFolding);
  const editorLinks = useUiStore((state) => state.editorLinks);
  const setEditorFont = useUiStore((state) => state.setEditorFont);
  const setEditorFontSize = useUiStore((state) => state.setEditorFontSize);
  const setEditorLineNumbers = useUiStore((state) => state.setEditorLineNumbers);
  const setEditorFolding = useUiStore((state) => state.setEditorFolding);
  const setEditorLinks = useUiStore((state) => state.setEditorLinks);

  const [fontDraft, setFontDraft] = useState(editorFont ?? '');
  const [sizeDraft, setSizeDraft] = useState<number | null>(editorFontSize);

  // The store is the one copy: a change made elsewhere lands back in both fields.
  useEffect(() => setFontDraft(editorFont ?? ''), [editorFont]);
  useEffect(() => setSizeDraft(editorFontSize), [editorFontSize]);

  const commitFont = (raw: string) => {
    const next = raw.trim();
    setFontDraft(next);
    setEditorFont(next || null);
  };

  const commitSize = (raw: number | null) => {
    const next = clampEditorFontSize(raw ?? editorFontSize);
    setSizeDraft(next);
    setEditorFontSize(next);
  };

  const stepSize = (delta: number) => commitSize(editorFontSize + delta);

  // Each name is drawn in its own face, so the list answers "what would this
  // look like" before the pick commits.
  const fontOptions = useMemo(
    () =>
      EDITOR_FONTS.map((name) => ({
        value: name,
        label: (
          <span
            className="settings__font-option"
            style={{ fontFamily: editorFontFamily(name) }}
          >
            {name}
          </span>
        ),
      })),
    [],
  );

  return (
    <>
      <SettingRow id="editorFont" label={t('settings.editorFont')}>
        <AutoComplete
          id="settings-editor-font"
          className="settings__font"
          value={fontDraft}
          options={fontOptions}
          placeholder={t('settings.editorFontPlaceholder')}
          // Typing narrows the list: rc-select runs AutoComplete in combobox
          // mode, where it switches filtering off unless one is given. Matching
          // the name here rather than through `optionFilterProp` keeps the
          // styled label out of it — a face is picked by the name typed, not by
          // what its row renders.
          filterOption={(input, option) =>
            String(option?.value ?? '')
              .toLowerCase()
              .includes(input.trim().toLowerCase())
          }
          // The list is wider than the field: a face is judged by its name in
          // its own shape, not by the first eleven characters of it.
          popupMatchSelectWidth={false}
          listHeight={280}
          onChange={(next) => setFontDraft(next)}
          onSelect={(next) => commitFont(String(next))}
          onBlur={() => commitFont(fontDraft)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              commitFont(fontDraft);
            }
          }}
        />
      </SettingRow>

      <SettingRow id="editorFontSize" label={t('settings.editorFontSize')}>
        <div className="settings__stepper">
          <IconButton
            label={t('settings.editorFontSmaller')}
            disabled={editorFontSize <= EDITOR_FONT_SIZE_MIN}
            onClick={() => stepSize(-1)}
          >
            <Minus size={14} />
          </IconButton>
          <InputNumber
            id="settings-editor-font-size"
            className="settings__size"
            value={sizeDraft}
            min={EDITOR_FONT_SIZE_MIN}
            max={EDITOR_FONT_SIZE_MAX}
            step={1}
            controls={false}
            onChange={(value) => setSizeDraft(value === null ? null : Number(value))}
            onBlur={() => commitSize(sizeDraft)}
            onPressEnter={() => commitSize(sizeDraft)}
          />
          <IconButton
            label={t('settings.editorFontLarger')}
            disabled={editorFontSize >= EDITOR_FONT_SIZE_MAX}
            onClick={() => stepSize(1)}
          >
            <Plus size={14} />
          </IconButton>
        </div>
      </SettingRow>

      <SettingRow id="editorLineNumbers" label={t('settings.editorLineNumbers')}>
        <Switch
          id="settings-editor-line-numbers"
          label={t('settings.editorLineNumbers')}
          checked={editorLineNumbers}
          onChange={setEditorLineNumbers}
        />
      </SettingRow>
      <SettingRow id="editorFolding" label={t('settings.editorFolding')}>
        <Switch
          id="settings-editor-folding"
          label={t('settings.editorFolding')}
          checked={editorFolding}
          onChange={setEditorFolding}
        />
      </SettingRow>
      <SettingRow id="editorLinks" label={t('settings.editorLinks')}>
        <Switch
          id="settings-editor-links"
          label={t('settings.editorLinks')}
          checked={editorLinks}
          onChange={setEditorLinks}
        />
      </SettingRow>
    </>
  );
}
