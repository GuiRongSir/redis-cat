import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import postcss from 'postcss';

import { describe, expect, it } from 'vitest';

/**
 * app.css pairs a `color` with a `background` in the same rule often enough that
 * the pairing can be checked without a browser, and checking it is the only way
 * to catch a regression in a colour nobody happens to be looking at. This walks
 * every such rule, resolves both sides through tokens.css for each theme, and
 * holds the result against the list below — so a new unreadable combination
 * fails here, and so does quietly "fixing" one that was on the list.
 *
 * Each entry carries why it is allowed rather than corrected. `graphic` means the
 * selector paints an icon, which WCAG measures at 3:1; `antd` and `inverted` mean
 * the value is antd's own or follows the fill-then-flip-a-foreground rule, so it
 * sits at the same ratio as antd's primary button; `nested` means the rule's fill
 * is a translucent wash over a parent's solid colour, which this file cannot see
 * and no ratio computed without it means anything.
 */

const TOKENS = readFileSync(
  fileURLToPath(new URL('../styles/tokens.css', import.meta.url)),
  'utf8',
);
const APP = readFileSync(fileURLToPath(new URL('../styles/app.css', import.meta.url)), 'utf8');

type Rgba = { r: number; g: number; b: number; a: number };

/** The declarations of one top-level block, with `{}` matched by counting. */
function blockVars(src: string, from: number): Record<string, string> {
  const open = src.indexOf('{', from);
  let depth = 0;
  let end = open;
  for (let j = open; j < src.length; j += 1) {
    if (src[j] === '{') depth += 1;
    else if (src[j] === '}' && (depth -= 1) === 0) {
      end = j;
      break;
    }
  }
  const map: Record<string, string> = {};
  for (const m of src.slice(open + 1, end).matchAll(/(--[a-z][a-z0-9-]*)\s*:\s*([^;]+);/gi)) {
    map[m[1]] = m[2].trim();
  }
  return map;
}

/** `:root` is the dark theme; the light block only carries what changes. */
const DARK = blockVars(TOKENS, 0);
const LIGHT = { ...DARK, ...blockVars(TOKENS, TOKENS.indexOf("[data-theme='light']")) };

