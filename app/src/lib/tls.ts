import type { TlsConfig } from './types';

/** The certificate fields the connection dialog edits. */
export interface TlsDraft {
  enabled: boolean;
  insecure: boolean;
  /** A private CA to trust instead of the system store. */
  caCertPath: string | null;
  /** The pair presented when the server asks who is calling. */
  clientCertPath: string | null;
  clientKeyPath: string | null;
}

/**
 * The saved TLS section for a draft. Fields are kept even while TLS is off, so
 * turning it back on does not lose the certificates the user typed; the switch
 * is what decides whether the backend reads them.
 */
export function buildTlsConfig(base: TlsConfig, draft: TlsDraft): TlsConfig {
  return {
    ...base,
    enabled: draft.enabled,
    insecure: draft.enabled && draft.insecure,
    caCertPath: draft.caCertPath?.trim() || null,
    clientCertPath: draft.clientCertPath?.trim() || null,
    clientKeyPath: draft.clientKeyPath?.trim() || null,
  };
}

/**
 * Which half of a client identity is missing, if any. The backend refuses a
 * certificate without its key (and the other way round), so the form points at
 * the field that is empty instead of letting the connection attempt say it.
 */
export function missingClientHalf(
  draft: Pick<TlsDraft, 'clientCertPath' | 'clientKeyPath'>,
): 'certificate' | 'key' | null {
  const certificate = Boolean(draft.clientCertPath?.trim());
  const key = Boolean(draft.clientKeyPath?.trim());
  if (certificate === key) {
    return null;
  }
  return certificate ? 'key' : 'certificate';
}
