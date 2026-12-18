import type { SettingsLink, SettingsText } from '../config/settings';

/** A configured link after trimming, validation and URL normalization. */
export interface ResolvedAboutLink {
  name: string;
  url: string;
}

/**
 * Pick the current-language form of a configured text. A plain string is used
 * as-is in both languages.
 */
export function resolveSettingsText(value: string | SettingsText, language: string): string {
  if (typeof value === 'string') {
    return value;
  }
  return language.toLowerCase().startsWith('zh') ? value.zh : value.en;
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function parseAllowed(value: string): string | null {
  try {
    const parsed = new URL(value);
    return ALLOWED_PROTOCOLS.has(parsed.protocol) ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Turn a configured address into something the system opener should accept.
 * Accepts `http:`, `https:` and `mailto:`; a bare domain such as
 * `example.com/docs` is treated as `https://`. Anything else returns null.
 */
export function normalizeAboutUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) {
    return null;
  }
  const direct = parseAllowed(value);
  if (direct) {
    return direct;
  }
  // No scheme: only a host-looking value gains https://, so a typo like
  // `javascript:...` or a relative path is still refused.
  if (/^[^\s:/?#]+(?:\.[^\s:/?#]+)+(?:[/?#].*)?$/.test(value)) {
    return parseAllowed(`https://${value}`);
  }
  return null;
}

/**
 * The links the About page should render: entries with both a name and a valid
 * address, in configuration order, with names resolved for `language`.
 */
export function visibleAboutLinks(
  entries: readonly SettingsLink[],
  language: string,
): ResolvedAboutLink[] {
  const links: ResolvedAboutLink[] = [];
  for (const entry of entries) {
    const name = resolveSettingsText(entry.name, language).trim();
    const url = normalizeAboutUrl(entry.url);
    if (name && url) {
      links.push({ name, url });
    }
  }
  return links;
}
