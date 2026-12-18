import {
  CircleHelp,
  Command,
  Crown,
  ExternalLink,
  Info,
  RefreshCw,
  Settings2,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import appIcon from '../../../src-tauri/icons/128x128@2x.png';
import { SETTINGS_LINKS, type SettingsText } from '../../config/settings';
import { normalizeAboutUrl, resolveSettingsText, visibleAboutLinks } from '../../lib/about';
import { api } from '../../lib/ipc';
import { openExternal } from '../../lib/openExternal';
import { formatCombo } from '../../lib/shortcuts';
import type { AppInfo } from '../../lib/types';
import { useShortcutStore } from '../../store/shortcuts';
import { useToastStore } from '../../store/toast';
import { useUiStore } from '../../store/ui';
import { LicensePanel } from '../LicensePanel';
import { ModulePage } from '../ModulePage';
import { SettingsPage } from './SettingsPage';

type Section = 'preferences' | 'license' | 'about' | 'help';

interface NavItem {
  id: Section;
  icon: LucideIcon;
  labelKey: string;
}

const NAV: NavItem[] = [
  { id: 'preferences', icon: Settings2, labelKey: 'settingsCenter.preferences' },
  { id: 'license', icon: Crown, labelKey: 'settingsCenter.license' },
  { id: 'about', icon: Info, labelKey: 'settingsCenter.about' },
  { id: 'help', icon: CircleHelp, labelKey: 'settingsCenter.helpNav' },
];

const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);

const HELP_MANUAL_LINK = normalizeAboutUrl(SETTINGS_LINKS.manual.url);

const CHECK_UPDATE_LINK = normalizeAboutUrl(SETTINGS_LINKS.checkUpdate.url);

/**
 * The settings destination behind the rail's gear: a small first-level rail
 * separating preferences from the about and help pages. Preferences keeps its
 * own two-level rail, embedded here without a second outer frame.
 */
