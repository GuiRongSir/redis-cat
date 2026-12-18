/**
 * Monospace faces a reader is likely to have installed, offered by name in the
 * settings picker — which also takes any other name typed by hand. Nothing is
 * bundled with the app: a face that is not installed falls back to the stack
 * below, so a choice only ever changes how the text looks where it exists.
 */
export const EDITOR_FONTS: string[] = [
  'SF Mono',
  'Menlo',
  'Monaco',
  'JetBrains Mono',
  'Fira Code',
  'Cascadia Code',
  'Source Code Pro',
  'IBM Plex Mono',
  'Victor Mono',
  'Consolas',
  'Courier New',
];

/** The stack every editor falls back to, and the one used until a face is picked. */
export const EDITOR_FONT_STACK =
  "'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace";

/**
 * The chosen face in front of that stack. A name that is not installed simply
 * does not resolve, and the next entry in the stack takes over — which is what
 * keeps a Windows window off a serif fallback. Quotes are stripped so a pasted
 * name cannot break the declaration.
 */
export function editorFontFamily(font: string | null): string {
  const name = font?.replace(/['"]/g, '').trim();
  return name ? `'${name}', ${EDITOR_FONT_STACK}` : EDITOR_FONT_STACK;
}
