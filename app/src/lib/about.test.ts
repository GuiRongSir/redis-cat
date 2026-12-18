import { describe, expect, it } from 'vitest';

import { normalizeAboutUrl, resolveSettingsText, visibleAboutLinks } from './about';

describe('normalizeAboutUrl', () => {
  it('keeps http, https and mailto addresses', () => {
    expect(normalizeAboutUrl('  https://example.com/docs  ')).toBe('https://example.com/docs');
    expect(normalizeAboutUrl('https://rediscat.rcgzs.top/#pricing')).toBe(
      'https://rediscat.rcgzs.top/#pricing',
    );
    expect(normalizeAboutUrl('mailto:support@example.com')).toBe('mailto:support@example.com');
  });

  it('adds https to a bare domain', () => {
    expect(normalizeAboutUrl('example.com/docs')).toBe('https://example.com/docs');
    expect(normalizeAboutUrl('docs.example.com')).toBe('https://docs.example.com/');
  });

  it('refuses empty values, unsafe schemes and relative paths', () => {
    expect(normalizeAboutUrl('')).toBeNull();
    expect(normalizeAboutUrl('   ')).toBeNull();
    expect(normalizeAboutUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeAboutUrl('file:///etc/passwd')).toBeNull();
    expect(normalizeAboutUrl('/docs/guide')).toBeNull();
    expect(normalizeAboutUrl('not a url')).toBeNull();
  });
});

describe('resolveSettingsText', () => {
  it('picks the current language and keeps plain strings as-is', () => {
    const text = { zh: '用户指南', en: 'User guide' };
    expect(resolveSettingsText(text, 'zh')).toBe('用户指南');
    expect(resolveSettingsText(text, 'zh-CN')).toBe('用户指南');
    expect(resolveSettingsText(text, 'en')).toBe('User guide');
    expect(resolveSettingsText(text, 'en-US')).toBe('User guide');
    expect(resolveSettingsText('GitHub', 'zh')).toBe('GitHub');
    expect(resolveSettingsText('GitHub', 'en')).toBe('GitHub');
  });
});

describe('visibleAboutLinks', () => {
  it('keeps only complete entries, trimmed, in configuration order', () => {
    const links = visibleAboutLinks(
      [
        { name: '  用户指南  ', url: ' example.com/docs ' },
        { name: '', url: 'https://hidden.example' },
        { name: '缺少地址', url: '' },
        { name: '报告问题', url: 'mailto:support@example.com' },
        { name: '非法地址', url: 'javascript:alert(1)' },
      ],
      'zh',
    );

    expect(links).toEqual([
      { name: '用户指南', url: 'https://example.com/docs' },
      { name: '报告问题', url: 'mailto:support@example.com' },
    ]);
  });

  it('resolves bilingual names for the active language', () => {
    const entries = [
      { name: { zh: '微信公众号', en: 'WeChat' }, url: 'example.com/wechat' },
      { name: 'GitHub', url: 'github.com' },
    ];

    expect(visibleAboutLinks(entries, 'zh')).toEqual([
      { name: '微信公众号', url: 'https://example.com/wechat' },
      { name: 'GitHub', url: 'https://github.com/' },
    ]);
    expect(visibleAboutLinks(entries, 'en')).toEqual([
      { name: 'WeChat', url: 'https://example.com/wechat' },
      { name: 'GitHub', url: 'https://github.com/' },
    ]);
  });

  it('hides a bilingual slot whose current-language name is blank', () => {
    const entries = [{ name: { zh: '仅中文', en: '  ' }, url: 'example.com' }];
    expect(visibleAboutLinks(entries, 'zh')).toEqual([
      { name: '仅中文', url: 'https://example.com/' },
    ]);
    expect(visibleAboutLinks(entries, 'en')).toEqual([]);
  });

  it('returns nothing when every slot is blank', () => {
    expect(visibleAboutLinks([{ name: '', url: '' }, { name: ' ', url: ' ' }], 'zh')).toEqual([]);
  });
});
