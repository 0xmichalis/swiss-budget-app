import type { SaxoStatus } from '@/api/settings';

/** How long a Saxo sign-in started from Settings stays valid: the server's consent state TTL. */
export const SAXO_CONSENT_WINDOW_MS = 10 * 60_000;

/** How often Settings checks the connection while the user signs in on Saxo's page. */
export const SAXO_STATUS_POLL_MS = 3_000;

export function isSaxoConnected(status: SaxoStatus | undefined): boolean {
  return Boolean(status?.connected && !status.refreshTokenExpired);
}

/** Poll from a click on Connect until the connection appears, for at most the consent window. */
export function saxoStatusPollInterval(
  status: SaxoStatus | undefined,
  waitingSince: number | null,
  now: number,
): number | false {
  if (waitingSince === null || isSaxoConnected(status)) return false;
  return now - waitingSince < SAXO_CONSENT_WINDOW_MS ? SAXO_STATUS_POLL_MS : false;
}
