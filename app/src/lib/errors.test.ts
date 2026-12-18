import type { TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';

import { licenseActivationErrorText } from './errors';

/** Echoes keys so the assertions do not depend on the active locale. */
const t = ((key: string) => key) as TFunction;

describe('licenseActivationErrorText', () => {
  it('translates a known activation refusal', () => {
    const error = {
      code: 'licenseActivationFailed',
      message: 'The license has expired.',
    } as const;
    expect(licenseActivationErrorText(t, error)).toBe('errors.licenseActivationReason.expired');
  });

  it('keeps an unknown server reason instead of hiding it', () => {
    const error = {
      code: 'licenseActivationFailed',
      message: 'A reason the client has never seen.',
    } as const;
    expect(licenseActivationErrorText(t, error)).toBe('A reason the client has never seen.');
  });

  it('leaves other error codes to the shared translator', () => {
    const error = { code: 'timeout', message: 'slow' } as const;
    expect(licenseActivationErrorText(t, error)).toBe('slow');
  });
});
