import { describe, expect, it } from 'vitest';
import type { SaxoStatus } from '@/api/settings';
import { SAXO_CONSENT_WINDOW_MS, SAXO_STATUS_POLL_MS, saxoStatusPollInterval } from './saxoConnect';

const status = (connected: boolean, refreshTokenExpired = false): SaxoStatus => ({
  configured: true,
  connected,
  refreshTokenExpired,
  connectUrl: 'http://localhost:3001/api/saxo/connect',
});

describe('saxoStatusPollInterval', () => {
  const start = 1_000_000;

  it('does not poll before Connect is clicked', () => {
    expect(saxoStatusPollInterval(status(false), null, start)).toBe(false);
  });

  it('polls while the sign-in is pending, also before the first status arrives', () => {
    expect(saxoStatusPollInterval(status(false), start, start)).toBe(SAXO_STATUS_POLL_MS);
    expect(saxoStatusPollInterval(undefined, start, start)).toBe(SAXO_STATUS_POLL_MS);
  });

  it('keeps polling while the stored session has expired', () => {
    expect(saxoStatusPollInterval(status(true, true), start, start)).toBe(SAXO_STATUS_POLL_MS);
  });

  it('stops once connected', () => {
    expect(saxoStatusPollInterval(status(true), start, start)).toBe(false);
  });

  it('stops when the consent window closes', () => {
    expect(saxoStatusPollInterval(status(false), start, start + SAXO_CONSENT_WINDOW_MS - 1)).toBe(SAXO_STATUS_POLL_MS);
    expect(saxoStatusPollInterval(status(false), start, start + SAXO_CONSENT_WINDOW_MS)).toBe(false);
  });
});
