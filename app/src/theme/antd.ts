import { theme as antdAlgorithms } from 'antd';
import type { ThemeConfig } from 'antd';

import type { Theme } from '../store/ui';

/**
 * Ant Design's own seed, kept literal so `getDesignToken` can derive the hover /
 * active / tint ramp from it. `--font-sans` stays defined in tokens.css and is
 * referenced here rather than duplicated.
 *
 * The two reds have to stay apart: the brand is a deep tomato, so the error hue
 * is a volcano orange — one colour per job, and a failed write never looks like
 * the app's own accent.
 */
const SEED = {
  colorPrimary: '#d9382e',
  colorInfo: '#d9382e',
  colorSuccess: '#52c41a',
  colorWarning: '#faad14',
  colorError: '#d4380d',
  // The one radius every antd control draws from. Three pixels is a trace of a
  // corner rather than a rounded box, and it derives SM=3 / XS=1 / LG=3, so a
  // tag, a button, a field and a dialog all come out on the same near-square
  // step. Raising it here raises the whole app: tokens.css only carries
  // `--radius-sm` as a cold-start copy of this number.
  borderRadius: 3,
  fontSize: 14,
  controlHeight: 32,
  controlHeightSM: 22,
  controlHeightLG: 40,
  fontFamily: 'var(--font-sans)',
} as const;

/**
 * What antd's algorithms get told not to decide.
 *
 * Two things come from the reference palette instead of antd's own maths. The
 * neutral ramp is a true grey (#1f1f1f under everything, a #292929 panel), where
 * antd's algorithms derive greys off pure black and white — the app's panels,
 * borders and text steps are all drawn from the same ramp as antd's surfaces,
 * so the whole of it has to be pinned here rather than half-copied from the
 * algorithm. And the dark algorithm walks every published colour back down a
 * step of its own palette — a pinned #f85149 is handed to components as
 * #d64841 — so the dark accent and error are written one shade above where
 * they should land, which is also the only way to get a red bright enough to
 * hold up on a near-black surface.
 *
 * Everything else — the hover / active steps, the status tints, motion, shadow —
 * stays antd's, and tokens.css copies the published result. This file is still
 * the only place a colour is decided.
 *
 * The dark text steps are the one place the reference is not copied. Primer
 * paints all three as blue-grey — a secondary of #8b949e is a dim grey card to
 * the eye long before it is unreadable text — and on a near-black panel that
 * tint is the first thing picked up. So the dark ramp is three neutral whites:
 * full white, a white with only a trace of cool left in it, and one grey kept
 * for placeholders and glyphs, which are never a line you have to read. The
 * light theme copies Primer as measured; its steps are ink and carry no tint.
 */
const PRIMER: Record<Theme, Record<string, string>> = {
  dark: {
    colorBgLayout: '#1f1f1f',
    colorBgContainer: '#292929',
    colorBgElevated: '#313131',
    colorBorder: '#3c3c3c',
    colorBorderSecondary: '#313131',
    colorSplit: 'rgba(255, 255, 255, 0.1)',
    colorText: '#ffffff',
    colorTextSecondary: '#d4d4d4',
    colorTextTertiary: '#9d9d9d',
    colorFillTertiary: 'rgba(255, 255, 255, 0.1)',
    colorFillSecondary: 'rgba(255, 255, 255, 0.16)',
    colorFillContent: 'rgba(255, 255, 255, 0.16)',
    colorFill: 'rgba(255, 255, 255, 0.3)',
    colorBgSpotlight: '#3a3a3a',
    colorPrimary: '#f85149',
    colorPrimaryBg: '#38242a',
    colorError: '#db6d28',
    controlItemBgHover: 'rgba(255, 255, 255, 0.1)',
    controlItemBgActive: '#38242a',
  },
  light: {
    // The light ramp of the reference: a cool near-white canvas under the rail,
    // a white panel for everything the reader works on, and neutral hairlines
    // between them. The greys stay neutral — a blue-grey secondary reads as a
    // dim card long before it reads as unreadable text.
    colorBgLayout: '#f4f5f7',
    colorBgContainer: '#ffffff',
    colorBgElevated: '#ffffff',
    colorBorder: '#dcdfe3',
    colorBorderSecondary: '#eef0f2',
    colorSplit: '#e5e7eb',
    colorText: '#1f2937',
    // One notch under the reference's #6b7280: the muted step is also painted on
    // the hover and wash chips (#f3f4f6, #eceef2), where the reference's grey
    // measures 4.2-4.4:1 — under the floor every chip has to clear.
    colorTextSecondary: '#636a77',
    colorTextTertiary: '#9ca3af',
    colorFillTertiary: '#f3f4f6',
    colorFillSecondary: '#eceef2',
    colorFillContent: '#d1d5db',
    colorFill: '#9ca3af',
    colorBgSpotlight: 'rgba(31, 41, 55, 0.92)',
    // The tint antd derives from the seed is a washed peach; the reference paints
    // a selected row in a pale brand wash, which is also what keeps the selection
    // readable next to the grey hover.
    colorPrimaryBg: '#fceceb',
    controlItemBgHover: '#f3f4f6',
    controlItemBgActive: '#fceceb',
  },
};

