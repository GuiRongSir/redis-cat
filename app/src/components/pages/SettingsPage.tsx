import {
  Braces,
  ImagePlus,
  Keyboard,
  Monitor,
  Moon,
  Palette,
  RotateCcw,
  Search,
  Settings,
  Sun,
  Type,
} from 'lucide-react';
import { ColorPicker, Segmented, Slider } from 'antd';
import { useEffect, useRef, useState } from 'react';
import type { ComponentType, CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import { Button, DbGlyph, Modal, Select, SettingRow, Switch, VersionBranchIcon } from '../ui';
import { CustomDecoders } from '../CustomDecoders';
import { ShortcutSettings } from '../ShortcutSettings';
import { EditorSettings } from '../EditorSettings';
import { FolderMark } from '../FolderMark';
import { BuiltinDecoderChoices, ViewerChoices } from '../FormatChoiceList';
import { KeyVersionSettingsPanel } from '../KeyVersionSettingsPanel';
import { LicenseLimitNotice } from '../LicenseLimitNotice';
import { ModulePage } from '../ModulePage';
import { prepareIcon } from '../../lib/iconImage';
import { api } from '../../lib/ipc';
import { MARKER_COLORS } from '../../lib/markerColors';
import { KEY_VERSION_DEFAULT_LIMIT } from '../../lib/types';
import { useFormatChoiceStore } from '../../store/formatChoices';
import { useToastStore } from '../../store/toast';
import {
  CONN_ICON_SIZE_MAX,
  CONN_ICON_SIZE_MIN,
  DB_ICON_SIZE_MAX,
  DB_ICON_SIZE_MIN,
  FOLDER_ICON_SIZE_MAX,
  FOLDER_ICON_SIZE_MIN,
  INSPECTOR_TAB_LIMIT_DEFAULT,
  INSPECTOR_TAB_LIMIT_MAX,
  INSPECTOR_TAB_LIMIT_MIN,
  useInspectorSingle,
  useUiStore,
  type KeyIconStyle,
  type TabStyle,
  type ThemeMode,
} from '../../store/ui';
import { useEditionStore } from '../../store/edition';
import {
  EDITOR_THEMES,
  editorThemeBase,
  editorThemeSwatch,
  type EditorTheme,
} from '../../theme/editorThemes';

/** The groups the rail offers, in the order a reader meets them. */
type SettingsGroup = 'appearance' | 'editor' | 'versions' | 'decoders' | 'shortcuts';

/** One preference the search field can find, and the group that holds it. */
interface SettingEntry {
  id: string;
  group: SettingsGroup;
  label: string;
}

/**
 * Preferences as a page of their own: the subjects down a rail, the chosen one
 * laid out on cards to its right. A card holds the settings that answer one
 * question, and its rows put the name on the left and the control on the right,
 * so the controls line up as a column the eye can run down.
 *
 * The field above the rail finds a setting by name and opens the card it is
 * written on — preferences are also something one arrives at already knowing
 * the word for.
 */
/** When embedded in the settings centre the outer frame is supplied by the
 * parent; on its own the page provides the frame. */
export function SettingsPage({ embedded = false }: { embedded?: boolean }) {
  const { t } = useTranslation();
  const theme = useUiStore((state) => state.theme);
  const themeMode = useUiStore((state) => state.themeMode);
  const editorTheme = useUiStore((state) => state.editorTheme);
  const locale = useUiStore((state) => state.locale);
  const keyIconStyle = useUiStore((state) => state.keyIconStyle);
  const tabStyle = useUiStore((state) => state.tabStyle);
  const valueTabStyle = useUiStore((state) => state.valueTabStyle);
  const dbIconImage = useUiStore((state) => state.dbIconImage);
  const dbIconColor = useUiStore((state) => state.dbIconColor);
  const dbIconSize = useUiStore((state) => state.dbIconSize);
  const folderIconImage = useUiStore((state) => state.folderIconImage);
  const folderIconSize = useUiStore((state) => state.folderIconSize);
  const connIconImage = useUiStore((state) => state.connIconImage);
  const connIconSize = useUiStore((state) => state.connIconSize);
  const setTheme = useUiStore((state) => state.setTheme);
  const setEditorTheme = useUiStore((state) => state.setEditorTheme);
  const setLocale = useUiStore((state) => state.setLocale);
  const setKeyIconStyle = useUiStore((state) => state.setKeyIconStyle);
  const setTabStyle = useUiStore((state) => state.setTabStyle);
  const setValueTabStyle = useUiStore((state) => state.setValueTabStyle);
  const setDbIconImage = useUiStore((state) => state.setDbIconImage);
  const setDbIconColor = useUiStore((state) => state.setDbIconColor);
  const setDbIconSize = useUiStore((state) => state.setDbIconSize);
  const setFolderIconImage = useUiStore((state) => state.setFolderIconImage);
  const setFolderIconSize = useUiStore((state) => state.setFolderIconSize);
  const setConnIconImage = useUiStore((state) => state.setConnIconImage);
  const setConnIconSize = useUiStore((state) => state.setConnIconSize);
  const resetPreferences = useUiStore((state) => state.resetPreferences);
  const pushToast = useToastStore((state) => state.push);
  const autoCollapseOnOpen = useUiStore((state) => state.autoCollapseOnOpen);
  const setAutoCollapseOnOpen = useUiStore((state) => state.setAutoCollapseOnOpen);
  const inspectorTabLimit = useUiStore((state) => state.inspectorTabLimit);
  const inspectorUnlimited = useUiStore((state) => state.inspectorUnlimited);
  const setInspectorTabLimit = useUiStore((state) => state.setInspectorTabLimit);
  const setInspectorUnlimited = useUiStore((state) => state.setInspectorUnlimited);
  const inspectorSingle = useInspectorSingle();
  const editionInfo = useEditionStore((state) => state.info);
  const inspectorMultiTab = editionInfo === null || editionInfo.capabilities.multiTab;

  // Going single rewrites the two stored fields; keep what was there so the
  // reader's own cap comes back when they switch to multiple tabs again.
  const multiBeforeSingle = useRef<{ limit: number; unlimited: boolean } | null>(null);
  const inspectorMode = inspectorSingle ? 'single' : 'multi';
  function changeInspectorMode(next: string) {
    if (next === 'single') {
      if (!inspectorSingle) {
        multiBeforeSingle.current = {
          limit: inspectorTabLimit,
          unlimited: inspectorUnlimited,
        };
      }
      setInspectorUnlimited(false);
      setInspectorTabLimit(INSPECTOR_TAB_LIMIT_MIN);
      return;
    }
    if (!inspectorSingle) {
      return;
    }
    const previous = multiBeforeSingle.current;
    if (previous) {
      setInspectorUnlimited(previous.unlimited);
      setInspectorTabLimit(previous.limit);
      multiBeforeSingle.current = null;
    } else {
      setInspectorUnlimited(false);
      setInspectorTabLimit(INSPECTOR_TAB_LIMIT_DEFAULT);
    }
  }

  const [group, setGroup] = useState<SettingsGroup>('appearance');
  const [query, setQuery] = useState('');
  const [jump, setJump] = useState<{ group: SettingsGroup; id: string | null }>({
    group: 'appearance',
    id: null,
  });
  const [resetOpen, setResetOpen] = useState(false);
  const paneRef = useRef<HTMLDivElement>(null);
  const iconFileRef = useRef<HTMLInputElement>(null);
  const folderFileRef = useRef<HTMLInputElement>(null);
  const connFileRef = useRef<HTMLInputElement>(null);

  // A group opens at its own top — the pane is one scroll port across all of
  // them — while a setting found by name opens it at the row that carries it.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) {
      return;
    }
    const row = jump.id
      ? pane.querySelector<HTMLElement>(`[data-setting="${jump.id}"]`)
      : null;
    pane.scrollTop = row ? Math.max(0, row.offsetTop - 16) : 0;
  }, [jump]);

  function selectGroup(next: SettingsGroup, id: string | null = null) {
    setGroup(next);
    setJump({ group: next, id });
  }

  const themeOptions: { value: ThemeMode; label: string; icon: typeof Moon }[] = [
    { value: 'light', label: t('settings.themeLight'), icon: Sun },
    { value: 'dark', label: t('settings.themeDark'), icon: Moon },
    { value: 'system', label: t('settings.themeSystem'), icon: Monitor },
  ];

  // The mark that leads every key row; the tree reads the same setting, so the
  // choice here is the row itself, not a preview of it.
  const keyIconOptions: { value: KeyIconStyle; label: string }[] = [
    { value: 'compact', label: t('settings.keyIconCompact') },
    { value: 'full', label: t('settings.keyIconFull') },
    { value: 'dot', label: t('settings.keyIconDot') },
    { value: 'key', label: t('settings.keyIconGeneral') },
  ];

  const groups: {
    id: SettingsGroup;
    icon: ComponentType<{ size?: number | string; 'aria-hidden'?: boolean | 'true' | 'false' }>;
    label: string;
  }[] = [
    { id: 'appearance', icon: Palette, label: t('settings.groupAppearance') },
    { id: 'editor', icon: Type, label: t('settings.groupEditor') },
    { id: 'versions', icon: VersionBranchIcon, label: t('settings.groupVersions') },
    { id: 'decoders', icon: Braces, label: t('settings.groupDecoders') },
    { id: 'shortcuts', icon: Keyboard, label: t('settingsCenter.shortcuts') },
  ];

  /** The entries search reads, in the order the page writes them. */
  const entries: SettingEntry[] = [
    { id: 'theme', group: 'appearance', label: t('settings.theme') },
    { id: 'keyIcon', group: 'appearance', label: t('settings.keyIcon') },
    { id: 'dbIconImage', group: 'appearance', label: t('settings.dbIconImage') },
    { id: 'dbIconColor', group: 'appearance', label: t('settings.dbIconColor') },
    { id: 'dbIconSize', group: 'appearance', label: t('settings.dbIconSize') },
    { id: 'folderIconImage', group: 'appearance', label: t('settings.folderIconImage') },
    { id: 'folderIconSize', group: 'appearance', label: t('settings.folderIconSize') },
    { id: 'connIconImage', group: 'appearance', label: t('settings.connIconImage') },
    { id: 'connIconSize', group: 'appearance', label: t('settings.connIconSize') },
    { id: 'editorTheme', group: 'editor', label: t('settings.editorTheme') },
    { id: 'editorFont', group: 'editor', label: t('settings.editorFont') },
    { id: 'editorFontSize', group: 'editor', label: t('settings.editorFontSize') },
    { id: 'editorLineNumbers', group: 'editor', label: t('settings.editorLineNumbers') },
    { id: 'editorFolding', group: 'editor', label: t('settings.editorFolding') },
    { id: 'editorLinks', group: 'editor', label: t('settings.editorLinks') },
    { id: 'language', group: 'appearance', label: t('settings.language') },
    { id: 'autoCollapse', group: 'appearance', label: t('settings.autoCollapse') },
    { id: 'tabStyle', group: 'appearance', label: t('settings.tabStyle') },
    { id: 'inspectorTabStyle', group: 'appearance', label: t('settings.inspectorTabStyle') },
    { id: 'inspectorMode', group: 'appearance', label: t('settings.inspectorMode') },
    { id: 'inspectorUnlimited', group: 'appearance', label: t('settings.inspectorUnlimited') },
    { id: 'inspectorTabLimit', group: 'appearance', label: t('settings.inspectorTabLimit') },
    { id: 'keyVersionEnabled', group: 'versions', label: t('settings.keyVersionEnabled') },
    { id: 'keyVersionUnlimited', group: 'versions', label: t('settings.keyVersionUnlimited') },
    { id: 'keyVersionMax', group: 'versions', label: t('settings.keyVersionMax') },
    { id: 'decoders', group: 'decoders', label: t('settings.decoder.title') },
    { id: 'shortcuts', group: 'shortcuts', label: t('settingsCenter.shortcuts') },
  ];

  const labelOf = (id: SettingsGroup): string =>
    groups.find((entry) => entry.id === id)?.label ?? '';

  const needle = query.trim().toLowerCase();
  const results = needle
    ? entries.filter((entry) => entry.label.toLowerCase().includes(needle))
    : null;

  // The wheel writes lower-case hex while a stored colour may have been written
  // by hand, so the two are compared in one case — as the connection marker is.
  const iconColor = dbIconColor?.toLowerCase() ?? null;
  const customIconColor = iconColor && !MARKER_COLORS.includes(iconColor) ? iconColor : null;

  // Whatever the file holds is flattened to a small PNG before it reaches the
  // store: a mark is drawn at 14–22px, and a screenshot's worth of bytes has no
  // business sitting in preferences. The folder's picture is prepared the same
  // way as the database's.
  async function chooseIcon(file: File | undefined) {
    if (!file) {
      return;
    }
    try {
      setDbIconImage(await prepareIcon(file));
    } catch {
      pushToast('error', t('settings.iconBad'));
    }
  }

  async function chooseFolderIcon(file: File | undefined) {
    if (!file) {
      return;
    }
    try {
      setFolderIconImage(await prepareIcon(file));
    } catch {
      pushToast('error', t('settings.iconBad'));
    }
  }

  async function chooseConnIcon(file: File | undefined) {
    if (!file) {
      return;
    }
    try {
      setConnIconImage(await prepareIcon(file));
    } catch {
      pushToast('error', t('settings.iconBad'));
    }
  }

  // A theme entry carries its own palette's background, so the list reads as
  // colours and not only as names.
  const themeEntry = (id: EditorTheme, label: string) => ({
    value: id,
    label: (
      <span className="settings__theme-option">
        <span
          className="settings__theme-swatch"
          style={{ background: editorThemeSwatch(id, theme) ?? undefined }}
          aria-hidden="true"
        />
        <span>{label}</span>
      </span>
    ),
  });

  // Dark and light palettes are their own groups; `auto` stands above both,
  // because it belongs to neither side. Group membership is read off the theme
  // data, so a new palette only has to be added to the catalogue.
  const editorThemeOptions = [
    themeEntry('auto', t('settings.editorThemeAuto')),
    {
      label: <span className="settings__theme-group">{t('settings.themeDark')}</span>,
      options: EDITOR_THEMES.filter((option) => editorThemeBase(option.id) === 'dark').map(
        (option) => themeEntry(option.id, option.label),
      ),
    },
    {
      label: <span className="settings__theme-group">{t('settings.themeLight')}</span>,
      options: EDITOR_THEMES.filter((option) => editorThemeBase(option.id) === 'light').map(
        (option) => themeEntry(option.id, option.label),
      ),
    },
  ];

  const content = (
    <>
      <div className="settings__shell">
        <aside className="settings__nav">
          <label className="settings__search">
            <Search size={13} aria-hidden="true" />
            <input
              className="settings__search-input"
              type="search"
              value={query}
              placeholder={t('settings.search')}
              aria-label={t('settings.search')}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                // Clears the field first, so the page itself is not left.
                if (event.key === 'Escape' && query) {
                  event.preventDefault();
                  setQuery('');
                }
              }}
            />
          </label>

          <nav className="settings__nav-body" aria-label={t('settings.title')}>
            {results ? (
              <div className="settings__results">
                {results.length === 0 ? (
                  <span className="settings__results-empty">{t('settings.noMatch')}</span>
                ) : (
                  results.map((entry) => (
                    <button
                      key={entry.id}
                      type="button"
                      className="settings__result"
                      onClick={() => {
                        selectGroup(entry.group, entry.id);
                        setQuery('');
                      }}
                    >
                      <span className="settings__result-label">{entry.label}</span>
                      <span className="settings__result-group">{labelOf(entry.group)}</span>
                    </button>
                  ))
                )}
              </div>
            ) : (
              <>
                <span className="settings__nav-title">{t('settings.title')}</span>
                <div className="settings__nav-list" role="tablist" aria-orientation="vertical">
                  {groups.map(({ id, icon: Icon, label }) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      id={`settings-tab-${id}`}
                      aria-selected={group === id}
                      aria-controls={`settings-pane-${id}`}
                      tabIndex={group === id ? 0 : -1}
                      className={`settings__tab${group === id ? ' is-active' : ''}`}
                      onClick={() => selectGroup(id)}
                    >
                      <Icon size={14} aria-hidden="true" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </nav>

          <div className="settings__nav-foot">
            <button
              type="button"
              className="settings__reset"
              onClick={() => setResetOpen(true)}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{t('settings.reset')}</span>
            </button>
          </div>
        </aside>

        <div
          className="settings__pane"
          ref={paneRef}
          role="tabpanel"
          id={`settings-pane-${group}`}
          aria-label={labelOf(group)}
        >
          <div className="settings__sheet">
            <h2 className="settings__title">{labelOf(group)}</h2>

            {group === 'appearance' ? (
              <>
                <h3 className="settings__subtitle">{t('settings.sectionBasics')}</h3>
                <section className="settings__card">
                  <SettingRow id="theme" label={t('settings.theme')}>
                    <Segmented<ThemeMode>
                      className="settings__segment"
                      aria-label={t('settings.theme')}
                      value={themeMode}
                      options={themeOptions.map(({ value, label, icon: Icon }) => ({
                        value,
                        label: (
                          <span className="settings__segment-text">
                            <Icon size={12} aria-hidden="true" />
                            <span>{label}</span>
                          </span>
                        ),
                      }))}
                      onChange={setTheme}
                    />
                  </SettingRow>

                  <SettingRow id="language" label={t('settings.language')}>
                    {/* Language names stay in their own tongue, independent of
                        the active locale. */}
                    <Segmented
                      className="settings__segment"
                      aria-label={t('settings.language')}
                      value={locale}
                      options={[
                        { value: 'zh', label: '简体中文' },
                        { value: 'en', label: 'English' },
                      ]}
                      onChange={(value) => setLocale(value as 'zh' | 'en')}
                    />
                  </SettingRow>

                  <SettingRow id="autoCollapse" label={t('settings.autoCollapse')}>
                    <Switch
                      id="settings-auto-collapse"
                      label={t('settings.autoCollapse')}
                      checked={autoCollapseOnOpen}
                      onChange={setAutoCollapseOnOpen}
                    />
                  </SettingRow>
                </section>

                <h3 className="settings__subtitle">{t('settings.sectionIcons')}</h3>
                <section className="settings__card">
                  <SettingRow id="keyIcon" label={t('settings.keyIcon')}>
                    {/* One choice, read by both trees: the letter the filter
                        pill uses, the type's full name, a dot in its hue, or
                        one mark shared by every row. */}
                    <Segmented<KeyIconStyle>
                      className="settings__segment"
                      aria-label={t('settings.keyIcon')}
                      value={keyIconStyle}
                      options={keyIconOptions}
                      onChange={setKeyIconStyle}
                    />
                  </SettingRow>
                </section>

                <h3 className="settings__subtitle">{t('settings.dbIcon')}</h3>
                <section className="settings__card">
                  {/* Three independent halves: a picture may stand in for the
                      drawn mark, a tint may colour the mark when no picture is
                      set, and the mark's size is the reader's to set within the
                      row's own bounds. */}
                  <SettingRow id="dbIconImage" label={t('settings.dbIconImage')}>
                    <span className="settings__icon-preview" aria-hidden="true">
                      <DbGlyph size={dbIconSize} image={dbIconImage} color={dbIconColor} />
                    </span>
                    <Button
                      small
                      icon={<ImagePlus size={13} aria-hidden="true" />}
                      onClick={() => iconFileRef.current?.click()}
                    >
                      {t('settings.dbIconPick')}
                    </Button>
                    {/* On screen from the start: the way back to the mark the
                        app ships should not have to be found by first
                        replacing it. Disabled while that is already the case. */}
                    <Button
                      small
                      variant="ghost"
                      disabled={dbIconImage === null}
                      onClick={() => setDbIconImage(null)}
                    >
                      {t('settings.dbIconClear')}
                    </Button>
                    <input
                      ref={iconFileRef}
                      className="settings__icon-file"
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                      onChange={(event) => {
                        void chooseIcon(event.target.files?.[0]);
                        // The same file picked twice in a row still fires.
                        event.target.value = '';
                      }}
                    />
                  </SettingRow>

                  <SettingRow id="dbIconColor" label={t('settings.dbIconColor')}>
                    <div
                      className="color-swatch"
                      role="group"
                      aria-label={t('settings.dbIconColor')}
                    >
                      <button
                        type="button"
                        className={`color-swatch__chip color-swatch__chip--none${
                          iconColor === null ? ' color-swatch__chip--active' : ''
                        }`}
                        aria-label={t('settings.dbIconColorNone')}
                        aria-pressed={iconColor === null}
                        title={t('settings.dbIconColorNone')}
                        onClick={() => setDbIconColor(null)}
                      />
                      {MARKER_COLORS.map((color) => (
                        <button
                          key={color}
                          type="button"
                          className={`color-swatch__chip${
                            iconColor === color ? ' color-swatch__chip--active' : ''
                          }`}
                          style={{ '--swatch': color } as CSSProperties}
                          aria-label={color}
                          aria-pressed={iconColor === color}
                          title={color}
                          onClick={() => setDbIconColor(color)}
                        />
                      ))}
                      {/* The wheel opens on what is already chosen, so it starts
                          where the eye is rather than at some other hue. */}
                      <ColorPicker
                        value={customIconColor ?? MARKER_COLORS[0]}
                        disabledAlpha
                        onChange={(value) => setDbIconColor(value.toHexString())}
                      >
                        <button
                          type="button"
                          className={`color-swatch__chip color-swatch__chip--picker${
                            customIconColor ? ' color-swatch__chip--active' : ''
                          }`}
                          style={
                            customIconColor
                              ? ({ '--swatch': customIconColor } as CSSProperties)
                              : undefined
                          }
                          aria-label={t('settings.dbIconColor')}
                          data-tooltip={t('settings.dbIconColor')}
                        >
                          {customIconColor ? null : <Palette size={13} aria-hidden="true" />}
                        </button>
                      </ColorPicker>
                    </div>
                  </SettingRow>

                  {/* The mark's size lives with the mark: the row it leads is
                      28px tall, so the range stops where a larger mark would
                      start setting the row's height instead of the row setting
                      the mark's. */}
                  <SettingRow id="dbIconSize" label={t('settings.dbIconSize')} wide>
                    <span className="settings__row-value">{dbIconSize}</span>
                    <Slider
                      className="settings__range"
                      min={DB_ICON_SIZE_MIN}
                      max={DB_ICON_SIZE_MAX}
                      step={1}
                      value={dbIconSize}
                      ariaLabelForHandle={t('settings.dbIconSize')}
                      // The caption already carries the number; no second copy
                      // in a bubble.
                      tooltip={{ open: false }}
                      onChange={(value) => setDbIconSize(value as number)}
                    />
                  </SettingRow>
                </section>

                <h3 className="settings__subtitle">{t('settings.folderIcon')}</h3>
                <section className="settings__card">
                  {/* The folder the trees lead with: a picture may stand in for
                      the one the app ships, and the mark's size is the reader's
                      to set within the row it leads. The preview is the mark
                      itself, drawn at the size and picture now in force. */}
                  <SettingRow id="folderIconImage" label={t('settings.folderIconImage')}>
                    <span className="settings__icon-preview" aria-hidden="true">
                      <FolderMark />
                    </span>
                    <Button
                      small
                      icon={<ImagePlus size={13} aria-hidden="true" />}
                      onClick={() => folderFileRef.current?.click()}
                    >
                      {t('settings.folderIconPick')}
                    </Button>
                    {/* The same way back for the folder, kept beside its own
                        picture: both marks the settings can replace are undone
                        the same way. */}
                    <Button
                      small
                      variant="ghost"
                      disabled={folderIconImage === null}
                      onClick={() => setFolderIconImage(null)}
                    >
                      {t('settings.folderIconClear')}
                    </Button>
                    <input
                      ref={folderFileRef}
                      className="settings__icon-file"
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                      onChange={(event) => {
                        void chooseFolderIcon(event.target.files?.[0]);
                        // The same file picked twice in a row still fires.
                        event.target.value = '';
                      }}
                    />
                  </SettingRow>

                  <SettingRow id="folderIconSize" label={t('settings.folderIconSize')} wide>
                    <span className="settings__row-value">{folderIconSize}</span>
                    <Slider
                      className="settings__range"
                      min={FOLDER_ICON_SIZE_MIN}
                      max={FOLDER_ICON_SIZE_MAX}
                      step={1}
                      value={folderIconSize}
                      ariaLabelForHandle={t('settings.folderIconSize')}
                      tooltip={{ open: false }}
                      onChange={(value) => setFolderIconSize(value as number)}
                    />
                  </SettingRow>
                </section>

                <h3 className="settings__subtitle">{t('settings.connIcon')}</h3>
                <section className="settings__card">
                  {/* The connection list's own folder. The two lists are told
                      apart here as they are on screen: a picture or a measure
                      chosen for the keyspace never reaches this column, and the
                      one chosen here never reaches the trees. */}
                  <SettingRow id="connIconImage" label={t('settings.connIconImage')}>
                    <span className="settings__icon-preview" aria-hidden="true">
                      <FolderMark scope="connections" />
                    </span>
                    <Button
                      small
                      icon={<ImagePlus size={13} aria-hidden="true" />}
                      onClick={() => connFileRef.current?.click()}
                    >
                      {t('settings.connIconPick')}
                    </Button>
                    <Button
                      small
                      variant="ghost"
                      disabled={connIconImage === null}
                      onClick={() => setConnIconImage(null)}
                    >
                      {t('settings.connIconClear')}
                    </Button>
                    <input
                      ref={connFileRef}
                      className="settings__icon-file"
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                      onChange={(event) => {
                        void chooseConnIcon(event.target.files?.[0]);
                        // The same file picked twice in a row still fires.
                        event.target.value = '';
                      }}
                    />
                  </SettingRow>

                  <SettingRow id="connIconSize" label={t('settings.connIconSize')} wide>
                    <span className="settings__row-value">{connIconSize}</span>
                    <Slider
                      className="settings__range"
                      min={CONN_ICON_SIZE_MIN}
                      max={CONN_ICON_SIZE_MAX}
                      step={1}
                      value={connIconSize}
                      ariaLabelForHandle={t('settings.connIconSize')}
                      tooltip={{ open: false }}
                      onChange={(value) => setConnIconSize(value as number)}
                    />
                  </SettingRow>
                </section>

                <h3 className="settings__subtitle">{t('settings.sectionLayout')}</h3>
                <section className="settings__card">
                  {/* The strip at the top of the workspace is cut one of two
                      ways; both keep the same drag, close and order. */}
                  <SettingRow id="tabStyle" label={t('settings.tabStyle')}>
                    <Segmented<TabStyle>
                      className="settings__segment"
                      aria-label={t('settings.tabStyle')}
                      value={tabStyle}
                      options={[
                        { value: 'default', label: t('settings.tabStyleDefault') },
                        { value: 'pill', label: t('settings.tabStylePill') },
                      ]}
                      onChange={setTabStyle}
                    />
                  </SettingRow>

                  {/* The strip inside the inspector is cut one of two ways, and
                      the choice stands apart from the sessions strip above it:
                      the two are read in different places. */}
                  <SettingRow
                    id="inspectorTabStyle"
                    label={t('settings.inspectorTabStyle')}
                  >
                    <Segmented<TabStyle>
                      className="settings__segment"
                      aria-label={t('settings.inspectorTabStyle')}
                      value={valueTabStyle}
                      options={[
                        { value: 'default', label: t('settings.tabStyleDefault') },
                        { value: 'pill', label: t('settings.tabStylePill') },
                      ]}
                      onChange={setValueTabStyle}
                    />
                  </SettingRow>
                  <SettingRow id="inspectorMode" label={t('settings.inspectorMode')}>
                    <Segmented
                      className="settings__segment"
                      aria-label={t('settings.inspectorMode')}
                      value={inspectorMode}
                      options={[
                        { value: 'single', label: t('settings.inspectorModeSingle') },
                        { value: 'multi', label: t('settings.inspectorModeMulti') },
                      ]}
                      onChange={changeInspectorMode}
                    />
                  </SettingRow>
                  {inspectorMultiTab ? null : (
                    <LicenseLimitNotice
                      text={t('settings.licenseLimitInspectorTabs')}
                      compact
                    />
                  )}
                  {/* One tab needs no cap to drag: both controls belong to the
                      multi-tab mode and fold away in the single one. */}
                  {inspectorSingle ? null : (
                    <>
                      <SettingRow
                        id="inspectorUnlimited"
                        label={t('settings.inspectorUnlimited')}
                      >
                        <Switch
                          id="settings-inspector-unlimited"
                          label={t('settings.inspectorUnlimited')}
                          checked={inspectorUnlimited}
                          onChange={setInspectorUnlimited}
                        />
                      </SettingRow>
                      {inspectorUnlimited ? null : (
                        <SettingRow
                          id="inspectorTabLimit"
                          label={t('settings.inspectorTabLimit')}
                          wide
                        >
                          <span className="settings__row-value">{inspectorTabLimit}</span>
                          <Slider
                            className="settings__range"
                            min={INSPECTOR_TAB_LIMIT_MIN}
                            max={INSPECTOR_TAB_LIMIT_MAX}
                            step={1}
                            value={inspectorTabLimit}
                            ariaLabelForHandle={t('settings.inspectorTabLimit')}
                            // The caption above already carries the number, so the
                            // drag does not need a second copy of it in a bubble.
                            tooltip={{ open: false }}
                            onChange={(value) => setInspectorTabLimit(value as number)}
                          />
                        </SettingRow>
                      )}
                    </>
                  )}
                </section>
              </>
            ) : null}

            {group === 'editor' ? (
              <section className="settings__card">
                {/* The payload's palette is its own preference: a dark window
                    may still want a light editor, so it does not follow the
                    theme beside it. */}
                <SettingRow id="editorTheme" label={t('settings.editorTheme')}>
                  <Select
                    className="settings__select"
                    ariaLabel={t('settings.editorTheme')}
                    value={editorTheme}
                    options={editorThemeOptions}
                    popupClassName="settings__theme-menu"
                    // The list is wider than the field: names like "Tomorrow
                    // Night Eighties" would otherwise be cut at the field's
                    // width.
                    popupMatchSelectWidth={false}
                    // Long enough to take in one group without scrolling past it.
                    listHeight={320}
                    onChange={(value) => setEditorTheme(value as EditorTheme)}
                  />
                </SettingRow>
                <EditorSettings />
              </section>
            ) : null}

            {group === 'versions' ? (
              <section className="settings__card">
                <KeyVersionSettingsPanel />
              </section>
            ) : null}

            {group === 'decoders' ? (
              <>
                {/* Three lists, three cards, one question each — the reader's
                    own decoders lead, since that is where a new one is added.
                    The built-in decoders follow, then the viewers that decide
                    how the text they yield is shown. */}
                <h3 className="settings__subtitle">{t('settings.decoder.title')}</h3>
                <section
                  className="settings__card settings__card--block"
                  data-setting="customDecoders"
                >
                  <CustomDecoders />
                </section>

                <h3 className="settings__subtitle">{t('settings.decoder.builtinTitle')}</h3>
                <section
                  className="settings__card settings__card--block"
                  data-setting="decoders"
                >
                  <BuiltinDecoderChoices />
                </section>

                <h3 className="settings__subtitle">{t('settings.decoder.viewerTitle')}</h3>
                <section
                  className="settings__card settings__card--block"
                  data-setting="viewers"
                >
                  <ViewerChoices />
                </section>
              </>
            ) : null}

            {group === 'shortcuts' ? (
              <section className="settings__card settings__card--block" data-setting="shortcuts">
                <ShortcutSettings />
              </section>
            ) : null}

          </div>
        </div>
      </div>

      <ResetPreferencesDialog
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        onConfirm={() => {
          resetPreferences();
          useFormatChoiceStore.getState().reset();
          void api
            .keyVersionSettingsSet({
              enabled: true,
              maxVersions: KEY_VERSION_DEFAULT_LIMIT,
              unlimited: false,
            })
            .catch(() => undefined);
          setResetOpen(false);
          pushToast('success', t('settings.resetDone'));
        }}
      />
    </>
  );

  if (embedded) {
    return content;
  }
  return (
    <ModulePage
      className="module--settings"
      icon={<Settings size={14} aria-hidden="true" />}
      title={t('settings.title')}
    >
      {content}
    </ModulePage>
  );
}

/**
 * The one action on this page that rewrites everything on it, so it asks first:
 * the two buttons name the choice, and the body says what is and is not touched
 * — connections and their stored data are never part of a reset.
 */
function ResetPreferencesDialog({
  open,
  onClose,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Modal open={open} onClose={onClose} labelledBy="settings-reset-title">
      <div className="modal__panel modal__panel--compact">
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <RotateCcw size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 id="settings-reset-title" className="modal__title">
                {t('settings.resetTitle')}
              </h2>
              <p className="modal__subtitle">{t('settings.resetBody')}</p>
            </div>
          </div>
        </header>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button variant="ghost" onClick={onClose} data-autofocus>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" icon={<RotateCcw size={14} />} onClick={onConfirm}>
            {t('settings.resetAction')}
          </Button>
        </footer>
      </div>
    </Modal>
  );
}