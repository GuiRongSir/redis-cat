/** A saved command line, usually a Lua `EVAL` invocation. */
export interface LuaSnippet {
  id: string;
  name: string;
  /** Full command text, inserted into the prompt verbatim. */
  body: string;
}

const STORE_KEY = 'rediscat.console.snippets';
const LIMIT = 40;

function isSnippet(value: unknown): value is LuaSnippet {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<LuaSnippet>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.name === 'string' &&
    typeof candidate.body === 'string'
  );
}

export function readSnippets(): LuaSnippet[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(isSnippet) : [];
  } catch {
    return [];
  }
}

export function writeSnippets(items: LuaSnippet[]): void {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(items.slice(0, LIMIT)));
  } catch {
    // Storage can be unavailable in locked-down webviews.
  }
}

export function newSnippetId(): string {
  return `snip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** First non-blank line, clipped, so the list stays one line per snippet. */
export function snippetPreview(body: string, max = 88): string {
  const line = body
    .split('\n')
    .map((row) => row.trim())
    .find((row) => row.length > 0) ?? '';
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}