function parseColor(value: string | undefined, map: Record<string, string>, seen = 0): Rgba | null {
  if (!value || seen > 8) return null;
  const v = value.replace(/\/\*.*?\*\//g, '').trim();
  const varMatch = v.match(/^var\((--[a-z0-9-]+)(?:\s*,\s*(.+))?\)$/i);
  if (varMatch) {
    return (
      parseColor(map[varMatch[1]], map, seen + 1) ??
      (varMatch[2] ? parseColor(varMatch[2], map, seen + 1) : null)
    );
  }
  const hex = v.match(/^#([0-9a-f]{3,8})$/i);
  if (hex) {
    const h = hex[1].length === 3 || hex[1].length === 4
      ? hex[1].split('').map((c) => c + c).join('')
      : hex[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length >= 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  const fn = v.match(/^rgba?\(([^)]+)\)$/i);
  if (fn) {
    const parts = fn[1].split(/[,\s/]+/).filter(Boolean).map((x) => (x.endsWith('%') ? parseFloat(x) / 100 : parseFloat(x)));
    if (parts.length < 3) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  }
  return null;
}

/** Composite a translucent colour onto the opaque one beneath it. */
function over(c: Rgba, base: Rgba): Rgba {
  if (c.a >= 1) return c;
  return {
    r: c.r * c.a + base.r * (1 - c.a),
    g: c.g * c.a + base.g * (1 - c.a),
    b: c.b * c.a + base.b * (1 - c.a),
    a: 1,
  };
}

function luminance(c: Rgba): number {
  const f = (x: number) => {
    const s = x / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

function contrast(a: Rgba, b: Rgba): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

type Kind = 'graphic' | 'antd' | 'inverted' | 'nested' | 'known';

interface Baseline {
  theme: 'dark' | 'light';
  sel: string;
  fg: string;
  bg: string;
  /** Rounded to two decimals; a real change here means the reason changed too. */
  ratio: number;
  kind: Kind;
}

/** The lowest ratio each kind may fall to before it stops being defensible. */
const FLOOR: Record<Kind, number> = {
  graphic: 3,
  antd: 3,
  inverted: 3,
  nested: 0,
  known: 3,
}

const BASELINE: Baseline[] = [
  { theme: 'light', sel: '.button--primary .badge--muted', fg: '#ffffff', bg: 'rgba(255, 255, 255, 0.1)', ratio: 1.0, kind: 'nested' },
  // Everything left is a white or layout-grey glyph on a solid brand fill. The
  // dark theme's fills are pinned between two opposing floors: the same colour
  // has to read as a graphic on the panel (3:1, WCAG's non-text bar), which sets
  // how dark it may go, and a lighter red only moves the white glyph further
  // away (#dc6c64 would reach 5.3:1 as a graphic but 3.3:1 under white). #d64841
  // is the last step that satisfies both, and lands the glyph at 4.32:1.
  { theme: 'dark', sel: '.ct__row--active td', fg: '#fff', bg: 'var(--accent)', ratio: 4.32, kind: 'inverted' },
  // The filter's "on" chip knocks a white glyph out of the accent fill, the same
  // inversion antd's primary button uses: on either theme's red the white lands
  // at 4.61 (light) and 4.32 (dark), so it sits a hair under the text floor.
  { theme: 'dark', sel: '.key-search .key-filter__affix--on', fg: '#ffffff', bg: 'var(--accent)', ratio: 4.32, kind: 'inverted' },
  { theme: 'dark', sel: '.key-search .key-filter__affix--on:hover', fg: '#ffffff', bg: 'var(--accent)', ratio: 4.32, kind: 'inverted' },
  // The rail's selected entry is an icon, which WCAG measures at 3:1. Its chip is
  // the raised panel and its glyph the dark theme's filled red, which reads at
  // 3.37:1 — lifting it to the ink step would stop the chip naming the brand.
  { theme: 'dark', sel: '.rail__item--active, .rail__item--active:hover', fg: 'var(--accent)', bg: 'var(--bg-elevated)', ratio: 3.37, kind: 'graphic' },
];

/** One line per rule that carries both a foreground and a fill. */
interface Pair {
  theme: 'dark' | 'light';
  sel: string;
  fg: string;
  bg: string;
  ratio: number;
}

function measurablePairs(): Pair[] {
  const rows: { sel: string; fg: string; bg: string }[] = [];
  postcss.parse(APP).walkRules((rule) => {
    const parent = rule.parent as { type?: string; name?: string } | undefined;
    if (parent?.type === 'atrule' && /keyframes/.test(parent.name ?? '')) return;
    let fg;
    let bg;
    rule.walkDecls((decl) => {
      if (decl.prop === 'color') fg = decl.value;
      if (/^(background|background-color)$/.test(decl.prop) && !/gradient|url\(/.test(decl.value)) {
        bg = decl.value;
      }
    });
    if (fg && bg) rows.push({ sel: rule.selector.replace(/\s+/g, ' ').trim(), fg, bg });
  });
  expect(rows.length, 'app.css rules carrying both a colour and a fill').toBeGreaterThan(100);

  const pairs: Pair[] = [];
  for (const theme of ['dark', 'light'] as const) {
    const map = theme === 'dark' ? DARK : LIGHT;
    const panel = parseColor(map['--bg-elevated'], map);
    if (!panel) continue;
    for (const row of rows) {
      const fgRaw = parseColor(row.fg, map);
      const bgRaw = parseColor(row.bg, map);
      if (!fgRaw || !bgRaw) continue;
      const bg = over(bgRaw, panel);
      pairs.push({ theme, sel: row.sel, fg: row.fg, bg: row.bg, ratio: contrast(over(fgRaw, bg), bg) });
    }
  }
  return pairs;
}

const keyOf = (p: { theme: string; sel: string; fg: string; bg: string }) =>
  `${p.theme}|${p.sel}|${p.fg}|${p.bg}`;

const round = (n: number) => Math.round(n * 100) / 100;

describe('app.css keeps every colour/fill pair measurable', () => {
  const pairs = measurablePairs();
  const below = pairs.filter((p) => p.ratio < 4.5);

  it('has no unreadable pair beyond the reviewed baseline', () => {
    const allowed = new Set(BASELINE.map(keyOf));
    const unexpected = below.map(keyOf).filter((k) => !allowed.has(k));
    expect(unexpected, `new pairs below 4.5:1:\n${unexpected.join('\n')}`).toEqual([]);
  });

  it('keeps the baseline itself honest', () => {
    const measured = new Map(below.map((p) => [keyOf(p), round(p.ratio)]));
    const stale = BASELINE.map(keyOf).filter((k) => !measured.has(k));
    expect(stale, `baseline entries no longer below 4.5:1 (drop them):\n${stale.join('\n')}`).toEqual([]);
  });

  it('holds each baseline entry at the ratio it was reviewed at', () => {
    const measured = new Map(pairs.map((p) => [keyOf(p), round(p.ratio)]));
    for (const entry of BASELINE) {
      const actual = measured.get(keyOf(entry));
      expect(actual, `${entry.theme} ${entry.sel}`).toBeDefined();
      // A drift of more than a hundredth means the colour moved, and with it the
      // reason it was allowed.
      expect(Math.abs((actual ?? 0) - entry.ratio), `${entry.theme} ${entry.sel} moved`).toBeLessThan(
        0.011,
      );
      expect(actual!, `${entry.theme} ${entry.sel} under its ${entry.kind} floor`).toBeGreaterThanOrEqual(
        FLOOR[entry.kind],
      );
    }
  });
});

/*
 * The payload editor is not checked here: it runs on Monaco's own vs / vs-dark
 * themes, whose background and token colours belong to the editor, not to this
 * app's token file. The sweep above still holds every colour the app declares.
 */

describe('value panel head geometry', () => {
  // Close now lives in the overflow menu, so the last key action owns the row's
  // right edge and shares the payload bar's 12px inset.
  it('aligns the last action with the payload bar below', () => {
    const row = APP.match(/\.value-panel__titlerow\s*\{([^}]*)\}/);
    const head = APP.match(/\.value-panel__head\s*\{([^}]*)\}/);
    expect(row, 'titlerow rule').toBeTruthy();
    expect(head, 'head rule').toBeTruthy();
    const rowPadding = Number(row![1].match(/padding-right:\s*(\d+)px/)?.[1]);
    const headPadding = Number(head![1].match(/padding:\s*\d+px\s+(\d+)px/)?.[1]);
    expect(rowPadding + headPadding, 'right inset of the last action').toBe(12);
  });

  it('keeps the collection bar inside the padded body', () => {
    const bar = APP.match(/\.collection__bar\s*\{([^}]*)\}/)?.[1] ?? '';
    const declarations = bar.replace(/\/\*.*?\*\//g, '');
    expect(declarations, 'no negative margins').not.toMatch(/margin(?:-left|-right)?:\s*-/);
    expect(declarations).toMatch(/padding:\s*0\s+6px;/);
  });

  it('keeps the find box on its compact width', () => {
    const find = APP.match(/\.collection__find\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(find).toMatch(/flex:\s*1 1 140px/);
    expect(find).toMatch(/max-width:\s*220px/);
  });

  it('keeps the key actions on the 32px band', () => {
    expect(APP).toMatch(/\.value-panel__titlerow \.value-op-icon\s*\{[^}]*width:\s*32px/);
    expect(APP).toMatch(/\.value-panel__titlerow \.value-more-trigger\s*\{[^}]*width:\s*32px/);
  });

  it('leaves no standalone close button in the panel head', () => {
    expect(APP).not.toMatch(/\.value-panel__close\s*\{/);
  });
});

describe('terminal panels keep the application theme', () => {
  // A bookmark strip lives inside the console's terminal section. Its surface
  // follows the application theme while the section repaints the plain ink for
  // a black shell, so the two must be resolved on different elements.
  it('pins every application alias to the plain name on the root', () => {
    const aliases = Object.entries(DARK).filter(([name]) => name.startsWith('--app-'));
    expect(aliases.length).toBeGreaterThan(0);
    for (const [name, value] of aliases) {
      expect(value, name).toBe(`var(--${name.slice('--app-'.length)})`);
    }
  });

  it('rebinds the bookmark strip to those aliases inside the terminal shell', () => {
    const rule = APP.match(/\.console--terminal \.favorite-panel\s*\{([^}]*)\}/);
    expect(rule, 'terminal bookmark reset rule').toBeTruthy();
    const declarations = [...rule![1].matchAll(/(--[a-z][a-z0-9-]*)\s*:\s*([^;]+);/gi)];
    expect(declarations.length).toBeGreaterThan(0);
    for (const [, name, value] of declarations) {
      expect(value.trim(), name).toBe(`var(--app-${name.slice(2)})`);
    }
  });

  it('resolves the copied ink to the application theme, not the terminal shell', () => {
    expect(parseColor('var(--app-text)', LIGHT)).toEqual(parseColor('var(--text)', LIGHT));
    expect(parseColor('var(--app-text)', LIGHT)).not.toEqual(parseColor('#f5f7fa', LIGHT));
  });
});

describe('tokens.css keeps its readable foreground steps', () => {
  // `--peer-ink` is deliberately absent: the command monitor's blue is a pinned
  // shade (#3875f6) rather than one of the ramp's inks, and it measures 3.7:1 on
  // the light card. A 4.5 floor here would only be met by painting a different
  // blue under the same name, so the rule is reviewed rather than measured.
  const INK = ['--accent-ink', '--danger-ink', '--success-ink'];
  /** The surfaces an ink is actually painted on: the layout ground, a panel, and
   * the terminal shell, which pins the dark steps for both themes. */
  const SURFACES = ['--bg', '--bg-elevated', '--input-bg'];

  for (const theme of ['dark', 'light'] as const) {
    it(`reads every ${theme} ink on every ${theme} surface`, () => {
      const map = theme === 'dark' ? DARK : LIGHT;
      for (const ink of INK) {
        const fg = parseColor(`var(${ink})`, map);
        expect(fg, `${ink} resolves in ${theme}`).toBeTruthy();
        for (const surface of SURFACES) {
          const bg = parseColor(`var(${surface})`, map);
          expect(bg, `${surface} resolves in ${theme}`).toBeTruthy();
          expect(
            round(contrast(over(fg!, bg!), bg!)),
            `${ink} on ${surface} in ${theme}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });

    it(`keeps the ${theme} type badges legible on their own tint`, () => {
      const map = theme === 'dark' ? DARK : LIGHT;
      const types = ['string', 'hash', 'list', 'set', 'zset', 'stream', 'json'];
      // A badge can land on either surface, so the darker one is the one that
      // decides. Measuring only the elevated white is what let five light-theme
      // labels ship at 4.2-4.5 while the test stayed green: the value panel header
      // sits on `--bg`, and the tint is the same hue as the text, so a 10% wash
      // pulls the surface most of the way toward the foreground.
      const panels = ['--bg', '--bg-elevated'].map((surface) => ({ surface, colour: parseColor(map[surface], map)! }));
      for (const t of types) {
        const fg = parseColor(`var(--type-${t})`, map);
        const bg = parseColor(`var(--type-${t}-soft)`, map);
        if (!fg || !bg) continue;
        for (const { surface, colour: panel } of panels) {
          const wash = over(bg, panel);
          expect(
            round(contrast(over(fg, wash), wash)),
            `--type-${t} on its badge over ${surface} (${map[surface]}) in ${theme}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
});
