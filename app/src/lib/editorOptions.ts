import type * as monaco from 'monaco-editor/esm/vs/editor/editor.api';

import { editorFontFamily } from './editorFonts';

/**
 * The part of an editor's options that settings owns. The payload pane and the
 * comparison both spread this over their own construction options, so a face
 * or a size chosen once reads the same way in either editor.
 */
export interface EditorAppearance {
  /** The face picked by name, or null while the built-in stack applies. */
  font: string | null;
  /** Type size in pixels, already clamped by the store. */
  size: number;
  lineNumbers: boolean;
  folding: boolean;
  links: boolean;
}

export function editorAppearanceOptions({
  font,
  size,
  lineNumbers,
  folding,
  links,
}: EditorAppearance): monaco.editor.IEditorOptions {
  return {
    fontFamily: editorFontFamily(font),
    fontSize: size,
    // Monaco packs lines at the glyph height by default, which reads cramped
    // once the face is this large; 1.6em is the measure the editor shipped at.
    lineHeight: Math.round(size * 1.6),
    lineNumbers: lineNumbers ? 'on' : 'off',
    // The gutter still keeps three characters of width when the numbers are
    // off, which would leave a stripe of empty margin beside the code.
    lineNumbersMinChars: lineNumbers ? 3 : 0,
    folding,
    // With folding off the callbacks would promise a control that never comes.
    showFoldingControls: folding ? 'mouseover' : 'never',
    links,
  };
}
