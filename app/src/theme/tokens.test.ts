import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { theme as antdTheme } from 'antd';

import { describe, expect, it } from 'vitest';

import { antdThemeConfig, bridgeCustomProperties, consoleTerminalConfig } from './antd';

/**
 * tokens.css holds the colours the plain-CSS half of the app reads, and every one
 * of them is a copy of something antd computed: either republished at runtime by
 * ThemeProvider through `BRIDGE`, or written down here from `getDesignToken` for
 * the neutral ramp antd derives from its algorithm. Copying is how the two halves
 * stay one palette — and also how they quietly drift. These tests hold both kinds
 * of copy against the tokens antd actually produces, so an antd upgrade or an
 * edited default fails here instead of surfacing as a mismatched panel.
 */

const sheet = readFileSync(
  fileURLToPath(new URL('../styles/tokens.css', import.meta.url)),
  'utf8',
);

/** The `:root` block is the dark theme; the light block follows it. */
const SPLIT = sheet.indexOf("[data-theme='light']");
const DARK_BLOCK = sheet.slice(0, SPLIT);
const LIGHT_BLOCK = sheet.slice(SPLIT);

/**
 * A property's value for one theme: the light block only carries what actually
 * changes, so a size like `--control-h` is read from `:root` in both themes.
 */
function declared(theme: 'dark' | 'light', property: string): string {
  for (const block of theme === 'light' ? [LIGHT_BLOCK, DARK_BLOCK] : [DARK_BLOCK]) {
    const match = block.match(new RegExp(`${property.replace(/-/g, '\\-')}:\\s*([^;]+);`));
    if (match) {
      return match[1].trim();
    }
  }
  throw new Error(`${property} is declared in neither block`);
}

/** antd writes `rgba(255, 255, 255, 0.08)` and `#fff`; a stylesheet may spell the
 * same colour with spaces, without the leading zero, or as a long hex. Both
 * spellings are one colour, so compare a third. */
function canonical(value: string): string {
  return value
    .replace(/\s+/g, '')
    .replace(/[,(/]0\./g, (c) => `${c[0]}.`)
    .replace(/#([0-9a-f])([0-9a-f])([0-9a-f])(?![0-9a-f])/gi, '#$1$1$2$2$3$3')
    .toLowerCase();
}

/**
 * The neutral ramp, as the names tokens.css uses and the antd tokens they were
 * read from. `--bg-raised` is left out on purpose: the dark block copies
 * `colorBgElevated` (#313131) outright, but the light block's `#fafafa` is the
 * shelf between antd's container and layout grey — a surface the reference
 * paints and no token string can name.
 */
const NEUTRALS: Record<string, string> = {
  '--bg': 'colorBgLayout',
  '--bg-elevated': 'colorBgContainer',
  '--border': 'colorSplit',
  '--border-strong': 'colorBorder',
  '--hover': 'colorFillTertiary',
  '--active': 'colorFillSecondary',
  '--text': 'colorText',
  '--text-muted': 'colorTextSecondary',
  '--text-faint': 'colorTextTertiary',
  '--input-bg': 'colorBgContainer',
};

describe('tokens.css copies antd without drifting', () => {
  for (const themeName of ['dark', 'light'] as const) {
    const config = antdThemeConfig(themeName);

    it(`keeps the ${themeName} bridge identical to ThemeProvider's`, () => {
      const published = bridgeCustomProperties(config);
      expect(Object.keys(published).length).toBeGreaterThan(10);
      for (const [property, value] of Object.entries(published)) {
        expect(canonical(declared(themeName, property)), `${property} in ${themeName}`).toBe(
          canonical(value),
        );
      }
    });

    it(`keeps the ${themeName} neutral ramp identical to antd's algorithm`, () => {
      const design = antdTheme.getDesignToken(config) as unknown as Record<string, unknown>;
      for (const [property, tokenName] of Object.entries(NEUTRALS)) {
        expect(canonical(declared(themeName, property)), `${property} in ${themeName}`).toBe(
          canonical(String(design[tokenName])),
        );
      }
    });
  }
});

/**
 * The terminal shell is black in either app theme, and it paints its own ramp
 * through `.console--terminal`. What antd draws inside it — the menus its marks
 * open — has to come from the same dark ramp: a shell dressed while the page
 * behind it is light used to keep the light theme's fills, so a hovered menu row
 * came out #f3f4f6 under near-white ink and swallowed the row it marked.
 */
describe('the terminal shell never inherits the page theme', () => {
  it('draws its menus from the dark ramp whatever the page is wearing', () => {
    const design = antdTheme.getDesignToken(consoleTerminalConfig());
    expect(design.colorBgContainer).toBe('#06070a');
    expect(design.colorBgElevated).toBe('#12151a');
    expect(design.colorText).toBe('#f5f7fa');
    expect(design.colorTextSecondary).toBe('#d4d4d4');
    // The hover a menu row lifts to, and the wash a chosen one keeps.
    expect(design.controlItemBgHover).toBe('rgba(255, 255, 255, 0.1)');
    expect(design.controlItemBgActive).toBe('#38242a');
  });
});