export function SettingsCenter() {
  const { t, i18n } = useTranslation();
  const text = (value: SettingsText) => resolveSettingsText(value, i18n.language);
  const aboutGroups = [
    {
      key: 'follow',
      title: SETTINGS_LINKS.follow.title,
      links: visibleAboutLinks(SETTINGS_LINKS.follow.links, i18n.language),
    },
    {
      key: 'support',
      title: SETTINGS_LINKS.support.title,
      links: visibleAboutLinks(SETTINGS_LINKS.support.links, i18n.language),
    },
  ].filter((group) => group.links.length > 0);
  const landing = useUiStore((state) => state.settingsGroup);
  const [section, setSection] = useState<Section>(landing === 'license' ? 'license' : 'preferences');
  const [info, setInfo] = useState<AppInfo | null>(null);
  const shortcuts = useShortcutStore((state) => state.shortcuts);
  const pushToast = useToastStore((state) => state.push);
  const version = info?.version ?? null;

  useEffect(() => {
    if (landing === 'license') {
      setSection('license');
      useUiStore.setState({ settingsGroup: null });
    }
  }, [landing]);

  useEffect(() => {
    let cancelled = false;
    api
      .appInfo()
      .then((next) => {
        if (!cancelled) setInfo(next);
      })
      .catch(() => {
        // Version metadata is decorative; the page works without it.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function openUrl(url: string) {
    if (!(await openExternal(url))) {
      pushToast('error', t('settingsCenter.aboutLinkOpenFailed'));
    }
  }

  return (
    <ModulePage
      className="module--settings-center"
      icon={<Settings2 size={14} aria-hidden="true" />}
      title={t('settingsCenter.title')}
    >
      <div className="settings-center">
        <nav className="settings-center__nav" aria-label={t('settingsCenter.title')}>
          {NAV.map(({ id, icon: Icon, labelKey }) => (
            <button
              key={id}
              type="button"
              className={`settings-center__item${section === id ? ' is-active' : ''}`}
              aria-current={section === id ? 'page' : undefined}
              onClick={() => setSection(id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{t(labelKey)}</span>
            </button>
          ))}
        </nav>

        <div className="settings-center__pane">
          {section === 'preferences' ? <SettingsPage embedded /> : null}

          {section === 'license' ? (
            <div className="settings-center__sheet">
              <LicensePanel />
            </div>
          ) : null}

          {section === 'about' ? (
            <div className="settings-center__sheet settings-center__sheet--about">
              <header className="about-hero">
                <span className="about-hero__mark">
                  <img src={appIcon} width={64} height={64} alt="" draggable={false} />
                </span>
                <div className="about-hero__text">
                  <h2 className="settings-center__brand-name">{t('app.name')}</h2>
                  <p className="settings-center__brand-tagline">{t('app.tagline')}</p>
                  <div className="about-meta">
                    <p className="about-version mono">
                      {t('app.version', { version: version ?? '—' })}
                    </p>
                    <button
                      type="button"
                      className="about-check-update"
                      disabled={!CHECK_UPDATE_LINK}
                      aria-label={text(SETTINGS_LINKS.checkUpdate.label)}
                      onClick={() => {
                        if (CHECK_UPDATE_LINK) void openUrl(CHECK_UPDATE_LINK);
                      }}
                    >
                      <RefreshCw size={11} aria-hidden="true" />
                      <span>{text(SETTINGS_LINKS.checkUpdate.label)}</span>
                    </button>
                  </div>
                </div>
              </header>

              {aboutGroups.length > 0 ? (
                <div className="about-groups">
                  {aboutGroups.map((group) => (
                    <section
                      className="about-section"
                      key={group.key}
                      aria-labelledby={`about-${group.key}-title`}
                    >
                      <h3
                        className="about-section__title"
                        id={`about-${group.key}-title`}
                      >
                        {text(group.title)}
                      </h3>
                      <nav className="about-links" aria-labelledby={`about-${group.key}-title`}>
                        {group.links.map((link) => (
                          <button
                            key={`${link.name}-${link.url}`}
                            type="button"
                            className="about-link"
                            onClick={() => void openUrl(link.url)}
                          >
                            <span>{link.name}</span>
                            <ExternalLink size={12} aria-hidden="true" />
                          </button>
                        ))}
                      </nav>
                    </section>
                  ))}
                </div>
              ) : null}

              <footer className="about-footer">
                <p className="about-copyright">
                  {t('settingsCenter.aboutCopyright', { year: new Date().getFullYear() })}
                </p>
              </footer>
            </div>
          ) : null}

          {section === 'help' ? (
            <div className="settings-center__sheet">
              <h2 className="settings-center__title">{t('settingsCenter.help')}</h2>
              <p className="settings-center__lead">{t('settingsCenter.helpLead')}</p>
              <div className="settings-center__card">
                <div className="settings-center__row">
                  <span>{t('settingsCenter.helpPalette')}</span>
                  <kbd className="settings-center__keys mono">
                    {formatCombo(shortcuts.commandPalette, isMac)}
                  </kbd>
                </div>
                <div className="settings-center__row">
                  <span>{t('settingsCenter.helpConsole')}</span>
                  <Command size={14} aria-hidden="true" />
                </div>
                {HELP_MANUAL_LINK ? (
                  <button
                    type="button"
                    className="settings-center__row settings-center__row--link"
                    onClick={() => void openUrl(HELP_MANUAL_LINK)}
                  >
                    <span>{text(SETTINGS_LINKS.manual.label)}</span>
                    <ExternalLink size={14} aria-hidden="true" />
                  </button>
                ) : (
                  <div className="settings-center__row">
                    <span>{text(SETTINGS_LINKS.manual.label)}</span>
                    <span className="settings-center__unset">
                      {text(SETTINGS_LINKS.manual.unset)}
                    </span>
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </ModulePage>
  );
}
