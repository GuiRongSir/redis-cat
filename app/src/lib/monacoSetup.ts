import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
// Everything an editor needs beyond the bare API — find, folding, hover,
// context menu — but without the language packs: a language service or a
// tokeniser is the concern of whichever editor shows that language.
import 'monaco-editor/esm/vs/editor/edcore.main';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';

import { registerEditorThemes } from '../theme/editorThemes';
import { openExternal } from './openExternal';

/**
 * Monaco's one-time wiring, done by importing this module.
 *
 * Both the payload editor and the diff view need the same three things: a local
 * copy of the editor rather than the loader's CDN default, a worker pool bundled
 * with the app, and the community palettes the settings page offers. Doing it
 * per component would leave two of everything with whichever mounted last
 * winning, so it is done once here and imported for its side effects.
 */

// Monaco ships its own worker pool; the JSON service needs a worker of its own
// and everything else (word wraps, find) rides the core editor worker. The
// `?worker` imports let Vite bundle both, so the desktop build never reaches
// for a CDN.
self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    return label === 'json' ? new JsonWorker() : new EditorWorker();
  },
};

// The package's default loader fetches Monaco from a CDN; point it at the copy
// that came with the app instead, and hand it the same instance this module
// already imported so models are shared.
loader.config({ monaco });

// The community palettes are data, not built into the editor, so they are handed
// to Monaco once here: every editor then only has to name its choice.
registerEditorThemes(monaco);

// Following a link in a payload ends in Monaco's default opener, which hands an
// http(s) address to `window.open` — and a Tauri window has no tab to open it
// in, so the click lands nowhere. Those addresses leave for the system's own
// browser instead. Whether a payload's links are clickable at all is still the
// settings page's switch: Monaco only looks for them when the editor enables
// them.
const nativeWindowOpen = window.open.bind(window);
window.open = (url?: string | URL, target?: string, features?: string) => {
  const href = typeof url === 'string' ? url : url instanceof URL ? url.href : '';
  if (/^https?:\/\//i.test(href)) {
    void openExternal(href);
    return null;
  }
  return nativeWindowOpen(url, target, features);
};

// Nothing is exported: this module exists to be imported. Keep it a bare
// specifier import at every call site — a named type-only import would let the
// compiler drop it and the loader would fall back to its CDN default, which the
// desktop build blocks.
