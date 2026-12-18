import type { KeyRenamePair } from './types';

/** How a batch rename derives each new key name from the old one. */
export type RenameMode = 'replace' | 'prefix' | 'suffix';

export interface RenameRule {
  mode: RenameMode;
  /** `replace`: literal substring to look for. Empty means "no change". */
  find: string;
  /** `replace`: literal text substituted in. */
  replace: string;
  /** `prefix` / `suffix`: literal text prepended / appended. */
  text: string;
}

/** Apply a rule to one key. Pure, so the preview and the real run agree. */
export function applyRenameRule(key: string, rule: RenameRule): string {
  switch (rule.mode) {
    case 'replace':
      return rule.find === '' ? key : key.split(rule.find).join(rule.replace);
    case 'prefix':
      return rule.text + key;
    case 'suffix':
      return key + rule.text;
  }
}

/** Only the pairs that actually change; unchanged keys are skipped up front. */
export function buildRenamePairs(keys: string[], rule: RenameRule): KeyRenamePair[] {
  const pairs: KeyRenamePair[] = [];
  for (const key of keys) {
    const to = applyRenameRule(key, rule);
    if (to !== key) {
      pairs.push({ from: key, to });
    }
  }
  return pairs;
}

/** Keys one slice counts before the frame is handed back. A selection can hold
 *  a million names, and counting them in one walk is what froze the window. */
const COUNT_SLICE = 20_000;

/**
 * How many of `keys` the rule would change, walked a slice at a time so the
 * dialog stays paintable while it counts. Called once, after the rule is
 * accepted: the preview never counts more than the names it shows.
 */
export async function countRenameChanges(
  keys: string[],
  rule: RenameRule,
  slice = COUNT_SLICE,
): Promise<number> {
  let changed = 0;
  for (let start = 0; start < keys.length; start += slice) {
    const end = Math.min(start + slice, keys.length);
    for (let index = start; index < end; index += 1) {
      if (applyRenameRule(keys[index], rule) !== keys[index]) {
        changed += 1;
      }
    }
    if (end < keys.length) {
      // Hand the frame back: the count is a wait, not a lock-up.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
  return changed;
}

/** Targets claimed by more than one source — these will collide at runtime. */
export function duplicateTargets(pairs: KeyRenamePair[]): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const pair of pairs) {
    if (seen.has(pair.to)) {
      duplicates.add(pair.to);
    } else {
      seen.add(pair.to);
    }
  }
  return duplicates;
}
