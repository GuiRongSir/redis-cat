import { describe, expect, it } from 'vitest';

import { buildSshConfig, secretIsPassphrase } from './ssh';
import type { SshConfig } from './types';

function stored(patch: Partial<SshConfig> = {}): SshConfig {
  return {
    enabled: false,
    host: 'bastion.example.com',
    port: 22,
    username: 'deploy',
    privateKeyPath: null,
    hasPassword: true,
    ...patch,
  };
}

describe('buildSshConfig', () => {
  it('trims every field it saves', () => {
    const saved = buildSshConfig(stored(), {
      enabled: true,
      host: '  jump.internal  ',
      port: 2222,
      username: '  tunnel  ',
      privateKeyPath: '  /home/deploy/.ssh/id_ed25519  ',
    });
    expect(saved).toMatchObject({
      enabled: true,
      host: 'jump.internal',
      port: 2222,
      username: 'tunnel',
      privateKeyPath: '/home/deploy/.ssh/id_ed25519',
    });
  });

  it('keeps the bastion while the tunnel is off', () => {
    const saved = buildSshConfig(stored(), {
      enabled: false,
      host: 'jump.internal',
      port: 2222,
      username: 'tunnel',
      privateKeyPath: null,
    });
    expect(saved.enabled).toBe(false);
    expect(saved.host).toBe('jump.internal');
    expect(saved.port).toBe(2222);
  });

  it('treats a blank key path as no key at all', () => {
    const saved = buildSshConfig(stored(), {
      enabled: true,
      host: 'jump.internal',
      port: 22,
      username: 'tunnel',
      privateKeyPath: '   ',
    });
    expect(saved.privateKeyPath).toBeNull();
  });

  it('leaves the stored-secret flag to the backend', () => {
    const saved = buildSshConfig(stored({ hasPassword: true }), {
      enabled: true,
      host: 'jump.internal',
      port: 22,
      username: 'tunnel',
      privateKeyPath: null,
    });
    expect(saved.hasPassword).toBe(true);
  });
});

describe('secretIsPassphrase', () => {
  it('reads the secret as a passphrase when a key file is set', () => {
    expect(secretIsPassphrase('/home/deploy/.ssh/id_ed25519')).toBe(true);
    expect(secretIsPassphrase('  /home/deploy/.ssh/id_ed25519  ')).toBe(true);
  });

  it('reads the secret as a login password without a key file', () => {
    expect(secretIsPassphrase(null)).toBe(false);
    expect(secretIsPassphrase('')).toBe(false);
    expect(secretIsPassphrase('   ')).toBe(false);
  });
});
