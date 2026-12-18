/** Actions whose key combination the reader can rearrange. */
export const CUSTOM_SHORTCUT_IDS = ['newConnection', 'commandPalette'] as const;
export type ShortcutId = (typeof CUSTOM_SHORTCUT_IDS)[number];

/** Normalised bindings: `mod` is Cmd on macOS and Ctrl elsewhere. */
export type ShortcutMap = Record<ShortcutId, string>;

export const DEFAULT_SHORTCUTS: ShortcutMap = {
  newConnection: 'mod+n',
  commandPalette: 'mod+k',
};

/** Keys that cannot be captured as a custom shortcut on their own. */
const MODIFIER_KEYS = new Set(['control', 'shift', 'alt', 'meta']);

/**
 * Turn a keyboard event into a normalised combination. Returns null for bare
 * modifiers and for keys with no meaningful action (Tab, Enter, ...).
 */
export function comboFromEvent(event: {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  key: string;
}): string | null {
  const key = event.key.toLowerCase();
  if (MODIFIER_KEYS.has(key) || key === 'tab' || key === 'enter' || key === ' ') {
    return null;
  }
  const parts: string[] = [];
  if (event.metaKey || event.ctrlKey) parts.push('mod');
  if (event.altKey) parts.push('alt');
  if (event.shiftKey) parts.push('shift');
  parts.push(key);
  return parts.join('+');
}

/** Whether an event matches a normalised binding. */
export function eventMatchesCombo(
  event: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; key: string },
  combo: string,
): boolean {
  return comboFromEvent(event) === combo;
}

/** Read a shortcut map from storage, falling back to defaults for any invalid shape. */
export function parseShortcutMap(raw: string | null): ShortcutMap {
  if (!raw) return { ...DEFAULT_SHORTCUTS };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_SHORTCUTS };
    const record = parsed as Record<string, unknown>;
    const result = { ...DEFAULT_SHORTCUTS };
    for (const id of CUSTOM_SHORTCUT_IDS) {
      const value = record[id];
      if (typeof value === 'string' && value.length > 0) {
        result[id] = value;
      }
    }
    // Two actions sharing a combo is not a usable configuration.
    if (result.newConnection === result.commandPalette) {
      return { ...DEFAULT_SHORTCUTS };
    }
    return result;
  } catch {
    return { ...DEFAULT_SHORTCUTS };
  }
}

/** True when assigning `combo` to `id` would collide with a different action. */
export function comboConflicts(map: ShortcutMap, id: ShortcutId, combo: string): boolean {
  return CUSTOM_SHORTCUT_IDS.some((other) => other !== id && map[other] === combo);
}

/** Platform-aware display string, e.g. `⌘K` on macOS or `Ctrl + K` elsewhere. */
export function formatCombo(combo: string, isMac: boolean): string {
  const parts = combo.split('+');
  const mod = isMac ? '⌘' : 'Ctrl';
  const label = parts.map((part) => (part === 'mod' ? mod : part.toUpperCase()));
  return isMac ? label.join('') : label.join(' + ');
}
