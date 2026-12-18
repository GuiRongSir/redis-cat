import { Input, Popconfirm } from 'antd';
import {
  CalendarClock,
  Check,
  Copy,
  Crown,
  ShoppingBag,
  KeyRound,
  LockKeyhole,
  Monitor,
  RotateCw,
  Unplug,
} from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_LINKS } from '../config/settings';
import { normalizeAboutUrl } from '../lib/about';
import { errorText, licenseActivationErrorText } from '../lib/errors';
import { openExternal } from '../lib/openExternal';
import { useEditionStore } from '../store/edition';
import { useToastStore } from '../store/toast';
import { Button } from './ui';

const PURCHASE_URL = normalizeAboutUrl(SETTINGS_LINKS.purchase.url);

/** Render the activation timestamp in the reader's own locale. */
function activationTime(seconds: number | undefined): string {
  if (!seconds || seconds <= 0) {
    return '—';
  }
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

/** Edition status and activation controls shown in the settings centre. */
export function LicensePanel() {
  const { t } = useTranslation();
  const info = useEditionStore((state) => state.info);
  const busy = useEditionStore((state) => state.busy);
  const activate = useEditionStore((state) => state.activate);
  const deactivate = useEditionStore((state) => state.deactivate);
  const pushToast = useToastStore((state) => state.push);
  const [code, setCode] = useState('');

  const pro = info?.edition === 'pro';

  async function handleActivate() {
    const trimmed = code.trim();
    if (!trimmed) {
      return;
    }
    try {
      await activate(trimmed);
      setCode('');
      pushToast('success', t('settings.licenseActivated'));
    } catch (error) {
      pushToast('error', licenseActivationErrorText(t, error));
    }
  }

  async function handleDeactivate() {
    try {
      await deactivate();
      pushToast('success', t('settings.licenseDeactivated'));
    } catch (error) {
      pushToast('error', errorText(t, error));
    }
  }

  async function handleReactivate() {
    const current = info?.code?.trim();
    if (!current) {
      pushToast('error', t('settings.licenseCodeMissing'));
      return;
    }
    try {
      await activate(current);
      pushToast('success', t('settings.licenseReactivated'));
    } catch (error) {
      pushToast('error', licenseActivationErrorText(t, error));
    }
  }

  async function copyDevice() {
    if (!info) {
      return;
    }
    try {
      await navigator.clipboard.writeText(info.deviceHash);
      pushToast('success', t('settings.licenseDeviceCopied'));
    } catch {
      pushToast('error', t('settings.licenseDeviceCopyFailed'));
    }
  }

  async function copyCode() {
    if (!info?.code) {
      return;
    }
    try {
      await navigator.clipboard.writeText(info.code);
      pushToast('success', t('settings.licenseCodeCopied'));
    } catch {
      pushToast('error', t('settings.licenseCodeCopyFailed'));
    }
  }

  async function handlePurchase() {
    if (!PURCHASE_URL || !(await openExternal(PURCHASE_URL))) {
      pushToast('error', t('settings.licensePurchaseFailed'));
    }
  }

  if (pro) {
    return (
      <div className="license-panel license-panel--unlocked">
        <section className="license-hero license-hero--unlocked" aria-labelledby="license-hero-title">
          <span className="license-hero__monogram" aria-hidden="true">
            PRO
          </span>
          <div className="license-hero__icon license-hero__icon--unlocked" aria-hidden="true">
            <Crown size={24} />
          </div>
          <div className="license-hero__body">
            <span className="license-status license-status--unlocked">
              {t('settings.licenseStatusUnlocked')}
            </span>
            <h2 id="license-hero-title" className="license-hero__title">
              {t('settings.licenseUnlockedTitle')}
            </h2>
            <p className="license-hero__lead">{t('settings.licenseUnlockedLead')}</p>
          </div>
          <span className="license-hero__badge license-hero__badge--unlocked">
            {t('settings.licensePro')}
          </span>
        </section>

        <section className="license-section" aria-labelledby="license-details-title">
          <div className="license-section__head">
            <h3 id="license-details-title" className="license-section__title">
              {t('settings.licenseDetails')}
            </h3>
            <p className="license-section__hint">{t('settings.licenseDetailsHint')}</p>
          </div>
          <div className="license-facts">
            <div className="license-fact">
              <span className="license-fact__label">{t('settings.licenseCode')}</span>
              <div className="license-fact__device">
                <KeyRound size={13} className="license-fact__device-icon" aria-hidden="true" />
                <code className="license-fact__value mono">{info?.code ?? '—'}</code>
                <Button
                  small
                  icon={<Copy size={12} aria-hidden="true" />}
                  onClick={() => void copyCode()}
                  disabled={!info?.code}
                >
                  {t('settings.licenseDeviceCopy')}
                </Button>
              </div>
            </div>
            <div className="license-fact">
              <span className="license-fact__label">{t('settings.licenseDevice')}</span>
              <div className="license-fact__device">
                <Monitor size={13} className="license-fact__device-icon" aria-hidden="true" />
                <code className="license-fact__value mono">{info?.deviceHash ?? '—'}</code>
                <Button
                  small
                  icon={<Copy size={12} aria-hidden="true" />}
                  onClick={() => void copyDevice()}
                  disabled={!info}
                >
                  {t('settings.licenseDeviceCopy')}
                </Button>
              </div>
            </div>
            <div className="license-fact">
              <span className="license-fact__label">{t('settings.licenseActivatedAt')}</span>
              <div className="license-fact__device">
                <CalendarClock size={13} className="license-fact__device-icon" aria-hidden="true" />
                <span className="license-fact__value mono">{activationTime(info?.activatedAt)}</span>
              </div>
            </div>
          </div>
        </section>

        <section className="license-section" aria-labelledby="license-unlocked-title">
          <div className="license-section__head">
            <h3 id="license-unlocked-title" className="license-section__title">
              {t('settings.licenseCapabilities')}
            </h3>
            <p className="license-section__hint">{t('settings.licenseUnlockedHint')}</p>
          </div>
          <div className="license-benefits license-benefits--on">
            <div className="license-benefit">
              <span className="license-benefit__icon" aria-hidden="true">
                <Check size={12} />
              </span>
              <span>{t('settings.licenseAllCapabilitiesUnlocked')}</span>
            </div>
          </div>
        </section>

        <div className="license-actions">
          <Button
            icon={<RotateCw size={13} aria-hidden="true" />}
            onClick={() => void handleReactivate()}
            disabled={busy || !info?.code}
          >
            {t('settings.licenseReactivate')}
          </Button>
          <Popconfirm
            title={t('settings.licenseDeactivateConfirm')}
            description={t('settings.licenseDeactivateConsequence')}
            okText={t('settings.licenseDeactivate')}
            cancelText={t('common.cancel')}
            okButtonProps={{ danger: true }}
            onConfirm={() => void handleDeactivate()}
            disabled={busy}
          >
            <Button
              variant="danger"
              icon={<Unplug size={13} aria-hidden="true" />}
              disabled={busy}
            >
              {t('settings.licenseDeactivate')}
            </Button>
          </Popconfirm>
        </div>
      </div>
    );
  }

  return (
    <div className="license-panel license-panel--locked">
      <section className="license-hero license-hero--locked" aria-labelledby="license-hero-title">
        <span className="license-hero__monogram" aria-hidden="true">
          PRO
        </span>
        <div className="license-hero__icon license-hero__icon--locked" aria-hidden="true">
          <Crown size={24} />
        </div>
        <div className="license-hero__body">
          <span className="license-status license-status--locked">
            {t('settings.licenseStatusLocked')}
          </span>
          <h2 id="license-hero-title" className="license-hero__title">
            {t('settings.licenseLockedTitle')}
          </h2>
          <p className="license-hero__lead">{t('settings.licenseLockedLead')}</p>
          <Button
            variant="primary"
            className="license-hero__purchase"
            icon={<ShoppingBag size={14} aria-hidden="true" />}
            onClick={() => void handlePurchase()}
          >
            {t('settings.licensePurchase')}
          </Button>
        </div>
        <span className="license-hero__badge license-hero__badge--locked">
          {t('settings.licenseBasic')}
        </span>
      </section>

      <section className="license-section" aria-labelledby="license-activate-title">
        <div className="license-section__head">
          <h3 id="license-activate-title" className="license-section__title">
            {t('settings.licenseActivateTitle')}
          </h3>
          <p className="license-section__hint">{t('settings.licenseActivateHint')}</p>
        </div>
        <div className="license-field">
          <label className="license-field__label" htmlFor="license-code">
            {t('settings.licenseCode')}
          </label>
          <div className="license-code-row">
            <Input
              id="license-code"
              className="license-field__input mono"
              value={code}
              placeholder={t('settings.licenseCodePlaceholder')}
              autoComplete="off"
              onChange={(event) => setCode(event.target.value)}
              onPressEnter={() => void handleActivate()}
            />
            <Button
              variant="primary"
              icon={<KeyRound size={13} aria-hidden="true" />}
              loading={busy}
              disabled={!code.trim()}
              onClick={() => void handleActivate()}
            >
              {t('settings.licenseActivate')}
            </Button>
          </div>
          <p className="license-field__note">
            <LockKeyhole size={12} aria-hidden="true" />
            {t('settings.licenseCodeNote')}
          </p>
        </div>
      </section>

      <section className="license-device" aria-label={t('settings.licenseDevice')}>
        <span className="license-device__icon" aria-hidden="true">
          <Monitor size={15} />
        </span>
        <div className="license-device__body">
          <div className="license-device__line">
            <span className="license-device__label">{t('settings.licenseDevice')}</span>
            <code className="license-device__value mono" title={info?.deviceHash ?? ''}>
              {info?.deviceHash ?? '—'}
            </code>
          </div>
          <span className="license-device__note">{t('settings.licenseDeviceHint')}</span>
        </div>
        <Button
          small
          icon={<Copy size={12} aria-hidden="true" />}
          onClick={() => void copyDevice()}
          disabled={!info}
        >
          {t('settings.licenseDeviceCopy')}
        </Button>
      </section>
    </div>
  );
}
