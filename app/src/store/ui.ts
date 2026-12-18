import { create } from 'zustand';

import { applyLocale, detectLocale, type Locale } from '../i18n';
import { EDITOR_THEMES, type EditorTheme } from '../theme/editorThemes';
import { useEditionStore } from './edition';

export type Theme = 'dark' | 'light';
/** What the settings page states: a palette, or the palette the operating
 *  system is asking for. Everything that paints reads the resolved `theme`. */
export type ThemeMode = Theme | 'system';

const THEME_STORAGE_KEY = 'rediscat.theme';
const EDITOR_THEME_STORAGE_KEY = 'rediscat.editorTheme';
const EDITOR_FONT_KEY = 'rediscat.editorFont';
const EDITOR_FONT_SIZE_KEY = 'rediscat.editorFontSize';
const EDITOR_LINE_NUMBERS_KEY = 'rediscat.editorLineNumbers';
const EDITOR_FOLDING_KEY = 'rediscat.editorFolding';
const EDITOR_LINKS_KEY = 'rediscat.editorLinks';
const SIDEBAR_STORAGE_KEY = 'rediscat.sidebar';
const SIDEBAR_WIDTH_KEY = 'rediscat.sidebarWidth';
const PANEL_STORAGE_KEY = 'rediscat.panel';
const AUTO_COLLAPSE_KEY = 'rediscat.autoCollapse';
const INSPECTOR_UNLIMITED_KEY = 'rediscat.inspectorUnlimited';
const INSPECTOR_LIMIT_KEY = 'rediscat.inspectorTabLimit';
const KEY_ICON_STYLE_KEY = 'rediscat.keyIconStyle';
const TAB_STYLE_KEY = 'rediscat.tabStyle';
const VALUE_TAB_STYLE_KEY = 'rediscat.valueTabStyle';
const DB_ICON_IMAGE_KEY = 'rediscat.dbIconImage';
const DB_ICON_COLOR_KEY = 'rediscat.dbIconColor';
const DB_ICON_SIZE_KEY = 'rediscat.dbIconSize';
const FOLDER_ICON_IMAGE_KEY = 'rediscat.folderIconImage';
const FOLDER_ICON_SIZE_KEY = 'rediscat.folderIconSize';
const CONN_ICON_IMAGE_KEY = 'rediscat.connIconImage';
const CONN_ICON_SIZE_KEY = 'rediscat.connIconSize';
/** Whether the card that teaches a tab's carry has been turned off. */
const TAB_HINT_KEY = 'rediscat.tabHint';
/** The same answer for the card beside an editor's compare button. */
const DIFF_HINT_KEY = 'rediscat.diffHint';
/** The card that points at the version icon once a draft exists. */
const VERSION_HINT_KEY = 'rediscat.versionHint';

/** How a key row leads: its type's initial, the type's full name, a dot in the
 *  type's hue, or one mark shared by every row. */
export type KeyIconStyle = 'compact' | 'full' | 'dot' | 'key';
const KEY_ICON_STYLES: KeyIconStyle[] = ['compact', 'full', 'dot', 'key'];

/** How a strip cuts its tabs: the blocks that open the page below them, or
 *  detached pills that stand off the strip. The two strips are read apart — the
 *  sessions above the workspace and the keys inside the inspector — so each
 *  keeps its own answer. */
export type TabStyle = 'default' | 'pill';
const TAB_STYLES: TabStyle[] = ['default', 'pill'];

/** Inspector tab cap: a slider spanning these bounds, eight tabs by default.
 *  A cap of one is the single-tab inspector; the unlimited switch lifts it. */
export const INSPECTOR_TAB_LIMIT_MIN = 1;
export const INSPECTOR_TAB_LIMIT_MAX = 32;
export const INSPECTOR_TAB_LIMIT_DEFAULT = 8;
export type InspectorTabLimit = number;

/** Keep a cap inside the slider's range; junk falls back to the default. */
export function clampInspectorLimit(value: number): InspectorTabLimit {
  if (!Number.isFinite(value)) {
    return INSPECTOR_TAB_LIMIT_DEFAULT;
  }
  return Math.min(INSPECTOR_TAB_LIMIT_MAX, Math.max(INSPECTOR_TAB_LIMIT_MIN, Math.round(value)));
}

/** The connections column's dragged width: narrow enough to leave the workspace
 *  its room, wide enough for a name and its row of actions. */
