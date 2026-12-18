import type { editor } from 'monaco-editor';

import blackboard from './monaco/Blackboard.json';
import cloudsMidnight from './monaco/Clouds Midnight.json';
import cobalt from './monaco/Cobalt.json';
import cobalt2 from './monaco/Cobalt2.json';
import dawn from './monaco/Dawn.json';
import dracula from './monaco/Dracula.json';
import githubDark from './monaco/GitHub Dark.json';
import githubLight from './monaco/GitHub Light.json';
import katzenmilch from './monaco/Katzenmilch.json';
import lazy from './monaco/LAZY.json';
import merbivoreSoft from './monaco/Merbivore Soft.json';
import monokai from './monaco/Monokai.json';
import monokaiBright from './monaco/Monokai Bright.json';
import nightOwl from './monaco/Night Owl.json';
import nord from './monaco/Nord.json';
import oceanicNext from './monaco/Oceanic Next.json';
import solarizedDark from './monaco/Solarized-dark.json';
import solarizedLight from './monaco/Solarized-light.json';
import spacecadet from './monaco/SpaceCadet.json';
import textmate from './monaco/Textmate (Mac Classic).json';
import tomorrow from './monaco/Tomorrow.json';
import tomorrowNight from './monaco/Tomorrow-Night.json';
import tomorrowNightBlue from './monaco/Tomorrow-Night-Blue.json';
import tomorrowNightEighties from './monaco/Tomorrow-Night-Eighties.json';
import twilight from './monaco/Twilight.json';
import vibrantInk from './monaco/Vibrant Ink.json';

/**
 * The payload editor's palettes. `auto` is not a palette but a promise to follow
 * the app: the editor then wears Monaco's built-in vs / vs-dark, exactly as the
 * rest of the window wears this app's own light and dark. Everything else is a
 * community theme, vendored as JSON next to this file from `monaco-themes`
 * (MIT, https://github.com/brijeshb42/monaco-themes) so the desktop build ships
 * only the palettes it offers instead of the package's fifty-five. They run dark
 * first, then light, because that is the order the picker groups them in.
 */
export const EDITOR_THEMES = [
  { id: 'auto', label: 'Follow app' },
  { id: 'monokai', label: 'Monokai' },
  { id: 'monokai-bright', label: 'Monokai Bright' },
  { id: 'dracula', label: 'Dracula' },
  { id: 'nord', label: 'Nord' },
  { id: 'night-owl', label: 'Night Owl' },
  { id: 'github-dark', label: 'GitHub Dark' },
  { id: 'cobalt2', label: 'Cobalt2' },
  { id: 'cobalt', label: 'Cobalt' },
  { id: 'tomorrow-night', label: 'Tomorrow Night' },
  { id: 'tomorrow-night-blue', label: 'Tomorrow Night Blue' },
  { id: 'tomorrow-night-eighties', label: 'Tomorrow Night Eighties' },
  { id: 'oceanic-next', label: 'Oceanic Next' },
  { id: 'twilight', label: 'Twilight' },
  { id: 'merbivore-soft', label: 'Merbivore Soft' },
  { id: 'blackboard', label: 'Blackboard' },
  { id: 'clouds-midnight', label: 'Clouds Midnight' },
  { id: 'spacecadet', label: 'SpaceCadet' },
  { id: 'vibrant-ink', label: 'Vibrant Ink' },
  { id: 'solarized-dark', label: 'Solarized Dark' },
  { id: 'solarized-light', label: 'Solarized Light' },
  { id: 'github-light', label: 'GitHub Light' },
  { id: 'tomorrow', label: 'Tomorrow' },
  { id: 'dawn', label: 'Dawn' },
  { id: 'katzenmilch', label: 'Katzenmilch' },
  { id: 'lazy', label: 'LAZY' },
  { id: 'textmate-mac-classic', label: 'TextMate (Mac Classic)' },
] as const;

export type EditorTheme = (typeof EDITOR_THEMES)[number]['id'];
/** One catalogue row; `id` and `label` are the literals in the list above. */
export type EditorThemeOption = (typeof EDITOR_THEMES)[number];

/** `IPalette` in monaco-themes' shape: Monaco's own standalone theme data. */
type ThemeData = editor.IStandaloneThemeData;

/** JSON modules widen `base` to string; the data itself is already the theme. */
const DATA: Record<Exclude<EditorTheme, 'auto'>, ThemeData> = {
  monokai: monokai as unknown as ThemeData,
  'monokai-bright': monokaiBright as unknown as ThemeData,
  dracula: dracula as unknown as ThemeData,
  nord: nord as unknown as ThemeData,
  'night-owl': nightOwl as unknown as ThemeData,
  'github-dark': githubDark as unknown as ThemeData,
  cobalt2: cobalt2 as unknown as ThemeData,
  cobalt: cobalt as unknown as ThemeData,
  'tomorrow-night': tomorrowNight as unknown as ThemeData,
  'tomorrow-night-blue': tomorrowNightBlue as unknown as ThemeData,
  'tomorrow-night-eighties': tomorrowNightEighties as unknown as ThemeData,
  'oceanic-next': oceanicNext as unknown as ThemeData,
  twilight: twilight as unknown as ThemeData,
  'merbivore-soft': merbivoreSoft as unknown as ThemeData,
  blackboard: blackboard as unknown as ThemeData,
  'clouds-midnight': cloudsMidnight as unknown as ThemeData,
  spacecadet: spacecadet as unknown as ThemeData,
  'vibrant-ink': vibrantInk as unknown as ThemeData,
  'solarized-dark': solarizedDark as unknown as ThemeData,
  'solarized-light': solarizedLight as unknown as ThemeData,
  'github-light': githubLight as unknown as ThemeData,
  tomorrow: tomorrow as unknown as ThemeData,
  dawn: dawn as unknown as ThemeData,
  katzenmilch: katzenmilch as unknown as ThemeData,
  lazy: lazy as unknown as ThemeData,
  'textmate-mac-classic': textmate as unknown as ThemeData,
};

const PREFIX = 'rediscat-';

/**
 * Hand Monaco the vendored palettes. Idempotent because the editor can mount,
 * unmount and mount again, and defineTheme is a registry write, not a render.
 */
export function registerEditorThemes(instance: typeof import('monaco-editor/esm/vs/editor/editor.api')): void {
  for (const [id, data] of Object.entries(DATA)) {
    instance.editor.defineTheme(`${PREFIX}${id}`, data);
  }
}

/** The name Monaco knows the choice by: a built-in for `auto`, ours otherwise. */
export function editorThemeName(id: EditorTheme, appTheme: 'dark' | 'light'): string {
  if (id === 'auto') {
    return appTheme === 'light' ? 'vs' : 'vs-dark';
  }
  return `${PREFIX}${id}`;
}

/** Background of the picked palette, for the swatch that stands in for `auto`. */
export function editorThemeSwatch(id: EditorTheme, appTheme: 'dark' | 'light'): string | null {
  if (id !== 'auto') {
    return DATA[id].colors['editor.background'] ?? null;
  }
  return appTheme === 'light' ? '#ffffff' : '#1e1e1e';
}

/**
 * Whether a palette is dark or light — read off the theme data rather than
 * repeated beside it, so the picker's two groups cannot drift from the colours.
 * `auto` has no side of its own: it takes the window's.
 */
export function editorThemeBase(id: EditorTheme): 'dark' | 'light' | null {
  if (id === 'auto') {
    return null;
  }
  return DATA[id].base === 'vs' ? 'light' : 'dark';
}
