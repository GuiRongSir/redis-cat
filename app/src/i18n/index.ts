import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import type { IpcError } from '../lib/types';
import { en } from './locales/en';
import { zh } from './locales/zh';

export const LOCALE_STORAGE_KEY = 'rediscat.locale';
export type Locale = 'en' | 'zh';

export function detectLocale(): Locale {
  const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
  if (stored === 'en' || stored === 'zh') {
    return stored;
  }
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function applyLocale(locale: Locale): void {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  void i18n.changeLanguage(locale);
  document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
}

export function describeIpcError(error: IpcError, translate: (key: string) => string): string {
  const localized = translate(`errors.${error.code}`);
  return localized === `errors.${error.code}` ? error.message : localized;
}

void i18n.use(initReactI18next).init({
  resources: {
    en: { translation: en },
    zh: { translation: zh },
  },
  lng: detectLocale(),
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
  returnNull: false,
});

// Nothing above a dictionary accepts an update, so editing one would fall
// through to a full reload — which throws away every open key tab, the loaded
// value panels and the expanded tree, and reads as a bug rather than as a
// restart. Take the swap instead, per dictionary, and re-emit the one signal
// `useTranslation` is bound to: switching to the language already in use gets
// short-circuited inside i18next and would repaint nothing.
if (import.meta.hot) {
  const replaceBundle = (lng: Locale, next: Record<string, unknown>) => {
    // Replaced rather than merged, so a key deleted from the source disappears
    // from the running app too instead of lingering as stale wording.
    i18n.removeResourceBundle(lng, 'translation');
    i18n.addResourceBundle(lng, 'translation', next, true, true);
    i18n.emit('languageChanged');
  };
  // Vite hands back an opaque namespace; each dictionary is its one export.
  import.meta.hot.accept('./locales/zh', (mod) => {
    if (mod) replaceBundle('zh', (mod as unknown as typeof import('./locales/zh')).zh);
  });
  import.meta.hot.accept('./locales/en', (mod) => {
    if (mod) replaceBundle('en', (mod as unknown as typeof import('./locales/en')).en);
  });
}

export default i18n;