export const SIDEBAR_WIDTH_MIN = 180;
export const SIDEBAR_WIDTH_MAX = 460;

export function clampSidebarWidth(value: number): number {
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(value)));
}

/** Font size bounds: below ten a payload stops being readable, and above two
 *  dozen a short value fills the panel. The default is the size a code editor is
 *  expected to open at. */
export const EDITOR_FONT_SIZE_MIN = 10;
export const EDITOR_FONT_SIZE_MAX = 24;
export const EDITOR_FONT_SIZE_DEFAULT = 14;

/** Keep a typed or dragged size inside the range; junk lands on the default. */
export function clampEditorFontSize(value: number): number {
  if (!Number.isFinite(value)) {
    return EDITOR_FONT_SIZE_DEFAULT;
  }
  return Math.min(EDITOR_FONT_SIZE_MAX, Math.max(EDITOR_FONT_SIZE_MIN, Math.round(value)));
}

/** Database mark bounds: under fourteen the drawn sheets blur into one block,
 *  and past twenty-two the mark stands taller than the 30px row it leads. The
 *  default is the measure the column was drawn at. */
export const DB_ICON_SIZE_MIN = 14;
export const DB_ICON_SIZE_MAX = 22;
export const DB_ICON_SIZE_DEFAULT = 16;

/** Keep a dragged size inside its range; junk lands on the default. */
export function clampDbIconSize(value: number): number {
  if (!Number.isFinite(value)) {
    return DB_ICON_SIZE_DEFAULT;
  }
  return Math.min(DB_ICON_SIZE_MAX, Math.max(DB_ICON_SIZE_MIN, Math.round(value)));
}

/** Folder mark bounds, for the trees: the key tree gives the mark an 18px
 *  column, and past twenty-two it would start setting the height of the 28px row
 *  that leads it. The default is the size the folder was drawn at. */
export const FOLDER_ICON_SIZE_MIN = 14;
export const FOLDER_ICON_SIZE_MAX = 22;
export const FOLDER_ICON_SIZE_DEFAULT = 18;

export function clampFolderIconSize(value: number): number {
  if (!Number.isFinite(value)) {
    return FOLDER_ICON_SIZE_DEFAULT;
  }
  return Math.min(FOLDER_ICON_SIZE_MAX, Math.max(FOLDER_ICON_SIZE_MIN, Math.round(value)));
}

/** The same bounds for the connection list's own mark: its group rows lead with
 *  the folder at 23px inside a 35px row, so below sixteen it stops reading as a
 *  folder and past twenty-six the row starts growing for the mark instead of the
 *  mark fitting the row. */
export const CONN_ICON_SIZE_MIN = 16;
export const CONN_ICON_SIZE_MAX = 26;
export const CONN_ICON_SIZE_DEFAULT = 23;

export function clampConnIconSize(value: number): number {
  if (!Number.isFinite(value)) {
    return CONN_ICON_SIZE_DEFAULT;
  }
  return Math.min(CONN_ICON_SIZE_MAX, Math.max(CONN_ICON_SIZE_MIN, Math.round(value)));
}

/** Which panel the leftmost activity rail currently shows. */
export type ActivePanel =
  | 'connections'
  | 'history'
  | 'rdb'
  | 'tasks'
  | 'compare'
  | 'settings';
const PANELS: ActivePanel[] = [
  'connections',
  'history',
  'tasks',
  'rdb',
  'compare',
  'settings',
];

/**
 * Modules that take over the whole main area instead of the narrow column
 * beside the rail. The connections list is the one module still living in that
 * column, since it is what the workspace is opened from.
 */
const FULL_PAGE_PANELS: ActivePanel[] = [
  'history',
  'tasks',
  'rdb',
  'compare',
  'settings',
];

export function isFullPagePanel(panel: ActivePanel): boolean {
  return FULL_PAGE_PANELS.includes(panel);
}

function detectActivePanel(): ActivePanel {
  try {
    const stored = localStorage.getItem(PANEL_STORAGE_KEY);
    return PANELS.includes(stored as ActivePanel) ? (stored as ActivePanel) : 'connections';
  } catch {
    return 'connections';
  }
}

function persistActivePanel(panel: ActivePanel): void {
  try {
    localStorage.setItem(PANEL_STORAGE_KEY, panel);
  } catch {
    // Storage unavailable; the in-memory switch still works.
  }
}

function detectSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'collapsed';
  } catch {
    return false;
  }
}

function persistSidebarCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? 'collapsed' : 'expanded');
  } catch {
    // Storage can be unavailable in locked-down webviews; the toggle still works.
  }
}

// A width the user dragged is theirs to keep. Until one is stored the column
// follows the stylesheet, so the narrow-window default still applies.
function detectSidebarWidth(): number | null {
  try {
    const stored = Number.parseInt(localStorage.getItem(SIDEBAR_WIDTH_KEY) ?? '', 10);
    return stored > 0 ? clampSidebarWidth(stored) : null;
  } catch {
    return null;
  }
}

function persistSidebarWidth(width: number): void {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // Storage unavailable; the width still applies for the session.
  }
}

// Opening a connection leaves the rail exactly where it was: folding it away
// is a choice the reader makes, so only an explicit 'enabled' turns it on.
function detectAutoCollapse(): boolean {
  try {
    return localStorage.getItem(AUTO_COLLAPSE_KEY) === 'enabled';
  } catch {
    return false;
  }
}

function persistAutoCollapse(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_COLLAPSE_KEY, enabled ? 'enabled' : 'disabled');
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

// The tabbed inspector is the default: it is what makes several keys viewable
// at once, and a cap of one folds it back to a single key.
function detectInspectorUnlimited(): boolean {
  try {
    if (localStorage.getItem(INSPECTOR_UNLIMITED_KEY) === 'on') {
      return true;
    }
    // A stored `0` was the older "no cap" choice; this switch owns it now.
    return Number.parseInt(localStorage.getItem(INSPECTOR_LIMIT_KEY) ?? '', 10) === 0;
  } catch {
    return false;
  }
}

