import { Alert, App as AntdApp } from 'antd';
import { Crown, Info, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

import { useLicenseNoticeStore } from '../store/licenseNotice';
import { useToastStore, type ToastKind } from '../store/toast';
import { useUiStore } from '../store/ui';
import type { IpcError } from '../lib/types';
import { Button } from './ui';

interface ErrorBannerProps {
  error: IpcError;
  onRetry?: () => void;
}

/**
 * antd's error alert. A localized title alone rarely says what failed, so the
 * raw message and the IPC detail stay underneath it as their own runs.
 */
export function ErrorBanner({ error, onRetry }: ErrorBannerProps) {
  const { t } = useTranslation();
  const localizedTitle = t(`errors.${error.code}`);
  const fallbackTitle = localizedTitle === `errors.${error.code}` ? error.message : localizedTitle;
  const detail = error.detail && error.detail !== error.message ? error.detail : null;
  const rawMessage = fallbackTitle !== error.message;

  return (
    <Alert
      className="banner"
      type="error"
      showIcon
      message={fallbackTitle}
      description={
        rawMessage || detail ? (
          <>
            {rawMessage ? <div className="banner__message">{error.message}</div> : null}
            {detail ? <pre className="banner__detail">{detail}</pre> : null}
          </>
        ) : null
      }
      action={
        onRetry ? (
          <Button variant="ghost" small onClick={onRetry}>
            {t('common.retry')}
          </Button>
        ) : null
      }
    />
  );
}

/** A successful outcome stated under a head: a connection test, a finished job. */
export function SuccessBanner({ title, meta }: { title: ReactNode; meta?: ReactNode }) {
  return (
    <Alert
      className="banner"
      type="success"
      showIcon
      message={title}
      description={meta ? <div className="banner__meta">{meta}</div> : null}
    />
  );
}

/**
 * The toast store's kinds are antd's notification types under other names.
 */
const TOAST_TYPES: Record<ToastKind, 'success' | 'error' | 'info'> = {
  success: 'success',
  error: 'error',
  info: 'info',
};

/** Same life as the store's own timer, so the two ways a notice leaves agree. */
const TOAST_TTL = 4.2;

/**
 * The toast store, played through antd's notification stack. Licence refusals
 * never become toasts: they either shake the screen's inline limit hint or
 * raise the dedicated bubble below.
 */
export function ToastViewport() {
  const { notification } = AntdApp.useApp();
  const { t } = useTranslation();
  const toasts = useToastStore((state) => state.toasts);
  const dismiss = useToastStore((state) => state.dismiss);
  const opened = useRef(new Set<number>());

  useEffect(() => {
    const live = new Set<number>();
    const licenseText = t('errors.licenseRequired');
    for (const toast of toasts) {
      live.add(toast.id);
      if (opened.current.has(toast.id)) {
        continue;
      }
      opened.current.add(toast.id);
      if (toast.kind === 'error' && toast.message === licenseText) {
        const notice = useLicenseNoticeStore.getState();
        if (notice.inline > 0) {
          notice.nudgeInline();
        } else {
          notice.showBubble(t('errors.licenseRequired'));
        }
        continue;
      }
      notification.open({
        key: String(toast.id),
        type: TOAST_TYPES[toast.kind],
        message: toast.message,
        className: 'toast',
        duration: TOAST_TTL,
        onClose: () => dismiss(toast.id),
      });
    }
    for (const id of opened.current) {
      if (!live.has(id)) {
        notification.destroy(String(id));
      }
    }
    opened.current = live;
  }, [toasts, notification, dismiss, t]);

  return <LicenseBubble />;
}

/** Dismissible bubble for an edition refusal, shown only when no inline hint
 *  is on screen. Stays until the reader closes it or follows its shortcut. */
function LicenseBubble() {
  const { t } = useTranslation();
  const text = useLicenseNoticeStore((state) => state.bubble);
  const closeBubble = useLicenseNoticeStore((state) => state.closeBubble);
  const openSettingsLicense = useUiStore((state) => state.openSettingsLicense);

  if (!text) {
    return null;
  }

  return (
    <div className="license-bubble-toast" role="note" aria-live="polite">
      <div className="license-bubble-toast__head">
        <Info size={16} aria-hidden="true" />
        <strong>{t('settings.licenseLimitToastTitle')}</strong>
      </div>
      <p className="license-bubble-toast__text">{text}</p>
      <div className="license-bubble-toast__foot">
        <Button
          small
          icon={<Crown size={13} aria-hidden="true" />}
          onClick={() => {
            openSettingsLicense();
            closeBubble();
          }}
        >
          {t('settings.licenseUnlock')}
        </Button>
      </div>
      <button
        type="button"
        className="license-bubble-toast__close"
        aria-label={t('common.close')}
        title={t('common.close')}
        onClick={closeBubble}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
