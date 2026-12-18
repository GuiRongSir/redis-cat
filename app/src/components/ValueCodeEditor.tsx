import Editor from '@monaco-editor/react';
// The shared wiring first — the local copy, the worker pool, the palettes — so
// that the language packs below attach to the same instance.
import '../lib/monacoSetup';
// Only JSON here has a service, because only JSON gets validated; XML and YAML
// below are tokenisers.
import 'monaco-editor/esm/vs/language/json/monaco.contribution';
// Tokenisers only: the viewer can show a payload as XML or YAML, and both read
// better with their own colours without dragging in a language service.
import 'monaco-editor/esm/vs/basic-languages/xml/xml.contribution';
import 'monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution';
import { Loader2 } from 'lucide-react';
// The type only: Monaco itself arrives through the wiring module above.
import type * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import { useMemo } from 'react';

import { editorAppearanceOptions } from '../lib/editorOptions';
import { useUiStore } from '../store/ui';
import { editorThemeName } from '../theme/editorThemes';

/**
 * A payload is text, not a form field, so it is edited in a real code editor:
 * line wrapping, undo, find, folding, bracket pairing and JSON validation all
 * come from Monaco, and it wears whichever palette settings hands it: Monaco's
 * own vs / vs-dark by default, or one of the registered community themes. What
 * the gutter and the code surface show — line numbers, the fold gutter, the
 * current-line band, the token colours — is the editor's, so nothing has to be
 * drawn or tinted beside it. No minimap and no overview ruler, because this
 * surface is a few hundred pixels wide.
 */
const OPTIONS: monaco.editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  minimap: { enabled: false },
  glyphMargin: false,
  // Fold the payload the way VS Code folds a document: a long JSON object can
  // be closed down to its first line. Whether the chevrons are there at all,
  // like the face and the gutter, is settings' call — see the options below.
  foldingStrategy: 'auto',
  foldingHighlight: true,
  unfoldOnClickAfterEndOfLine: true,
  renderLineHighlight: 'line',
  overviewRulerLanes: 0,
  hideCursorInOverviewRuler: true,
  scrollBeyondLastLine: false,
  wordWrap: 'on',
  wrappingIndent: 'none',
  fontLigatures: false,
  padding: { top: 8, bottom: 10 },
  tabSize: 2,
  detectIndentation: false,
  insertSpaces: true,
  // A wheel that reaches the end of the payload hands the rest of the gesture
  // to the panel around it instead of trapping it inside the editor.
  scrollbar: {
    verticalScrollbarSize: 8,
    horizontalScrollbarSize: 8,
    useShadows: false,
    alwaysConsumeMouseWheel: false,
  },
  quickSuggestions: false,
  suggestOnTriggerCharacters: false,
  wordBasedSuggestions: 'off',
  parameterHints: { enabled: false },
  // Bracket pairs and indentation guides are the editor's, not a decoration put
  // on top of it: the former colour a nested JSON payload, the latter trace what
  // level a wrapped line belongs to.
  bracketPairColorization: { enabled: true },
  guides: { indentation: true, bracketPairs: true },
  renderWhitespace: 'selection',
  // Payloads are arbitrary bytes decoded as text; flagging "confusable" CJK or
  // emoji characters would put warning boxes over the value itself.
  unicodeHighlight: {
    ambiguousCharacters: false,
    invisibleCharacters: false,
    nonBasicASCII: false,
  },
  stickyScroll: { enabled: false },
};

export interface ValueCodeEditorProps {
  value: string;
  onChange: (text: string) => void;
  readOnly: boolean;
  language: 'json' | 'plaintext' | 'xml' | 'yaml';
  ariaLabel?: string;
}

export function ValueCodeEditor({
  value,
  onChange,
  readOnly,
  language,
  ariaLabel,
}: ValueCodeEditorProps) {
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
      // The face, the size and the three switches settings owns.
      ...editorAppearanceOptions({
        font: editorFont,
        size: editorFontSize,
        lineNumbers: editorLineNumbers,
        folding: editorFolding,
        links: editorLinks,
      }),
      readOnly,
      ariaLabel,
    }),
    [
      readOnly,
      ariaLabel,
      editorFont,
      editorFontSize,
      editorLineNumbers,
      editorFolding,
      editorLinks,
    ],
  );

  return (
    <div className="value-code">
      <Editor
        height="100%"
        language={language}
        theme={editorThemeName(editorTheme, appTheme)}
        value={value}
        options={options}
        loading={<Loader2 size={15} className="spin" aria-hidden="true" />}
        onChange={(next) => onChange(next ?? '')}
      />
    </div>
  );
}
