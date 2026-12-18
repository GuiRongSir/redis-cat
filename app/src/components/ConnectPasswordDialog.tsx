import { KeyRound } from 'lucide-react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Input } from 'antd';

import { formatProfileEndpoint } from '../lib/format';
import { toIpcError } from '../lib/ipc';
import { secretIsPassphrase } from '../lib/ssh';
import type { ConnectionProfile, IpcError } from '../lib/types';
import { ErrorBanner } from './Feedback';
import { Button, Field, Modal } from './ui';

interface ConnectPasswordDialogProps {
  profile: ConnectionProfile | null;
  onCancel: () => void;
  /** Retries the connection with the secrets typed; resolves once it is live. */
  onConnect: (password: string, sshSecret?: string) => Promise<void>;
}

/**
 * Asks for the secrets a connect attempt was refused for: the Redis password,
 * and the SSH login password or key passphrase for a tunnelled profile. They
 * are handed to the Rust session for this session only and never written down.
 */
export function ConnectPasswordDialog({
  profile,
  onCancel,
  onConnect,
}: ConnectPasswordDialogProps) {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const [sshSecret, setSshSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<IpcError | null>(null);

  function requestClose() {
    if (!busy) {
      setPassword('');
      setSshSecret('');
      setFailure(null);
      onCancel();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile) {
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await onConnect(password, sshSecret || undefined);
      setPassword('');
      setSshSecret('');
    } catch (error) {
      setFailure(toIpcError(error));
      setPassword('');
      setSshSecret('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open={Boolean(profile)} onClose={requestClose} labelledBy="connect-password-title">
      <form className="modal__panel modal__panel--compact" onSubmit={handleSubmit} noValidate>
        <header className="modal__head">
          <div className="modal__head-row">
            <span className="modal__icon">
              <KeyRound size={16} aria-hidden="true" />
            </span>
            <div>
              <h2 className="modal__title" id="connect-password-title">
                {t('passwordPrompt.title')}
              </h2>
              <p className="modal__subtitle">
                {profile
                  ? t('passwordPrompt.subtitle', {
                      name: profile.name,
                      endpoint: formatProfileEndpoint(profile),
                    })
                  : null}
              </p>
            </div>
          </div>
        </header>

        <div className="modal__body">
          {failure ? <ErrorBanner error={failure} /> : null}
          <Field label={t('passwordPrompt.label')} htmlFor="connect-password-input">
            <Input
              id="connect-password-input"
              data-autofocus
              className="input"
              type="password"
              value={password}
              autoComplete="off"
              spellCheck={false}
              placeholder={t('passwordPrompt.placeholder')}
              onChange={(event) => {
                setPassword(event.target.value);
                setFailure(null);
              }}
            />
          </Field>
          <p className="modal__note">{t('passwordPrompt.hint')}</p>
          {profile?.ssh.enabled ? (
            <Field
              label={
                secretIsPassphrase(profile.ssh.privateKeyPath)
                  ? t('form.sshPassphrase')
                  : t('form.sshPassword')
              }
              htmlFor="connect-ssh-secret"
            >
              <Input
                id="connect-ssh-secret"
                className="input"
                type="password"
                value={sshSecret}
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setSshSecret(event.target.value);
                  setFailure(null);
                }}
              />
            </Field>
          ) : null}
        </div>

        <footer className="modal__foot">
          <div className="modal__foot-spacer" />
          <Button type="button" variant="ghost" onClick={requestClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button
            type="submit"
            variant="primary"
            icon={<KeyRound size={14} />}
            loading={busy}
            disabled={!password && !sshSecret}
          >
            {busy ? t('passwordPrompt.connecting') : t('passwordPrompt.action')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
