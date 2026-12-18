import { Crown, Info } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useLicenseNoticeStore } from '../store/licenseNotice';
import { useUiStore } from '../store/ui';
import { Button } from './ui';

interface LicenseLimitNoticeProps {
  /** Sentence describing what the basic edition can and cannot do. */
  text: string;
  /** Hide the unlock button where it would leave the current dialog open. */
  compact?: boolean;
}

/** A non-blocking notice shown beside a limited feature. It stays inline so it
 *  never covers controls, registers itself as the screen's limit hint, and
 *  shakes when a gated command refuses the operation. */
export function LicenseLimitNotice({ text, compact = false }: LicenseLimitNoticeProps) {
  const { t } = useTranslation();
  const openSettingsLicense = useUiStore((state) => state.openSettingsLicense);
  const register = useLicenseNoticeStore((state) => state.register);
  const nudge = useLicenseNoticeStore((state) => state.nudge);
  const [shaking, setShaking] = useState(false);

  useEffect(() => register(), [register]);

  useEffect(() => {
    if (nudge === 0) {
      return;
    }
    setShaking(true);
    const timer = setTimeout(() => setShaking(false), 450);
    return () => clearTimeout(timer);
  }, [nudge]);

  return (
    <div className={`license-limit${shaking ? ' license-limit--shake' : ''}`} role="note">
      <div className="license-limit__line">
        <Info size={14} aria-hidden="true" />
        <span>{text}</span>
      </div>
      {compact ? null : (
        <Button
          className="license-limit__unlock"
          variant="primary"
          small
          icon={<Crown size={13} aria-hidden="true" />}
          onClick={openSettingsLicense}
        >
          {t('settings.licenseUnlock')}
        </Button>
      )}
    </div>
  );
}
