/**
 * Saxo integration routes — connection lifecycle and manual sync.
 *
 * `/connect` and `/callback` exist purely for the one-time browser consent that
 * mints the first refresh token; everything afterwards runs headless. All data
 * endpoints here are read-only.
 */
import { Router } from 'express';
import { randomBytes } from 'crypto';
import { saxoClient, SaxoNotConnectedError, SaxoTokenError } from '../external/saxo.client.js';
import {
  syncSaxoPortfolio,
  diffSaxoAgainstStored,
  resolveInstrumentsForKnownIsins,
  verifySaxoConnection,
  SaxoSimWriteError,
} from '../services/saxo.service.js';
import { AppError } from '../middleware/error-handler.js';
import { logger } from '../utils/logger.js';
import { config } from '../config.js';

const router = Router();

/**
 * Pending OAuth `state` values. In-memory is the right scope: the value is
 * single-use, only valid across one browser round-trip, and a server restart
 * mid-flow should invalidate it rather than leave a replayable token behind.
 */
const pendingStates = new Map<string, { expires: number; nonce: string }>();
const STATE_TTL_MS = 10 * 60 * 1000;
const COOKIE = 'saxo-consent';
const cookieOptions = { httpOnly: true, sameSite: 'lax', path: '/api/saxo/callback' } as const;

function rememberState(state: string): string {
  const now = Date.now();
  for (const [key, pending] of pendingStates) {
    if (now >= pending.expires) pendingStates.delete(key);
  }
  // One household can retry consent once per minute throughout the ten-minute window.
  if (pendingStates.size >= 10) throw new AppError('SAXO_AUTH_BUSY', 'Too many pending Saxo connections', 429);
  const nonce = randomBytes(16).toString('hex');
  pendingStates.set(state, { expires: now + STATE_TTL_MS, nonce });
  return nonce;
}

function consumeState(state: string, cookies: string | undefined): boolean {
  const pending = pendingStates.get(state);
  if (!pending || Date.now() >= pending.expires) return false;
  if (!cookies?.split(';').some((c) => c.trim() === `${COOKIE}=${pending.nonce}`)) return false;
  pendingStates.delete(state);
  return true;
}

/** Names Saxo's status but never its response body, which the log keeps. */
function exchangeFailedMessage(err: unknown): string {
  const status = err instanceof SaxoTokenError ? err.status : null;
  if (status === null) return 'Could not connect to Saxo. Start again at /api/saxo/connect';
  // Saxo answers a wrong key or secret and an unusable code with the same 401 page.
  const hint = status < 500 ? ' Check SAXO_APP_KEY and SAXO_APP_SECRET, then start' : ' Start';
  return `Saxo answered the sign-in with HTTP ${status}.${hint} again at /api/saxo/connect`;
}

