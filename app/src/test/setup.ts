/**
 * The stores read their persisted preferences (theme, locale, inspector mode)
 * at import time. Vitest runs in node, which has no web storage, so a small
 * in-memory stub stands in — without it, importing the settings store throws
 * before a single test runs.
 */
const memory = new Map<string, string>();

const storage: Storage = {
  get length() {
    return memory.size;
  },
  clear: () => memory.clear(),
  getItem: (key) => memory.get(key) ?? null,
  key: (index) => [...memory.keys()][index] ?? null,
  removeItem: (key) => {
    memory.delete(key);
  },
  setItem: (key, value) => {
    memory.set(key, String(value));
  },
};

const nativeStorage = globalThis.localStorage as Partial<Storage> | undefined;
if (
  !nativeStorage ||
  typeof nativeStorage.getItem !== 'function' ||
  typeof nativeStorage.clear !== 'function'
) {
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
}

// `detectLocale` falls back to the browser language; node exposes none.
if (!globalThis.navigator?.language) {
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US' },
    configurable: true,
  });
}
