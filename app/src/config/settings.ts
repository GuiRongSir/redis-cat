/**
 * Settings → About and Settings → Get help: every configurable external link
 * and its text lives here, so names, labels and addresses are maintained in one
 * file.
 *
 * `url` accepts `http(s):` and `mailto:` addresses; a bare domain such as
 * `example.com/docs` is treated as `https://`. A link slot missing either a
 * name or a valid address is hidden. An empty `url` for the check-update button
 * or the user manual keeps the entry visible but disabled / marked unset.
 * The purchase URL is shared with Settings → License's purchase button.
 *
 * Every text is `{ zh, en }` and follows the interface language. A link `name`
 * may also be a plain string when it reads the same in both languages.
 */

/** A text shown in both interface languages. */
export interface SettingsText {
  zh: string;
  en: string;
}

/** One external link entry: a label and its address. */
export interface SettingsLink {
  name: string | SettingsText;
  url: string;
}

/** A titled group of external links. */
export interface SettingsLinkGroup {
  title: SettingsText;
  links: SettingsLink[];
}

export interface SettingsLinksConfig {
  /** Settings → About → "关注我们" section. */
  follow: SettingsLinkGroup;
  /** Settings → About → "技术支持" section. */
  support: SettingsLinkGroup;
  /** Settings → About → button beside the version badge. */
  checkUpdate: { label: SettingsText; url: string };
  /** Settings → Get help → user manual row. */
  manual: { label: SettingsText; url: string; unset: SettingsText };
  /** Settings → License → purchase button destination. */
  purchase: { url: string };
}

export const SETTINGS_LINKS: SettingsLinksConfig = {
  follow: {
    title: { zh: '关注我们', en: 'Follow us' },
    links: [
      { name: { zh: 'GitHub', en: 'GitHub' }, url: 'https://github.com/GuiRongSir/redis-cat' },
      { name: { zh: '联系我们', en: 'Contact' }, url: 'http://local.rediscat.com/guide/contact.html' },
      { name: '', url: '' },
      { name: '', url: '' },
    ],
  },
  support: {
    title: { zh: '技术支持', en: 'Support' },
    links: [
      { name: { zh: '用户指南', en: 'User guide' }, url: 'https://rediscat.rcgzs.top/guide/overview.html' },
      { name: { zh: '报告错误', en: 'Report an error' }, url: 'https://github.com/GuiRongSir/redis-cat/issues' },
      { name: '', url: '' },
      { name: '', url: '' },
    ],
  },
  checkUpdate: {
    label: { zh: '检查更新', en: 'Check for updates' },
    url: 'https://rediscat.rcgzs.top/guide/',
  },
  manual: {
    label: { zh: '使用手册', en: 'User manual' },
    url: 'https://rediscat.rcgzs.top/guide/overview.html',
    unset: { zh: '未配置', en: 'Not configured' },
  },
  purchase: {
    url: 'https://rediscat.rcgzs.top/guide/purchase.html',
  },
};
