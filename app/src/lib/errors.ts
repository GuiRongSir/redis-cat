import type { TFunction } from 'i18next';

import { toIpcError } from './ipc';

/**
 * What a failed call says to the reader: the catalogue's own wording for its
 * error code, and the backend's message only where the catalogue has none. Both
 * windows report refusals, so the rule lives here instead of in each of them.
 */
export function errorText(t: TFunction, cause: unknown): string {
  const normalized = toIpcError(cause);
  const key = `errors.${normalized.code}`;
  const localized = t(key);
  return localized === key ? normalized.message : localized;
}

/** Reasons the activation endpoint can return, keyed by their lowercased text. */
const ACTIVATION_REASONS: Record<string, string> = {
  'too many attempts. please try again later.': 'rateLimited',
  'invalid activation request.': 'invalidRequest',
  'the license is invalid or has been revoked.': 'invalidCode',
  'the activation code was not accepted': 'invalidCode',
  'the license has expired.': 'expired',
  'the license has expired': 'expired',
  'this license is bound to another device.': 'boundElsewhere',
  'the license is bound to another device': 'boundElsewhere',
  'the license server is not configured.': 'serverNotConfigured',
  'could not reach the license server': 'unreachable',
  'the license server refused the activation': 'refused',
  'the license server replied in an unexpected format': 'unexpectedReply',
  'the license signature is not valid': 'badSignature',
  'the license edition is not supported': 'unsupported',
  'the license data is malformed': 'malformed',
};

/**
 * An activation refusal carries the server's own reason. Show that reason
 * instead of the generic edition hint, translating the known ones. A reason we
 * have never seen stays as the server wrote it rather than being hidden.
 */
export function licenseActivationErrorText(t: TFunction, cause: unknown): string {
  const normalized = toIpcError(cause);
  if (normalized.code !== 'licenseActivationFailed') {
    return errorText(t, cause);
  }
  const reason = ACTIVATION_REASONS[normalized.message.trim().toLowerCase()];
  return reason ? t(`errors.licenseActivationReason.${reason}`) : normalized.message;
}