/** Provider data is displayed only in text nodes. */
function htmlText(value: unknown): string {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Where the integration stands — safe to call before anything is configured. */
router.get('/status', async (_req, res, next) => {
  try {
    res.json({ success: true, data: await saxoClient.getStatus() });
  } catch (err) {
    next(err);
  }
});

/** Step 1 of the one-time consent: redirect the browser to Saxo. */
router.get('/connect', (req, res, next) => {
  try {
    if (!saxoClient.isConfigured()) {
      throw new AppError(
        'SAXO_NOT_CONFIGURED',
        'Add the Saxo app key and secret under API Keys in Settings first (register an app at developer.saxo).',
        400
      );
    }
    const state = randomBytes(16).toString('hex');
    // TLS may terminate at the reverse proxy. Use the registered callback scheme too.
    const secure = req.secure || config().SAXO_REDIRECT_URI?.toLowerCase().startsWith('https:') === true;
    res.set('Cache-Control', 'no-store');
    res.cookie(COOKIE, rememberState(state), { ...cookieOptions, secure, maxAge: STATE_TTL_MS });
    res.redirect(saxoClient.buildAuthorizationUrl(state));
  } catch (err) {
    next(err);
  }
});

/** Step 2: Saxo redirects back here with the authorization code. */
router.get('/callback', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const { code, state, error } = req.query;
    if (typeof state !== 'string' || !consumeState(state, req.headers.cookie)) {
      throw new AppError('SAXO_AUTH_STATE', 'Unrecognised or expired state — start again at /api/saxo/connect', 400);
    }
    res.clearCookie(COOKIE, cookieOptions);
    if (error) throw new AppError('SAXO_AUTH_DENIED', 'Saxo did not grant access', 400);
    if (typeof code !== 'string' || !code) {
      throw new AppError('SAXO_AUTH_INVALID', 'Missing code in the Saxo callback', 400);
    }
    try {
      await saxoClient.exchangeCode(code);
    } catch (err) {
      logger.warn({ err }, 'Saxo code exchange failed');
      throw new AppError('SAXO_AUTH_FAILED', exchangeFailedMessage(err), 502);
    }

    // Saxo tokens expire within the hour, so this browser visit *is* the sync
    // window — running it now means one click refreshes holdings, instead of
    // connecting and then racing to trigger a sync before the token dies.
    // Simulation is excluded: its positions are not the user's.
    let summary: string;
    try {
      if (config().SAXO_ENVIRONMENT === 'sim') {
        const v = await verifySaxoConnection();
        summary =
          `<p>Connected to <strong>simulation</strong> as ${htmlText(v.clientName ?? 'unknown')} — ` +
          `${htmlText(v.positionCount)} position(s), cash ${htmlText(v.cashBalance ?? '—')} ${htmlText(v.cashCurrency ?? '')}.</p>` +
          `<p style="color:#a15c00">Simulation data is never written to your holdings. ` +
          `Switch <code>SAXO_ENVIRONMENT</code> to <code>live</code> to sync for real.</p>`;
      } else {
        const r = await syncSaxoPortfolio();
        summary =
          `<p>Synced <strong>${htmlText(r.positions)} position(s)</strong>` +
          (r.totalValueChf !== null ? ` worth ${Math.round(r.totalValueChf).toLocaleString('en-CH')} CHF` : '') +
          `, ${htmlText(r.accountsUpdated)} account balance(s).</p>` +
          (r.unmappedPositions.length
            ? `<p style="color:#a15c00">No ISIN mapping yet for: ${htmlText(r.unmappedPositions.join(', '))}</p>`
            : '');
      }
    } catch {
      logger.warn('Saxo connected but the follow-up sync failed');
      summary = '<p style="color:#a15c00">Connected, but the sync failed. Try syncing again.</p>';
    }

    // Rendered rather than JSON: this lands in a browser tab.
    res.type('html').send(
      `<!doctype html><meta charset="utf-8">
       <title>Saxo connected</title>
       <body style="font-family:-apple-system,system-ui,sans-serif;max-width:34rem;margin:4rem auto;line-height:1.5">
         <h1>Saxo connected</h1>
         ${summary}
         <p style="color:#666">Saxo tokens expire about an hour after issue, so scheduled runs will skip
            Saxo and use stored holdings. Come back to this page whenever you want fresh positions.</p>
       </body>`
    );
  } catch (err) {
    next(err);
  }
});

/** Fetch and report without writing — the only data call sim permits. */
router.get('/verify', async (_req, res, next) => {
  try {
    res.json({ success: true, data: await verifySaxoConnection() });
  } catch (err) {
    if (err instanceof SaxoNotConnectedError) {
      next(new AppError('SAXO_NOT_CONNECTED', err.message, 409));
      return;
    }
    next(err);
  }
});

/** Pull positions and balances now. Refused against the simulation environment. */
router.post('/sync', async (_req, res, next) => {
  try {
    const result = await syncSaxoPortfolio();
    res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof SaxoSimWriteError) {
      next(new AppError('SAXO_SIM_WRITE_BLOCKED', err.message, 400));
      return;
    }
    if (err instanceof SaxoNotConnectedError) {
      next(new AppError('SAXO_NOT_CONNECTED', err.message, 409));
      return;
    }
    next(err);
  }
});

/** Compare live quantities against the stored snapshot without writing. */
router.get('/diff', async (_req, res, next) => {
  try {
    const differences = await diffSaxoAgainstStored();
    res.json({ success: true, data: { differences, count: differences.length } });
  } catch (err) {
    if (err instanceof SaxoNotConnectedError) {
      next(new AppError('SAXO_NOT_CONNECTED', err.message, 409));
      return;
    }
    next(err);
  }
});

/** Extend the UIC ↔ ISIN bridge for any ISINs not yet mapped. */
router.post('/instruments/resolve', async (_req, res, next) => {
  try {
    const resolved = await resolveInstrumentsForKnownIsins();
    logger.info({ resolved }, 'Saxo instrument resolve requested');
    res.json({ success: true, data: { resolved } });
  } catch (err) {
    if (err instanceof SaxoSimWriteError) {
      next(new AppError('SAXO_SIM_WRITE_BLOCKED', err.message, 400));
      return;
    }
    if (err instanceof SaxoNotConnectedError) {
      next(new AppError('SAXO_NOT_CONNECTED', err.message, 409));
      return;
    }
    next(err);
  }
});

export default router;