/**
 * The one place the palette is decided. See `PRIMER` for what is pinned and why;
 * tokens.css copies both the pins and whatever antd derives around them.
 */
export function antdThemeConfig(theme: Theme): ThemeConfig {
  return {
    algorithm:
      theme === 'dark' ? antdAlgorithms.darkAlgorithm : antdAlgorithms.defaultAlgorithm,
    token: { ...SEED, ...PRIMER[theme] },
    components: {
      // 44x22 is what `--control-h` (controlHeightSM) is set to, so a switch and
      // the small buttons sharing its row come out the same height.
      Switch: { trackHeight: 22, trackMinWidth: 44 },
      Button: { fontWeight: 500, paddingInlineSM: 9 },
      Modal: { titleFontSize: 15 },
      // Guards the keyspace tree's windowing math: a row that antd renders at
      // its own 24px default would desync `ROW_HEIGHT` in KeyTree/SearchTree.
      Tree: { titleHeight: 28 },
      // A slider reads as a hairline here, not as a 4px bar — the 3px rail and
      // the 11px cap are what the settings page drew before antd took it over.
      Slider: { railSize: 3, handleSize: 11, handleSizeHover: 12 },
      Table: {
        // A sticky header has to hide the rows sliding under it, so it keeps an
        // opaque container surface rather than antd's translucent `colorFillAlter`.
        // Row hover is left at antd's own `controlItemBgHover`, which is what the
        // app-drawn tables read through `--item-hover`.
        headerBg: theme === 'dark' ? '#292929' : '#ffffff',
      },
    },
  };
}

/** Every computed token, so a mistyped name below is a compile error. */
type AntdToken = ReturnType<typeof antdAlgorithms.getDesignToken>;

/**
 * The console's terminal mode paints a black shell no app theme may brighten, so
 * the antd controls inside it — the dial, the header buttons, and every menu one
 * of them opens — have to flip to the dark ramp with it. Only the three surfaces
 * differ from the app's own dark.
 *
 * The app theme is deliberately not consulted: the shell is dark whatever the
 * page behind it is, and carrying the light theme's ramp in would bring its
 * pale fills with it — a hovered menu row painted #f3f4f6 under this shell's
 * near-white ink, which hides the row it is meant to mark.
 */
export function consoleTerminalConfig(): ThemeConfig {
  const base = antdThemeConfig('dark');
  return {
    ...base,
    token: {
      ...base.token,
      colorBgContainer: '#06070a',
      // A menu opened from this shell floats over the shell rather than over the
      // app, and its ink is the near-white pinned below; this is the raised
      // surface the shell itself uses for what sits above its black.
      colorBgElevated: '#12151a',
      colorText: '#f5f7fa',
    },
  };
}

/**
 * Computed token -> custom property, for the parts of the UI that stay plain
 * CSS. antd publishes its `--ant-*` variables on each component's own root, so
 * an unrelated element cannot read them; ThemeProvider copies these onto
 * `:root` instead, which keeps this file the only place the accent is decided.
 */
const BRIDGE: Record<string, keyof AntdToken> = {
  '--accent': 'colorPrimary',
  '--accent-hover': 'colorPrimaryHover',
  '--accent-soft': 'colorPrimaryBg',
  '--accent-line': 'colorPrimaryBorder',
  '--danger': 'colorError',
  '--danger-soft': 'colorErrorBg',
  '--danger-line': 'colorErrorBorder',
  '--success': 'colorSuccess',
  '--success-soft': 'colorSuccessBg',
  '--success-line': 'colorSuccessBorder',
  '--warning': 'colorWarning',
  // The rows the app still draws itself — the keyspace tree, the search tree,
  // the collection table — take the same two-step item ramp antd gives a Tree or
  // Table node, so a hover and a selection read identically everywhere.
  '--item-hover': 'controlItemBgHover',
  '--item-active': 'controlItemBgActive',
  '--item-active-hover': 'controlItemBgActiveHover',
  // Scrollbars follow antd's fill ramp: a thumb is a hover surface, not a border.
  '--scrollbar-thumb': 'colorFillContent',
  '--scrollbar-thumb-hover': 'colorFill',
  // The hover tooltip stays portalled by the app but borrows antd's spotlight,
  // so it and a real Tooltip are the same object in two skins.
  '--tooltip-bg': 'colorBgSpotlight',
  '--tooltip-fg': 'colorTextLightSolid',
  '--control-h': 'controlHeightSM',
  '--radius-sm': 'borderRadius',
};

const LENGTH_TOKENS = new Set<string>(['controlHeightSM', 'borderRadius']);

/** The custom properties to hand to `:root` for one theme. */
export function bridgeCustomProperties(config: ThemeConfig): Record<string, string> {
  const token: Partial<Record<keyof AntdToken, unknown>> = antdAlgorithms.getDesignToken(config);
  const published: Record<string, string> = {};
  for (const [property, tokenName] of Object.entries(BRIDGE)) {
    const value = token[tokenName];
    if (value === undefined) {
      continue;
    }
    published[property] =
      typeof value === 'number' && LENGTH_TOKENS.has(tokenName) ? `${value}px` : String(value);
  }
  return published;
}
