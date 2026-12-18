import type { SshConfig } from './types';

/** The SSH fields the connection dialog edits. */
export interface SshDraft {
  enabled: boolean;
  host: string;
  port: number;
  username: string;
  /** Empty when no key file is used; then the secret is the login password. */
  privateKeyPath: string | null;
}

/**
 * The saved SSH section for a draft. Fields are kept even while the tunnel is
 * off, so turning it back on does not lose the bastion the user typed.
 */
export function buildSshConfig(base: SshConfig, draft: SshDraft): SshConfig {
  return {
    ...base,
    enabled: draft.enabled,
    host: draft.host.trim(),
    port: draft.port,
    username: draft.username.trim(),
    privateKeyPath: draft.privateKeyPath?.trim() || null,
  };
}

/**
 * Whether the secret field holds the private key's passphrase rather than the
 * login password. A key file replaces the password; the one secret is then
 * what unlocks the key.
 */
export function secretIsPassphrase(privateKeyPath: string | null): boolean {
  return Boolean(privateKeyPath?.trim());
}
