import { describe, expect, it } from 'vitest';

import { buildTlsConfig, missingClientHalf } from './tls';
import type { TlsConfig } from './types';

function stored(patch: Partial<TlsConfig> = {}): TlsConfig {
  return {
    enabled: false,
    caCertPath: null,
    clientCertPath: null,
    clientKeyPath: null,
    insecure: false,
    ...patch,
  };
}

describe('buildTlsConfig', () => {
  it('trims every path it saves', () => {
    const saved = buildTlsConfig(stored(), {
      enabled: true,
      insecure: false,
      caCertPath: '  /etc/redis/tls/ca.crt  ',
      clientCertPath: '  /etc/redis/tls/client.crt  ',
      clientKeyPath: '  /etc/redis/tls/client.key  ',
    });
    expect(saved).toMatchObject({
      enabled: true,
      caCertPath: '/etc/redis/tls/ca.crt',
      clientCertPath: '/etc/redis/tls/client.crt',
      clientKeyPath: '/etc/redis/tls/client.key',
    });
  });

  it('keeps the certificates while TLS is off', () => {
    const saved = buildTlsConfig(stored(), {
      enabled: false,
      insecure: false,
      caCertPath: '/etc/redis/tls/ca.crt',
      clientCertPath: null,
      clientKeyPath: null,
    });
    expect(saved.enabled).toBe(false);
    expect(saved.caCertPath).toBe('/etc/redis/tls/ca.crt');
  });

  it('treats a blank path as no file named', () => {
    const saved = buildTlsConfig(stored(), {
      enabled: true,
      insecure: false,
      caCertPath: '   ',
      clientCertPath: '',
      clientKeyPath: null,
    });
    expect(saved).toMatchObject({
      caCertPath: null,
      clientCertPath: null,
      clientKeyPath: null,
    });
  });

  it('only skips verification while TLS is on', () => {
    const draft = {
      insecure: true,
      caCertPath: null,
      clientCertPath: null,
      clientKeyPath: null,
    };
    expect(buildTlsConfig(stored(), { ...draft, enabled: true }).insecure).toBe(true);
    expect(buildTlsConfig(stored(), { ...draft, enabled: false }).insecure).toBe(false);
  });
});

describe('missingClientHalf', () => {
  it('asks for the key a certificate needs', () => {
    expect(missingClientHalf({ clientCertPath: '/tls/client.crt', clientKeyPath: null })).toBe(
      'key',
    );
  });

  it('asks for the certificate a key belongs to', () => {
    expect(missingClientHalf({ clientCertPath: '  ', clientKeyPath: '/tls/client.key' })).toBe(
      'certificate',
    );
  });

  it('is satisfied by both halves or by neither', () => {
    expect(
      missingClientHalf({ clientCertPath: '/tls/client.crt', clientKeyPath: '/tls/client.key' }),
    ).toBeNull();
    expect(missingClientHalf({ clientCertPath: null, clientKeyPath: null })).toBeNull();
  });
});