function persistInspectorUnlimited(unlimited: boolean): void {
  try {
    localStorage.setItem(INSPECTOR_UNLIMITED_KEY, unlimited ? 'on' : 'off');
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

function detectInspectorLimit(): InspectorTabLimit {
  try {
    const stored = Number.parseInt(localStorage.getItem(INSPECTOR_LIMIT_KEY) ?? '', 10);
    // `0` is not a width: older data used it for "no cap", so it falls back to
    // the default instead of pinning the strip to a single tab.
    return clampInspectorLimit(stored === 0 ? INSPECTOR_TAB_LIMIT_DEFAULT : stored);
  } catch {
    return INSPECTOR_TAB_LIMIT_DEFAULT;
  }
}

function persistInspectorLimit(limit: InspectorTabLimit): void {
  try {
    localStorage.setItem(INSPECTOR_LIMIT_KEY, String(limit));
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

// The single-letter glyph is the default: it names the type in a 20px column,
// which is what the tree rows are laid out for. Anything unrecognised falls
// back to it rather than leaving the rows without a mark.
function detectKeyIconStyle(): KeyIconStyle {
  try {
    const stored = localStorage.getItem(KEY_ICON_STYLE_KEY);
    return KEY_ICON_STYLES.includes(stored as KeyIconStyle)
      ? (stored as KeyIconStyle)
      : 'compact';
  } catch {
    return 'compact';
  }
}

function persistKeyIconStyle(style: KeyIconStyle): void {
  try {
    localStorage.setItem(KEY_ICON_STYLE_KEY, style);
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

// A fresh strip is a row of pills; the flat block is the other shape it can
// take. The pill is also what an unrecognised value falls back to.
function detectTabStyle(key: string): TabStyle {
  try {
    const stored = localStorage.getItem(key);
    return TAB_STYLES.includes(stored as TabStyle) ? (stored as TabStyle) : 'pill';
  } catch {
    return 'pill';
  }
}

function persistTabStyle(key: string, style: TabStyle): void {
  try {
    localStorage.setItem(key, style);
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

// A mark's picture is optional and stored on its own, so clearing one leaves
// the rest of that mark exactly as it was. The database keeps a picture, a tint
// and a size; the folder keeps a picture and a size.
function detectIconImage(key: string): string | null {
  try {
    const stored = localStorage.getItem(key);
    return stored && stored.startsWith('data:image/') ? stored : null;
  } catch {
    return null;
  }
}

function persistIconImage(key: string, image: string | null): void {
  try {
    if (image) {
      localStorage.setItem(key, image);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable; the picture still applies for the session.
  }
}

function detectDbIconColor(): string | null {
  try {
    return localStorage.getItem(DB_ICON_COLOR_KEY) || null;
  } catch {
    return null;
  }
}

function persistDbIconColor(color: string | null): void {
  try {
    if (color) {
      localStorage.setItem(DB_ICON_COLOR_KEY, color);
    } else {
      localStorage.removeItem(DB_ICON_COLOR_KEY);
    }
  } catch {
    // Storage unavailable; the tint still applies for the session.
  }
}

function detectIconSize(
  key: string,
  clamp: (value: number) => number,
  fallback: number,
): number {
  try {
    const stored = Number.parseInt(localStorage.getItem(key) ?? '', 10);
    return Number.isFinite(stored) ? clamp(stored) : fallback;
  } catch {
    return fallback;
  }
}

function persistIconSize(key: string, size: number): void {
  try {
    localStorage.setItem(key, String(size));
  } catch {
    // Storage unavailable; the size still applies for the session.
  }
}

/** A teaching card stays away for good once the reader has said so. */
function detectHintOff(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'off';
  } catch {
    return false;
  }
}

function persistHintOff(key: string, off: boolean): void {
  try {
    if (off) {
      localStorage.setItem(key, 'off');
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Storage unavailable; the card stays off for this session.
  }
}

function detectThemeMode(): ThemeMode {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'dark' || stored === 'system' ? stored : 'light';
  } catch {
    return 'light';
  }
}

/** The palette the system asks for; `light` is the window's own default where
 *  `matchMedia` is unavailable (a locked-down webview reports nothing). */
function systemTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

function resolveTheme(mode: ThemeMode): Theme {
  return mode === 'system' ? systemTheme() : mode;
}

function applyTheme(mode: ThemeMode): void {
  document.documentElement.dataset.theme = resolveTheme(mode);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Storage can be unavailable in locked-down webviews; theming still works.
  }
}

// The editor's palette is its own choice: someone may want the window dark and
// the payload on Solarized Light, so it is not derived from the app theme. An
// unknown or missing value means "follow the app", which stays right by default.
function detectEditorTheme(): EditorTheme {
  try {
    const stored = localStorage.getItem(EDITOR_THEME_STORAGE_KEY);
    const known = EDITOR_THEMES.find((option) => option.id === stored);
    return known ? known.id : 'auto';
  } catch {
    return 'auto';
  }
}

function persistEditorTheme(theme: EditorTheme): void {
  try {
    localStorage.setItem(EDITOR_THEME_STORAGE_KEY, theme);
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

// An empty or missing face means the built-in stack: the picker offers names,
// but any name is only a hint — a face that is not installed falls back.
function detectEditorFont(): string | null {
  try {
    const stored = localStorage.getItem(EDITOR_FONT_KEY)?.trim();
    return stored ? stored : null;
  } catch {
    return null;
  }
}

function persistEditorFont(font: string | null): void {
  try {
    if (font) {
      localStorage.setItem(EDITOR_FONT_KEY, font);
    } else {
      localStorage.removeItem(EDITOR_FONT_KEY);
    }
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

function detectEditorFontSize(): number {
  try {
    const stored = Number.parseInt(localStorage.getItem(EDITOR_FONT_SIZE_KEY) ?? '', 10);
    return Number.isFinite(stored) ? clampEditorFontSize(stored) : EDITOR_FONT_SIZE_DEFAULT;
  } catch {
    return EDITOR_FONT_SIZE_DEFAULT;
  }
}

function persistEditorFontSize(size: number): void {
  try {
    localStorage.setItem(EDITOR_FONT_SIZE_KEY, String(size));
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

// The editor's switches default on; only an explicit 'off' turns one off, so a
// fresh install opens the same editor as the one it has always been.
function detectEditorSwitch(key: string): boolean {
  try {
    return localStorage.getItem(key) !== 'off';
  } catch {
    return true;
  }
}

function persistEditorSwitch(key: string, enabled: boolean): void {
  try {
    localStorage.setItem(key, enabled ? 'on' : 'off');
  } catch {
    // Storage unavailable; the choice still applies for the session.
  }
}

/** The appearance as it was last set, read once: `system` has to resolve before
 *  the store hands out the first palette. */
const initialThemeMode = detectThemeMode();

interface UiState {
  /** The palette in force, resolved from the choice below. */
  theme: Theme;
  /** The choice itself: a palette, or `system`. */
  themeMode: ThemeMode;
  /** Palette the payload editor paints, independent of the window's theme. */
  editorTheme: EditorTheme;
  /** Face the payload and diff editors set their text in, by name; null keeps
   *  the built-in monospace stack. */
  editorFont: string | null;
  /** Type size in the editors, kept inside the range below by the setter. */
  editorFontSize: number;
  /** Line numbers down the editors' gutter. */
  editorLineNumbers: boolean;
  /** Code folding in the editors. */
  editorFolding: boolean;
  /** Following a URL that appears in a value. */
  editorLinks: boolean;
  locale: Locale;
  /** Connections rail collapsed to a slim avatar track. */
  sidebarCollapsed: boolean;
  /** Width the connections column was dragged to, or null while it still
   *  follows the stylesheet's default. */
  sidebarWidth: number | null;
  /** Panel currently shown beside the activity rail. */
  activePanel: ActivePanel;
  /** Settings group to land on when the page is next shown. */
  settingsGroup: 'appearance' | 'license' | null;
  /** Bumped each time the licence page is opened. Dialogs watch this signal to
   *  dismiss themselves, so one cannot cover the settings screen it links to. */
  licenseNavSeq: number;
  /** Collapse the connections rail automatically each time a connection opens. */
  autoCollapseOnOpen: boolean;
  /** Maximum number of inspector tabs kept open at once. */
  inspectorTabLimit: InspectorTabLimit;
  /** Lift the inspector's tab cap entirely. */
  inspectorUnlimited: boolean;
  /** Mark every key row leads with in the keyspace and search trees. */
  keyIconStyle: KeyIconStyle;
  /** How the session strip draws the tabs of the open connections. */
  tabStyle: TabStyle;
  /** How the key strip beside the value draws the keys open in it. */
  valueTabStyle: TabStyle;
  /** A small data URL shown in place of the database mark; null keeps the
   *  drawn mark. */
  dbIconImage: string | null;
  /** Tint for the drawn database mark; null leaves it to the row's own ink. */
  dbIconColor: string | null;
  /** How large the database mark is drawn, kept inside the bounds above. */
  dbIconSize: number;
  /** A small data URL shown in place of the folder mark; null keeps the
   *  folder the trees ship with. */
  folderIconImage: string | null;
  /** How large the folder mark is drawn in the trees, kept inside its bounds. */
  folderIconSize: number;
  /** A small data URL shown in place of the folder the connection list leads
   *  its groups with; null keeps the shipping folder. It is a mark of its own —
   *  the connection list and the keyspace are separate lists with separate
   *  folders, so replacing one leaves the other as it was. */
  connIconImage: string | null;
  /** How large the connection list's folder is drawn, kept inside its bounds. */
  connIconSize: number;
  /** The card that explains a tab's carry was turned off for good. */
  tabHintOff: boolean;
  /** The card that points at the compare button was turned off for good. */
  diffHintOff: boolean;
  /** The card that explains version history was turned off for good. */
  versionHintOff: boolean;
  /** The corner task window was closed by hand; the answer lasts the session,
   *  and the task centre keeps every record it was showing. */
  dockHidden: boolean;
  setTheme: (mode: ThemeMode) => void;
  toggleTheme: () => void;
  setEditorTheme: (theme: EditorTheme) => void;
  setEditorFont: (font: string | null) => void;
  setEditorFontSize: (size: number) => void;
  setEditorLineNumbers: (enabled: boolean) => void;
  setEditorFolding: (enabled: boolean) => void;
  setEditorLinks: (enabled: boolean) => void;
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  setActivePanel: (panel: ActivePanel) => void;
  /** Open the settings centre on the activation group. */
  openSettingsLicense: () => void;
  /** Hand the main area back to the workspace without toggling the rail. */
  showWorkspace: () => void;
  collapseSidebar: () => void;
  /** Hide or reveal the column beside the activity rail, whichever panel it holds. */
  toggleSidebar: () => void;
  /** Remember the width the column was dragged to, kept across launches. */
  setSidebarWidth: (width: number) => void;
  setAutoCollapseOnOpen: (enabled: boolean) => void;
  setInspectorTabLimit: (limit: InspectorTabLimit) => void;
  setInspectorUnlimited: (unlimited: boolean) => void;
  setKeyIconStyle: (style: KeyIconStyle) => void;
  setTabStyle: (style: TabStyle) => void;
  setValueTabStyle: (style: TabStyle) => void;
  setDbIconImage: (image: string | null) => void;
  setDbIconColor: (color: string | null) => void;
  setDbIconSize: (size: number) => void;
  setFolderIconImage: (image: string | null) => void;
  setFolderIconSize: (size: number) => void;
  setConnIconImage: (image: string | null) => void;
  setConnIconSize: (size: number) => void;
  /** Stop the tab card coming back; it is a lesson, not a notification. */
  dismissTabHint: () => void;
  /** Stop the compare card coming back, for the same reason. */
  dismissDiffHint: () => void;
  /** Stop the version card coming back, for the same reason. */
  dismissVersionHint: () => void;
  /** Hide or reveal the corner task window without touching the records. */
  setDockHidden: (hidden: boolean) => void;
  /** Put every preference the settings page owns back where a fresh install
   *  starts: the stored keys are cleared through the same writers the setters
   *  use, so a relaunch reads the defaults too. Language is left alone — a
   *  reset of the look should not move the words a reader navigates by. */
  resetPreferences: () => void;
}

export const useUiStore = create<UiState>((set, get) => ({
  theme: resolveTheme(initialThemeMode),
  themeMode: initialThemeMode,
  editorTheme: detectEditorTheme(),
  editorFont: detectEditorFont(),
  editorFontSize: detectEditorFontSize(),
  editorLineNumbers: detectEditorSwitch(EDITOR_LINE_NUMBERS_KEY),
  editorFolding: detectEditorSwitch(EDITOR_FOLDING_KEY),
  editorLinks: detectEditorSwitch(EDITOR_LINKS_KEY),
  locale: detectLocale(),
  sidebarCollapsed: detectSidebarCollapsed(),
  sidebarWidth: detectSidebarWidth(),
  activePanel: detectActivePanel(),
  settingsGroup: null,
  licenseNavSeq: 0,
  autoCollapseOnOpen: detectAutoCollapse(),
  inspectorTabLimit: detectInspectorLimit(),
  inspectorUnlimited: detectInspectorUnlimited(),
  keyIconStyle: detectKeyIconStyle(),
  tabStyle: detectTabStyle(TAB_STYLE_KEY),
  valueTabStyle: detectTabStyle(VALUE_TAB_STYLE_KEY),
  dbIconImage: detectIconImage(DB_ICON_IMAGE_KEY),
  dbIconColor: detectDbIconColor(),
  dbIconSize: detectIconSize(DB_ICON_SIZE_KEY, clampDbIconSize, DB_ICON_SIZE_DEFAULT),
  folderIconImage: detectIconImage(FOLDER_ICON_IMAGE_KEY),
  folderIconSize: detectIconSize(
    FOLDER_ICON_SIZE_KEY,
    clampFolderIconSize,
    FOLDER_ICON_SIZE_DEFAULT,
  ),
  connIconImage: detectIconImage(CONN_ICON_IMAGE_KEY),
  connIconSize: detectIconSize(CONN_ICON_SIZE_KEY, clampConnIconSize, CONN_ICON_SIZE_DEFAULT),
  tabHintOff: detectHintOff(TAB_HINT_KEY),
  diffHintOff: detectHintOff(DIFF_HINT_KEY),
  versionHintOff: detectHintOff(VERSION_HINT_KEY),
  dockHidden: false,
  setTheme: (mode) => {
    applyTheme(mode);
    set({ themeMode: mode, theme: resolveTheme(mode) });
  },
  toggleTheme: () => {
    // A manual flip is a choice of its own: following the system through it
    // would leave the button doing nothing whenever the system already agreed
    // with the window.
    const theme: Theme = get().theme === 'dark' ? 'light' : 'dark';
    applyTheme(theme);
    set({ themeMode: theme, theme });
  },
  setEditorTheme: (editorTheme) => {
    persistEditorTheme(editorTheme);
    set({ editorTheme });
  },
  setEditorFont: (font) => {
    const editorFont = font?.trim() ? font.trim() : null;
    persistEditorFont(editorFont);
    set({ editorFont });
  },
  setEditorFontSize: (size) => {
    const editorFontSize = clampEditorFontSize(size);
    persistEditorFontSize(editorFontSize);
    set({ editorFontSize });
  },
  setEditorLineNumbers: (enabled) => {
    persistEditorSwitch(EDITOR_LINE_NUMBERS_KEY, enabled);
    set({ editorLineNumbers: enabled });
  },
  setEditorFolding: (enabled) => {
    persistEditorSwitch(EDITOR_FOLDING_KEY, enabled);
    set({ editorFolding: enabled });
  },
  setEditorLinks: (enabled) => {
    persistEditorSwitch(EDITOR_LINKS_KEY, enabled);
    set({ editorLinks: enabled });
  },
  setLocale: (locale) => {
    applyLocale(locale);
    set({ locale });
  },
  toggleLocale: () => {
    const locale = get().locale === 'zh' ? 'en' : 'zh';
    applyLocale(locale);
    set({ locale });
  },
  openSettingsLicense: () => {
    // The bump tells any open dialog to close: otherwise its mask would cover
    // the very licence page this navigation is heading for.
    set((state) => ({
      settingsGroup: 'license',
      activePanel: 'settings',
      licenseNavSeq: state.licenseNavSeq + 1,
    }));
  },
  setActivePanel: (panel) => {
    if (panel !== 'settings') {
      set({ settingsGroup: null });
    }
    persistActivePanel(panel);
    // The connections entry owns the sidebar. Selecting it from another panel
    // reveals the page; re-clicking it while already active toggles the rail
    // between expanded and collapsed.
    if (panel === 'connections') {
      const alreadyActive = get().activePanel === 'connections';
      const sidebarCollapsed = alreadyActive ? !get().sidebarCollapsed : false;
      persistSidebarCollapsed(sidebarCollapsed);
      set({ activePanel: panel, sidebarCollapsed });
      return;
    }
    // Re-picking the entry already in front leaves its page and shows the keys
    // again — the same gesture the connections entry uses.
    if (get().activePanel === panel) {
      persistActivePanel('connections');
      set({ activePanel: 'connections' });
      return;
    }
    // Every module page owns the main area, so whatever the user left the
    // connections column at stays exactly as it is underneath.
    set({ activePanel: panel });
  },
  showWorkspace: () => {
    if (get().activePanel === 'connections') {
      return;
    }
    persistActivePanel('connections');
    set({ activePanel: 'connections' });
  },
  collapseSidebar: () => {
    // Focus the workspace on the connection just opened: land on the
    // connections panel and fold the rail so the keyspace gets the room.
    persistSidebarCollapsed(true);
    set({ activePanel: 'connections', sidebarCollapsed: true });
  },
  toggleSidebar: () => {
    const sidebarCollapsed = !get().sidebarCollapsed;
    persistSidebarCollapsed(sidebarCollapsed);
    set({ sidebarCollapsed });
  },
  setSidebarWidth: (width) => {
    const sidebarWidth = clampSidebarWidth(width);
    persistSidebarWidth(sidebarWidth);
    set({ sidebarWidth });
  },
  setAutoCollapseOnOpen: (enabled) => {
    persistAutoCollapse(enabled);
    set({ autoCollapseOnOpen: enabled });
  },
  setInspectorTabLimit: (limit) => {
    const capped = clampInspectorLimit(limit);
    persistInspectorLimit(capped);
    set({ inspectorTabLimit: capped });
  },
  setInspectorUnlimited: (unlimited) => {
    persistInspectorUnlimited(unlimited);
    set({ inspectorUnlimited: unlimited });
  },
  setKeyIconStyle: (keyIconStyle) => {
    persistKeyIconStyle(keyIconStyle);
    set({ keyIconStyle });
  },
  setTabStyle: (tabStyle) => {
    persistTabStyle(TAB_STYLE_KEY, tabStyle);
    set({ tabStyle });
  },
  setValueTabStyle: (valueTabStyle) => {
    persistTabStyle(VALUE_TAB_STYLE_KEY, valueTabStyle);
    set({ valueTabStyle });
  },
  setDbIconImage: (dbIconImage) => {
    persistIconImage(DB_ICON_IMAGE_KEY, dbIconImage);
    set({ dbIconImage });
  },
  setDbIconColor: (dbIconColor) => {
    persistDbIconColor(dbIconColor);
    set({ dbIconColor });
  },
  setDbIconSize: (size) => {
    const dbIconSize = clampDbIconSize(size);
    persistIconSize(DB_ICON_SIZE_KEY, dbIconSize);
    set({ dbIconSize });
  },
  setFolderIconImage: (folderIconImage) => {
    persistIconImage(FOLDER_ICON_IMAGE_KEY, folderIconImage);
    set({ folderIconImage });
  },
  setFolderIconSize: (size) => {
    const folderIconSize = clampFolderIconSize(size);
    persistIconSize(FOLDER_ICON_SIZE_KEY, folderIconSize);
    set({ folderIconSize });
  },
  setConnIconImage: (connIconImage) => {
    persistIconImage(CONN_ICON_IMAGE_KEY, connIconImage);
    set({ connIconImage });
  },
  setConnIconSize: (size) => {
    const connIconSize = clampConnIconSize(size);
    persistIconSize(CONN_ICON_SIZE_KEY, connIconSize);
    set({ connIconSize });
  },
  dismissTabHint: () => {
    persistHintOff(TAB_HINT_KEY, true);
    set({ tabHintOff: true });
  },
  dismissDiffHint: () => {
    persistHintOff(DIFF_HINT_KEY, true);
    set({ diffHintOff: true });
  },
  dismissVersionHint: () => {
    persistHintOff(VERSION_HINT_KEY, true);
    set({ versionHintOff: true });
  },
  setDockHidden: (hidden) => set({ dockHidden: hidden }),
  resetPreferences: () => {
    applyTheme('light');
    persistEditorTheme('auto');
    persistEditorFont(null);
    persistEditorFontSize(EDITOR_FONT_SIZE_DEFAULT);
    persistEditorSwitch(EDITOR_LINE_NUMBERS_KEY, true);
    persistEditorSwitch(EDITOR_FOLDING_KEY, true);
    persistEditorSwitch(EDITOR_LINKS_KEY, true);
    persistAutoCollapse(false);
    persistInspectorLimit(INSPECTOR_TAB_LIMIT_DEFAULT);
    persistInspectorUnlimited(false);
    persistKeyIconStyle('compact');
    persistTabStyle(TAB_STYLE_KEY, 'pill');
    persistTabStyle(VALUE_TAB_STYLE_KEY, 'pill');
    persistIconImage(DB_ICON_IMAGE_KEY, null);
    persistDbIconColor(null);
    persistIconSize(DB_ICON_SIZE_KEY, DB_ICON_SIZE_DEFAULT);
    persistIconImage(FOLDER_ICON_IMAGE_KEY, null);
    persistIconSize(FOLDER_ICON_SIZE_KEY, FOLDER_ICON_SIZE_DEFAULT);
    persistIconImage(CONN_ICON_IMAGE_KEY, null);
    persistIconSize(CONN_ICON_SIZE_KEY, CONN_ICON_SIZE_DEFAULT);
    persistHintOff(TAB_HINT_KEY, false);
    persistHintOff(DIFF_HINT_KEY, false);
    persistHintOff(VERSION_HINT_KEY, false);
    set({
      themeMode: 'light',
      theme: 'light',
      editorTheme: 'auto',
      editorFont: null,
      editorFontSize: EDITOR_FONT_SIZE_DEFAULT,
      editorLineNumbers: true,
      editorFolding: true,
      editorLinks: true,
      autoCollapseOnOpen: false,
      inspectorTabLimit: INSPECTOR_TAB_LIMIT_DEFAULT,
      inspectorUnlimited: false,
      keyIconStyle: 'compact',
      tabStyle: 'pill',
      valueTabStyle: 'pill',
      dbIconImage: null,
      dbIconColor: null,
      dbIconSize: DB_ICON_SIZE_DEFAULT,
      folderIconImage: null,
      folderIconSize: FOLDER_ICON_SIZE_DEFAULT,
      connIconImage: null,
      connIconSize: CONN_ICON_SIZE_DEFAULT,
      tabHintOff: false,
      diffHintOff: false,
      versionHintOff: false,
    });
  },
}));

// A window set to follow the system repaints when the system does. Only the
// resolved palette is written here — the choice stays `system`, so the settings
// page keeps showing it and a restart resolves again.
try {
  window
    .matchMedia('(prefers-color-scheme: dark)')
    .addEventListener('change', (event) => {
      if (useUiStore.getState().themeMode !== 'system') {
        return;
      }
      const theme: Theme = event.matches ? 'dark' : 'light';
      document.documentElement.dataset.theme = theme;
      useUiStore.setState({ theme });
    });
} catch {
  // No `matchMedia` in this webview: `system` resolves once, at startup.
}

/** A cap of one, with no unlimited lift, is the single-key inspector. The basic
 * edition is always single-tab; the stored preference only matters with Pro. */
export function useInspectorSingle(): boolean {
  const configured = useUiStore(
    (state) => !state.inspectorUnlimited && state.inspectorTabLimit === 1,
  );
  const multiTab = useEditionStore((state) => state.info === null || state.info.capabilities.multiTab);
  return !multiTab || configured;
}
