import { describe, expect, it } from 'vitest';

import { isIpcError, toIpcError } from './ipc';

describe('isIpcError', () => {
  it('accepts the payload emitted by the Rust command layer', () => {
    expect(isIpcError({ code: 'authFailed', message: 'bad credentials' })).toBe(true);
  });

  it('recognizes a license gate refusal', () => {
    expect(isIpcError({ code: 'licenseRequired', message: 'pro only' })).toBe(true);
  });

  it('recognizes an activation refusal', () => {
    expect(isIpcError({ code: 'licenseActivationFailed', message: 'expired' })).toBe(true);
  });

  it('rejects unknown codes and foreign objects', () => {
    expect(isIpcError({ code: 'mystery', message: 'nope' })).toBe(false);
    expect(isIpcError(null)).toBe(false);
    expect(isIpcError('oops')).toBe(false);
  });
});

describe('toIpcError', () => {
  it('passes structured errors through', () => {
    const error = { code: 'timeout', message: 'slow', retryable: true } as const;
    expect(toIpcError(error)).toBe(error);
  });

  it('normalizes thrown errors and strings', () => {
    expect(toIpcError(new Error('boom'))).toMatchObject({ code: 'internal', message: 'boom' });
    expect(toIpcError('offline')).toMatchObject({ code: 'internal', message: 'offline' });
  });
});
