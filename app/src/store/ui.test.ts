import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CONN_ICON_SIZE_DEFAULT,
  CONN_ICON_SIZE_MAX,
  CONN_ICON_SIZE_MIN,
  DB_ICON_SIZE_DEFAULT,
  DB_ICON_SIZE_MAX,
  DB_ICON_SIZE_MIN,
  EDITOR_FONT_SIZE_DEFAULT,
  EDITOR_FONT_SIZE_MAX,
  EDITOR_FONT_SIZE_MIN,
  FOLDER_ICON_SIZE_DEFAULT,
  FOLDER_ICON_SIZE_MAX,
  FOLDER_ICON_SIZE_MIN,
  INSPECTOR_TAB_LIMIT_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  clampConnIconSize,
  clampDbIconSize,
  clampEditorFontSize,
  clampFolderIconSize,
  isFullPagePanel,
  useUiStore,
  type ActivePanel,
} from './ui';

// ui.ts pulls locale helpers from ../i18n, whose module init touches
// localStorage/navigator — unavailable under the node test env. Stub it out.
vi.mock('../i18n', () => ({
  detectLocale: () => 'en',
  applyLocale: vi.fn(),
}));

/** Every module that takes the main area for itself, as one page shell. */
const MODULE_PANELS: ActivePanel[] = ['history', 'settings'];

function installStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
  };
  vi.stubGlobal('localStorage', storage);
  return storage;
}

