import { DiffEditor } from '@monaco-editor/react';
import { Loader2 } from 'lucide-react';
// The type only: Monaco itself is loaded for its side effects below, so that
// the local copy, the workers and the palettes are wired before the editor mounts.
import type * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import { useMemo } from 'react';

import '../lib/monacoSetup';
import { editorAppearanceOptions } from '../lib/editorOptions';
import { useUiStore } from '../store/ui';
import { editorThemeName } from '../theme/editorThemes';

/**
 * Two reports read as text, side by side, with the editor's own diff marking
 * the lines that differ.
 *
 * Nothing is parsed here: the whole of each side goes in as it arrived, so a
 * section this app does not know how to sort still shows up, and a line the
 * server adds in a later version is visible rather than silently unpacked. That
 * is the point of having it beside the table — the table answers "what
 * disagrees", this answers "what does each one actually say".
 */
const OPTIONS: monaco.editor.IStandaloneDiffEditorConstructionOptions = {
  automaticLayout: true,
  // A comparison is read, never corrected: both panes are the server's word.
  readOnly: true,
  originalEditable: false,
  renderSideBySide: true,
  // Two panes share one page width, so a long line has nowhere to go. Wrapping
  // it keeps the pair on screen together; the alternative is scrolling each
  // half sideways to find the place they part ways.
  diffWordWrap: 'on',
  minimap: { enabled: false },
  // The bands in the overview ruler repeat what the two panes already say, and
  // a page-wide scrollbar under them is map enough.
  renderOverviewRuler: false,
  renderMarginRevertIcon: false,
  overviewRulerLanes: 0,
  scrollBeyondLastLine: false,
  // The default: `INFO` is one `key:value` per line with no indentation to
  // speak of, so a difference in leading space is never the difference being
  // looked for. A caller comparing a payload, where whitespace is part of the
  // value, turns this off through the prop below.
  ignoreTrimWhitespace: true,
  fontLigatures: false,
  padding: { top: 8, bottom: 10 },
  scrollbar: {
    verticalScrollbarSize: 8,
    horizontalScrollbarSize: 8,
    useShadows: false,
    alwaysConsumeMouseWheel: false,
  },
};

export interface TextDiffEditorProps {
  original: string;
  modified: string;
  ariaLabel: string;
  /**
   * Whether a line that only moved its whitespace counts as unchanged. `INFO`
   * has no indentation worth reading, so the configuration report ignores it;
   * a payload's whitespace is part of the value, so an edit keeps it visible.
   */
  ignoreTrimWhitespace?: boolean;
}

export function TextDiffEditor({
  original,
  modified,
  ariaLabel,
  ignoreTrimWhitespace = true,
}: TextDiffEditorProps) {
  const appTheme = useUiStore((state) => state.theme);
  const editorTheme = useUiStore((state) => state.editorTheme);
  const editorFont = useUiStore((state) => state.editorFont);
  const editorFontSize = useUiStore((state) => state.editorFontSize);
  const editorLineNumbers = useUiStore((state) => state.editorLineNumbers);
  const editorFolding = useUiStore((state) => state.editorFolding);
  const editorLinks = useUiStore((state) => state.editorLinks);
  const options = useMemo(
    () => ({
      ...OPTIONS,
      // The same face, size and switches the payload editor reads.
      ...editorAppearanceOptions({
        font: editorFont,
        size: editorFontSize,
        lineNumbers: editorLineNumbers,
        folding: editorFolding,
        links: editorLinks,
      }),
      ignoreTrimWhitespace,
      ariaLabel,
    }),
    [
      ignoreTrimWhitespace,
      ariaLabel,
      editorFont,
      editorFontSize,
      editorLineNumbers,
      editorFolding,
      editorLinks,
    ],
  );

  return (
    <div className="text-diff" role="group" aria-label={ariaLabel}>
      <DiffEditor
        height="100%"
        language="plaintext"
        theme={editorThemeName(editorTheme, appTheme)}
        original={original}
        modified={modified}
        options={options}
        loading={<Loader2 size={15} className="spin" aria-hidden="true" />}
      />
    </div>
  );
}
