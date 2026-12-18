import { Slider } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  KEY_VERSION_DEFAULT_LIMIT,
  KEY_VERSION_MAX_LIMIT,
  type KeyVersionSettings,
} from '../lib/types';
import { api, toIpcError } from '../lib/ipc';
import { useEditionStore } from '../store/edition';
import { useToastStore } from '../store/toast';
import { LicenseLimitNotice } from './LicenseLimitNotice';
import { SettingRow, Switch } from './ui';

/**
 * Retention is stored natively: every snapshot write asks SQLite for the rule,
 * whichever UI path triggered the write. This panel only edits that rule and
 * asks the backend to prune anything already over the new cap.
 */
export function KeyVersionSettingsPanel() {
  const { t } = useTranslation();
  const pushToast = useToastStore((state) => state.push);
  const limited = useEditionStore((state) => {
    const info = state.info;
    return info !== null && !info.capabilities.versionHistory;
  });
  const [settings, setSettings] = useState<KeyVersionSettings>({
    enabled: true,
    maxVersions: KEY_VERSION_DEFAULT_LIMIT,
    unlimited: false,
  });
  const [loading, setLoading] = useState(true);
  const commitTimer = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    api
      .keyVersionSettingsGet()
      .then((loaded) => {
        if (alive) {
          setSettings(loaded);
        }
      })
      .catch((error) => {
        if (alive) {
          pushToast('error', toIpcError(error).message);
        }
      })
      .finally(() => {
        if (alive) {
          setLoading(false);
        }
      });
    return () => {
      alive = false;
      if (commitTimer.current !== null) {
        window.clearTimeout(commitTimer.current);
      }
    };
  }, [pushToast]);

  function apply(next: KeyVersionSettings) {
    setSettings(next);
    if (commitTimer.current !== null) {
      window.clearTimeout(commitTimer.current);
    }
    commitTimer.current = window.setTimeout(() => {
      api
        .keyVersionSettingsSet(next)
        .then((saved) => setSettings(saved))
        .catch((error) => {
          pushToast('error', toIpcError(error).message);
          api
            .keyVersionSettingsGet()
            .then(setSettings)
            .catch(() => undefined);
        });
    }, 300);
  }

  return (
    <>
      {limited ? (
        <LicenseLimitNotice text={t('settings.licenseLimitVersionHistory')} />
      ) : null}
      <SettingRow
        id="keyVersionEnabled"
        label={t('settings.keyVersionEnabled')}
        hint={t('settings.keyVersionEnabledHint')}
      >
        <Switch
          checked={settings.enabled}
          disabled={loading}
          label={t('settings.keyVersionEnabled')}
          onChange={(enabled) => apply({ ...settings, enabled })}
        />
      </SettingRow>
      {settings.enabled ? (
        <>
          <SettingRow
            id="keyVersionUnlimited"
            label={t('settings.keyVersionUnlimited')}
            hint={t('settings.keyVersionUnlimitedHint')}
          >
            <Switch
              checked={settings.unlimited}
              disabled={loading}
              label={t('settings.keyVersionUnlimited')}
              onChange={(unlimited) => apply({ ...settings, unlimited })}
            />
          </SettingRow>
          {settings.unlimited ? null : (
            <SettingRow
              id="keyVersionMax"
              label={t('settings.keyVersionMax')}
              hint={t('settings.keyVersionMaxHint')}
              wide
            >
              <span className="settings__row-value mono">{settings.maxVersions}</span>
              <Slider
                className="settings__range"
                min={1}
                max={KEY_VERSION_MAX_LIMIT}
                step={1}
                value={settings.maxVersions}
                disabled={loading}
                ariaLabelForHandle={t('settings.keyVersionMax')}
                tooltip={{ open: false }}
                onChange={(value) => apply({ ...settings, maxVersions: value })}
              />
            </SettingRow>
          )}
        </>
      ) : null}
    </>
  );
}