describe('ui store', () => {
  let storage: ReturnType<typeof installStorage>;

  beforeEach(() => {
    storage = installStorage();
    useUiStore.setState({
      activePanel: 'connections',
      sidebarWidth: null,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('switches and persists the active panel', () => {
    useUiStore.getState().setActivePanel('history');
    expect(useUiStore.getState().activePanel).toBe('history');
    expect(storage.getItem('rediscat.panel')).toBe('history');
  });

  it('re-expands a collapsed sidebar when the connections panel is chosen', () => {
    useUiStore.setState({ activePanel: 'connections', sidebarCollapsed: true });
    useUiStore.getState().setActivePanel('connections');
    expect(useUiStore.getState().activePanel).toBe('connections');
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);
    expect(storage.getItem('rediscat.sidebar')).toBe('expanded');
  });

  it('collapses the sidebar when the active connections entry is clicked again', () => {
    useUiStore.setState({ activePanel: 'connections', sidebarCollapsed: false });
    useUiStore.getState().setActivePanel('connections');
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    expect(storage.getItem('rediscat.sidebar')).toBe('collapsed');
  });

  it('reveals an expanded sidebar when switching in from another panel', () => {
    useUiStore.setState({ activePanel: 'history', sidebarCollapsed: true });
    useUiStore.getState().setActivePanel('connections');
    expect(useUiStore.getState().activePanel).toBe('connections');
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);
  });

  it('remembers the width the connections column was dragged to', () => {
    useUiStore.getState().setSidebarWidth(320);
    expect(useUiStore.getState().sidebarWidth).toBe(320);
    expect(storage.getItem('rediscat.sidebarWidth')).toBe('320');
  });

  it('keeps a dragged width inside the column range', () => {
    useUiStore.getState().setSidebarWidth(64);
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_WIDTH_MIN);
    useUiStore.getState().setSidebarWidth(4000);
    expect(useUiStore.getState().sidebarWidth).toBe(SIDEBAR_WIDTH_MAX);
  });

  it('hides and shows the panel column from the status strip toggle', () => {
    useUiStore.setState({ activePanel: 'history', sidebarCollapsed: false });
    useUiStore.getState().toggleSidebar();
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    expect(storage.getItem('rediscat.sidebar')).toBe('collapsed');
    // The rail entry stays selected; only the column goes away.
    expect(useUiStore.getState().activePanel).toBe('history');

    useUiStore.getState().toggleSidebar();
    expect(useUiStore.getState().sidebarCollapsed).toBe(false);
    expect(storage.getItem('rediscat.sidebar')).toBe('expanded');
  });

  it('opens a module page without touching the connections column', () => {
    for (const panel of MODULE_PANELS) {
      useUiStore.setState({ activePanel: 'connections', sidebarCollapsed: true });
      useUiStore.getState().setActivePanel(panel);
      expect(useUiStore.getState().activePanel).toBe(panel);
      // The page owns the main area; the column behind it is left as it was.
      expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    }
  });

  it('leaves the connections list as the only module still in the column', () => {
    expect(isFullPagePanel('connections')).toBe(false);
    expect(MODULE_PANELS.every(isFullPagePanel)).toBe(true);
  });

  it('leaves a module page when its rail entry is picked again', () => {
    useUiStore.setState({ activePanel: 'settings', sidebarCollapsed: true });
    useUiStore.getState().setActivePanel('settings');
    expect(useUiStore.getState().activePanel).toBe('connections');
    expect(storage.getItem('rediscat.panel')).toBe('connections');
    // Returning is not a collapse request: the column stays as it was.
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
  });

  it('shows the workspace for a connection opened from a module page', () => {
    useUiStore.setState({ activePanel: 'settings' });
    useUiStore.getState().showWorkspace();
    expect(useUiStore.getState().activePanel).toBe('connections');
    expect(storage.getItem('rediscat.panel')).toBe('connections');
  });

  it('bumps the licence navigation signal each time the licence page opens', () => {
    useUiStore.setState({ activePanel: 'history', settingsGroup: null, licenseNavSeq: 0 });
    useUiStore.getState().openSettingsLicense();
    expect(useUiStore.getState().activePanel).toBe('settings');
    expect(useUiStore.getState().settingsGroup).toBe('license');
    expect(useUiStore.getState().licenseNavSeq).toBe(1);

    useUiStore.getState().openSettingsLicense();
    expect(useUiStore.getState().licenseNavSeq).toBe(2);
  });

  it('collapses the rail onto the connections panel when a connection opens', () => {
    useUiStore.setState({ activePanel: 'history', sidebarCollapsed: false });
    useUiStore.getState().collapseSidebar();
    expect(useUiStore.getState().activePanel).toBe('connections');
    expect(useUiStore.getState().sidebarCollapsed).toBe(true);
    expect(storage.getItem('rediscat.sidebar')).toBe('collapsed');
  });

  it('persists the auto-collapse preference both ways', () => {
    useUiStore.getState().setAutoCollapseOnOpen(false);
    expect(useUiStore.getState().autoCollapseOnOpen).toBe(false);
    expect(storage.getItem('rediscat.autoCollapse')).toBe('disabled');
    useUiStore.getState().setAutoCollapseOnOpen(true);
    expect(useUiStore.getState().autoCollapseOnOpen).toBe(true);
    expect(storage.getItem('rediscat.autoCollapse')).toBe('enabled');
  });

  it('starts with the rail left alone, since folding it away is a choice', async () => {
    vi.resetModules();
    const fresh = await import('./ui');
    expect(fresh.useUiStore.getState().autoCollapseOnOpen).toBe(false);
    fresh.useUiStore.getState().setAutoCollapseOnOpen(true);
    expect(fresh.useUiStore.getState().autoCollapseOnOpen).toBe(true);
  });

  it('persists a dragged inspector cap, clamped to the slider range', () => {
    useUiStore.getState().setInspectorTabLimit(12);
    expect(useUiStore.getState().inspectorTabLimit).toBe(12);
    expect(storage.getItem('rediscat.inspectorTabLimit')).toBe('12');

    useUiStore.getState().setInspectorTabLimit(99);
    expect(useUiStore.getState().inspectorTabLimit).toBe(32);
    expect(storage.getItem('rediscat.inspectorTabLimit')).toBe('32');

    useUiStore.getState().setInspectorTabLimit(-3);
    expect(useUiStore.getState().inspectorTabLimit).toBe(1);
  });

  it('persists the unlimited switch', () => {
    useUiStore.getState().setInspectorUnlimited(true);
    expect(useUiStore.getState().inspectorUnlimited).toBe(true);
    expect(storage.getItem('rediscat.inspectorUnlimited')).toBe('on');

    useUiStore.getState().setInspectorUnlimited(false);
    expect(useUiStore.getState().inspectorUnlimited).toBe(false);
    expect(storage.getItem('rediscat.inspectorUnlimited')).toBe('off');
  });

  it('persists a chosen face and drops it when the field is cleared', () => {
    useUiStore.getState().setEditorFont('  Fira Code  ');
    expect(useUiStore.getState().editorFont).toBe('Fira Code');
    expect(storage.getItem('rediscat.editorFont')).toBe('Fira Code');

    useUiStore.getState().setEditorFont('   ');
    expect(useUiStore.getState().editorFont).toBeNull();
    expect(storage.getItem('rediscat.editorFont')).toBeNull();
  });

  it('keeps an editor font size inside the readable range', () => {
    useUiStore.getState().setEditorFontSize(9);
    expect(useUiStore.getState().editorFontSize).toBe(EDITOR_FONT_SIZE_MIN);
    expect(storage.getItem('rediscat.editorFontSize')).toBe('10');

    useUiStore.getState().setEditorFontSize(40);
    expect(useUiStore.getState().editorFontSize).toBe(EDITOR_FONT_SIZE_MAX);

    // A size is whole pixels: a half step rounds rather than landing between.
    useUiStore.getState().setEditorFontSize(13.6);
    expect(useUiStore.getState().editorFontSize).toBe(14);
  });

  it('falls back to the default size for a value that is not a number', () => {
    expect(clampEditorFontSize(Number.NaN)).toBe(EDITOR_FONT_SIZE_DEFAULT);
    expect(clampEditorFontSize(Number.POSITIVE_INFINITY)).toBe(EDITOR_FONT_SIZE_DEFAULT);
  });

  it('opens every editor switch on until one is turned off', async () => {
    useUiStore.getState().setEditorLineNumbers(false);
    useUiStore.getState().setEditorFolding(false);
    useUiStore.getState().setEditorLinks(false);
    expect(storage.getItem('rediscat.editorLineNumbers')).toBe('off');
    expect(storage.getItem('rediscat.editorFolding')).toBe('off');
    expect(storage.getItem('rediscat.editorLinks')).toBe('off');

    vi.resetModules();
    storage.clear();
    const fresh = await import('./ui');
    expect(fresh.useUiStore.getState().editorLineNumbers).toBe(true);
    expect(fresh.useUiStore.getState().editorFolding).toBe(true);
    expect(fresh.useUiStore.getState().editorLinks).toBe(true);
  });

  it('restores a stored face, size and switch on launch', async () => {
    storage.setItem('rediscat.editorFont', 'Menlo');
    storage.setItem('rediscat.editorFontSize', '99');
    storage.setItem('rediscat.editorLinks', 'off');
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().editorFont).toBe('Menlo');
    expect(stored.useUiStore.getState().editorFontSize).toBe(EDITOR_FONT_SIZE_MAX);
    expect(stored.useUiStore.getState().editorLinks).toBe(false);
  });

  it('starts capped at eight with the switch off, and restores a stored cap', async () => {
    vi.resetModules();
    const fresh = await import('./ui');
    expect(fresh.useUiStore.getState().inspectorTabLimit).toBe(8);
    expect(fresh.useUiStore.getState().inspectorUnlimited).toBe(false);

    storage.setItem('rediscat.inspectorTabLimit', '40');
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().inspectorTabLimit).toBe(32);
  });

  it('reads older "no cap" data as the unlimited switch plus the default width', async () => {
    storage.setItem('rediscat.inspectorTabLimit', '0');
    vi.resetModules();
    const legacy = await import('./ui');
    expect(legacy.useUiStore.getState().inspectorUnlimited).toBe(true);
    expect(legacy.useUiStore.getState().inspectorTabLimit).toBe(8);
  });

  it('keeps a chosen database picture as its own preference', () => {
    const image = 'data:image/png;base64,AAAA';
    useUiStore.getState().setDbIconImage(image);
    expect(useUiStore.getState().dbIconImage).toBe(image);
    expect(storage.getItem('rediscat.dbIconImage')).toBe(image);
  });

  it('clears the database picture without touching its tint', () => {
    useUiStore.getState().setDbIconImage('data:image/png;base64,AAAA');
    useUiStore.getState().setDbIconColor('#3e63dd');
    useUiStore.getState().setDbIconImage(null);
    expect(useUiStore.getState().dbIconImage).toBeNull();
    expect(storage.getItem('rediscat.dbIconImage')).toBeNull();
    expect(useUiStore.getState().dbIconColor).toBe('#3e63dd');
  });

  it('drops the stored database tint when set to null', () => {
    useUiStore.getState().setDbIconColor('#00a63e');
    useUiStore.getState().setDbIconColor(null);
    expect(useUiStore.getState().dbIconColor).toBeNull();
    expect(storage.getItem('rediscat.dbIconColor')).toBeNull();
  });

  it('restores a database picture and tint on launch', async () => {
    storage.setItem('rediscat.dbIconImage', 'data:image/png;base64,AAAA');
    storage.setItem('rediscat.dbIconColor', '#3e63dd');
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().dbIconImage).toBe('data:image/png;base64,AAAA');
    expect(stored.useUiStore.getState().dbIconColor).toBe('#3e63dd');
  });

  it('ignores a stored database mark that is not a picture', async () => {
    storage.setItem('rediscat.dbIconImage', 'https://example.com/mark.png');
    vi.resetModules();
    const fresh = await import('./ui');
    expect(fresh.useUiStore.getState().dbIconImage).toBeNull();
  });

  it('keeps a chosen database mark size inside its bounds', () => {
    useUiStore.getState().setDbIconSize(DB_ICON_SIZE_MAX + 6);
    expect(useUiStore.getState().dbIconSize).toBe(DB_ICON_SIZE_MAX);
    expect(storage.getItem('rediscat.dbIconSize')).toBe(String(DB_ICON_SIZE_MAX));

    useUiStore.getState().setDbIconSize(DB_ICON_SIZE_MIN - 4);
    expect(useUiStore.getState().dbIconSize).toBe(DB_ICON_SIZE_MIN);
  });

  it('falls back to the default mark size for junk', () => {
    expect(clampDbIconSize(Number.NaN)).toBe(DB_ICON_SIZE_DEFAULT);
  });

  it('restores a stored database mark size on launch, clamped to the range', async () => {
    storage.setItem('rediscat.dbIconSize', '40');
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().dbIconSize).toBe(DB_ICON_SIZE_MAX);
  });

  it('keeps a chosen folder picture and size as their own preferences', () => {
    const image = 'data:image/png;base64,BBBB';
    useUiStore.getState().setFolderIconImage(image);
    expect(useUiStore.getState().folderIconImage).toBe(image);
    expect(storage.getItem('rediscat.folderIconImage')).toBe(image);

    useUiStore.getState().setFolderIconSize(FOLDER_ICON_SIZE_MAX + 5);
    expect(useUiStore.getState().folderIconSize).toBe(FOLDER_ICON_SIZE_MAX);
    expect(storage.getItem('rediscat.folderIconSize')).toBe(String(FOLDER_ICON_SIZE_MAX));

    // Clearing the picture leaves the size alone, as the database's two halves
    // are kept apart.
    useUiStore.getState().setFolderIconImage(null);
    expect(storage.getItem('rediscat.folderIconImage')).toBeNull();
    expect(useUiStore.getState().folderIconSize).toBe(FOLDER_ICON_SIZE_MAX);
  });

  it('restores a stored folder mark on launch, and falls back on junk', async () => {
    storage.setItem('rediscat.folderIconImage', 'data:image/png;base64,BBBB');
    storage.setItem('rediscat.folderIconSize', '3');
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().folderIconImage).toBe('data:image/png;base64,BBBB');
    expect(stored.useUiStore.getState().folderIconSize).toBe(FOLDER_ICON_SIZE_MIN);

    storage.setItem('rediscat.folderIconImage', 'not-a-picture');
    storage.setItem('rediscat.folderIconSize', 'wide');
    vi.resetModules();
    const fresh = await import('./ui');
    expect(fresh.useUiStore.getState().folderIconImage).toBeNull();
    expect(fresh.useUiStore.getState().folderIconSize).toBe(FOLDER_ICON_SIZE_DEFAULT);
  });

  it('falls back to the default folder size for junk', () => {
    expect(clampFolderIconSize(Number.NaN)).toBe(FOLDER_ICON_SIZE_DEFAULT);
  });

  it('keeps the connection list folder apart from the key folder', () => {
    const keyImage = 'data:image/png;base64,BBBB';
    const connImage = 'data:image/png;base64,CCCC';
    useUiStore.getState().setFolderIconImage(keyImage);
    useUiStore.getState().setConnIconImage(connImage);
    expect(useUiStore.getState().connIconImage).toBe(connImage);
    expect(storage.getItem('rediscat.connIconImage')).toBe(connImage);
    // The two lists carry their own marks: replacing one leaves the other.
    expect(useUiStore.getState().folderIconImage).toBe(keyImage);
    expect(storage.getItem('rediscat.folderIconImage')).toBe(keyImage);

    const keySize = useUiStore.getState().folderIconSize;
    useUiStore.getState().setConnIconSize(CONN_ICON_SIZE_MAX + 4);
    expect(useUiStore.getState().connIconSize).toBe(CONN_ICON_SIZE_MAX);
    expect(storage.getItem('rediscat.connIconSize')).toBe(String(CONN_ICON_SIZE_MAX));
    expect(useUiStore.getState().folderIconSize).toBe(keySize);
  });

  it('restores a stored connection-list folder on launch, and falls back on junk', async () => {
    storage.setItem('rediscat.connIconImage', 'data:image/png;base64,CCCC');
    storage.setItem('rediscat.connIconSize', '2');
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().connIconImage).toBe('data:image/png;base64,CCCC');
    expect(stored.useUiStore.getState().connIconSize).toBe(CONN_ICON_SIZE_MIN);

    storage.setItem('rediscat.connIconImage', 'not-a-picture');
    storage.setItem('rediscat.connIconSize', 'wide');
    vi.resetModules();
    const fresh = await import('./ui');
    expect(fresh.useUiStore.getState().connIconImage).toBeNull();
    expect(fresh.useUiStore.getState().connIconSize).toBe(CONN_ICON_SIZE_DEFAULT);
  });

  it('falls back to the default connection-list size for junk', () => {
    expect(clampConnIconSize(Number.NaN)).toBe(CONN_ICON_SIZE_DEFAULT);
  });

  it('keeps the tab card away once it was turned off', async () => {
    expect(useUiStore.getState().tabHintOff).toBe(false);
    useUiStore.getState().dismissTabHint();
    expect(useUiStore.getState().tabHintOff).toBe(true);
    expect(storage.getItem('rediscat.tabHint')).toBe('off');

    // The answer outlives the window: the next start reads it before a strip
    // ever paints.
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().tabHintOff).toBe(true);
  });

  it('keeps the compare card away once it was turned off', async () => {
    const stripsBefore = useUiStore.getState().tabHintOff;
    expect(useUiStore.getState().diffHintOff).toBe(false);
    useUiStore.getState().dismissDiffHint();
    expect(useUiStore.getState().diffHintOff).toBe(true);
    expect(storage.getItem('rediscat.diffHint')).toBe('off');
    // Its answer is its own: the strips' card is left as it was.
    expect(useUiStore.getState().tabHintOff).toBe(stripsBefore);

    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().diffHintOff).toBe(true);
  });

  it('keeps the version card away once it was turned off', async () => {
    const tabsBefore = useUiStore.getState().tabHintOff;
    const compareBefore = useUiStore.getState().diffHintOff;
    expect(useUiStore.getState().versionHintOff).toBe(false);
    useUiStore.getState().dismissVersionHint();
    expect(useUiStore.getState().versionHintOff).toBe(true);
    expect(storage.getItem('rediscat.versionHint')).toBe('off');
    // Its answer is its own: the other two cards are left as they were.
    expect(useUiStore.getState().tabHintOff).toBe(tabsBefore);
    expect(useUiStore.getState().diffHintOff).toBe(compareBefore);

    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().versionHintOff).toBe(true);
  });

  it('cuts the session strip as blocks when flat is chosen', () => {
    expect(useUiStore.getState().tabStyle).toBe('pill');
    useUiStore.getState().setTabStyle('default');
    expect(useUiStore.getState().tabStyle).toBe('default');
    expect(storage.getItem('rediscat.tabStyle')).toBe('default');
  });

  it('gives the key strip a cut of its own', () => {
    // The two strips are read in different places, so one answer never moves
    // the other.
    const sessions = useUiStore.getState().tabStyle;
    expect(useUiStore.getState().valueTabStyle).toBe('pill');
    useUiStore.getState().setValueTabStyle('default');
    expect(useUiStore.getState().valueTabStyle).toBe('default');
    expect(storage.getItem('rediscat.valueTabStyle')).toBe('default');
    expect(useUiStore.getState().tabStyle).toBe(sessions);
  });

  it('restores a stored tab style on launch, and falls back on junk', async () => {
    storage.setItem('rediscat.tabStyle', 'pill');
    storage.setItem('rediscat.valueTabStyle', 'pill');
    vi.resetModules();
    const stored = await import('./ui');
    expect(stored.useUiStore.getState().tabStyle).toBe('pill');
    expect(stored.useUiStore.getState().valueTabStyle).toBe('pill');

    storage.setItem('rediscat.tabStyle', 'stadium');
    storage.setItem('rediscat.valueTabStyle', 'stadium');
    vi.resetModules();
    const fresh = await import('./ui');
    expect(fresh.useUiStore.getState().tabStyle).toBe('pill');
    expect(fresh.useUiStore.getState().valueTabStyle).toBe('pill');
  });

  it('puts every preference the settings page owns back to its default', () => {
    // `setTheme` paints the resolved palette on the document, which the node
    // test environment does not have.
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
    const state = useUiStore.getState();
    state.setTheme('dark');
    state.setEditorTheme('nord');
    state.setEditorFont('Iosevka');
    state.setEditorFontSize(EDITOR_FONT_SIZE_MAX);
    state.setEditorLineNumbers(false);
    state.setEditorFolding(false);
    state.setEditorLinks(false);
    state.setAutoCollapseOnOpen(false);
    state.setInspectorTabLimit(3);
    state.setInspectorUnlimited(true);
    state.setKeyIconStyle('key');
    state.setTabStyle('default');
    state.setValueTabStyle('default');
    state.setDbIconImage('data:image/png;base64,AAAA');
    state.setDbIconColor('#3e63dd');
    state.setDbIconSize(DB_ICON_SIZE_MAX);
    state.setFolderIconImage('data:image/png;base64,BBBB');
    state.setFolderIconSize(FOLDER_ICON_SIZE_MAX);
    state.setConnIconImage('data:image/png;base64,CCCC');
    state.setConnIconSize(CONN_ICON_SIZE_MAX);
    state.dismissTabHint();
    state.dismissDiffHint();
    state.dismissVersionHint();

    state.resetPreferences();

    const next = useUiStore.getState();
    expect(next.themeMode).toBe('light');
    expect(next.theme).toBe('light');
    expect(next.editorTheme).toBe('auto');
    expect(next.editorFont).toBeNull();
    expect(next.editorFontSize).toBe(EDITOR_FONT_SIZE_DEFAULT);
    expect(next.editorLineNumbers).toBe(true);
    expect(next.editorFolding).toBe(true);
    expect(next.editorLinks).toBe(true);
    expect(next.autoCollapseOnOpen).toBe(false);
    expect(next.inspectorTabLimit).toBe(INSPECTOR_TAB_LIMIT_DEFAULT);
    expect(next.inspectorUnlimited).toBe(false);
    expect(next.keyIconStyle).toBe('compact');
    expect(next.tabStyle).toBe('pill');
    expect(next.valueTabStyle).toBe('pill');
    expect(next.dbIconImage).toBeNull();
    expect(next.dbIconColor).toBeNull();
    expect(next.dbIconSize).toBe(DB_ICON_SIZE_DEFAULT);
    expect(next.folderIconImage).toBeNull();
    expect(next.folderIconSize).toBe(FOLDER_ICON_SIZE_DEFAULT);
    expect(next.connIconImage).toBeNull();
    expect(next.connIconSize).toBe(CONN_ICON_SIZE_DEFAULT);
    expect(next.tabHintOff).toBe(false);
    expect(next.diffHintOff).toBe(false);
    expect(next.versionHintOff).toBe(false);
    // The stored keys are rewritten too, so a relaunch reads the defaults.
    expect(storage.getItem('rediscat.theme')).toBe('light');
    expect(storage.getItem('rediscat.editorTheme')).toBe('auto');
    expect(storage.getItem('rediscat.editorFont')).toBeNull();
    expect(storage.getItem('rediscat.tabStyle')).toBe('pill');
    expect(storage.getItem('rediscat.valueTabStyle')).toBe('pill');
    expect(storage.getItem('rediscat.dbIconImage')).toBeNull();
    expect(storage.getItem('rediscat.dbIconColor')).toBeNull();
    expect(storage.getItem('rediscat.folderIconImage')).toBeNull();
    expect(storage.getItem('rediscat.folderIconSize')).toBe(String(FOLDER_ICON_SIZE_DEFAULT));
    expect(storage.getItem('rediscat.connIconImage')).toBeNull();
    expect(storage.getItem('rediscat.connIconSize')).toBe(String(CONN_ICON_SIZE_DEFAULT));
    expect(storage.getItem('rediscat.tabHint')).toBeNull();
    expect(storage.getItem('rediscat.diffHint')).toBeNull();
    expect(storage.getItem('rediscat.versionHint')).toBeNull();
  });

  it('leaves the language alone when preferences are reset', () => {
    vi.stubGlobal('document', { documentElement: { dataset: {} } });
    useUiStore.setState({ locale: 'zh' });
    useUiStore.getState().resetPreferences();
    expect(useUiStore.getState().locale).toBe('zh');
  });
});
