import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * antd ships its styles inside `@layer`, and an unlayered rule beats a layered
 * one no matter how low its specificity is. So a bare element rule in base.css —
 * `ul { padding: 0 }`, or `button { font: inherit }` — silently overwrites the
 * spacing and typography antd puts on its own DOM, which uses `ul` for menus and
 * a bare `textarea` for the console's prompt. Every element rule here therefore
 * has to exclude `[class*='ant-']`, and do it inside `:where()` so the rule stays
 * the weakest in the sheet. This guard exists because that exclusion was once
 * missing from the list reset and nobody noticed in the diff.
 */

const baseSheet = readFileSync(
  fileURLToPath(new URL('../styles/base.css', import.meta.url)),
  'utf8',
);

/** Strips comments, so a mention of an element name in prose is not a rule. */
const code = baseSheet.replace(/\/\*[\s\S]*?\*\//g, '');

const ELEMENT_SELECTOR = /^[a-z][a-z0-9]*(?=[\s,{])/gm;

/**
 * The document shell. antd never renders an `html`, a `body` or a `<dialog>`, so
 * styling those is exactly what the app wants — the sheet's own `body` font and
 * background have to win over antd's global reset.
 */
const SHELL = /^(html|body|dialog)\b/;

describe('base.css keeps its element resets off antd', () => {
  it('excludes antd classes from every bare element rule', () => {
    const offenders: string[] = [];
    for (const block of code.matchAll(/([^{}]+)\{/g)) {
      const selector = block[1].trim();
      if (!selector || selector.startsWith('@') || selector.startsWith(':')) {
        continue;
      }
      if (SHELL.test(selector)) {
        continue;
      }
      if (!ELEMENT_SELECTOR.test(selector)) {
        continue;
      }
      ELEMENT_SELECTOR.lastIndex = 0;
      if (!selector.includes("[class*='ant-']")) {
        offenders.push(selector.replace(/\s+/g, ' '));
      }
    }
    expect(offenders, `element rules without the antd exclusion: ${offenders.join(' | ')}`).toEqual(
      [],
    );
  });

  it('never declares a @layer of its own', () => {
    // Being unlayered is the whole point; a `@layer` here would put the reset
    // back into the cascade order antd controls.
    expect(code).not.toMatch(/@layer/);
  });
});
