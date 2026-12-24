/**
 * Saxo Bank OpenAPI client — READ ONLY.
 *
 * Only ever issues GETs against the portfolio and reference-data service
 * groups. There is no write path here, and the registered application should
 * hold Read claims only, so no code change can accidentally place an order.
 *
 * ── Auth ────────────────────────────────────────────────────────────────────
 * OAuth 2.0 authorization code grant. The one-time browser consent produces a
 * refresh token; everything after that is headless.
 *
 * The critical detail is that **Saxo rotates refresh tokens**: every refresh
 * returns a new one and invalidates the previous. Two processes refreshing at
 * once therefore invalidate each other and force a manual re-auth. Refreshes
 * are serialised through an in-process promise and persisted immediately, and
 * the token row is pinned to id = 1 so the write is an update, not a race.
 *
 * ── Rate limits ─────────────────────────────────────────────────────────────
 * 120 requests/min per session per service group; a breach returns 429. Our
 * sync is ~5 requests, so the throttle here exists to stay polite during
 * instrument backfills rather than because we expect to approach the ceiling.
 * Identical requests within 15s return 409 unless given a unique x-request-id,
 * so every request carries one.
 */
import axios, { type AxiosInstance, AxiosError } from 'axios';
import { randomUUID } from 'crypto';
import { db } from '../db/connection.js';
import * as schema from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { logger } from '../utils/logger.js';
import { config } from '../config.js';
import { redactText } from '../utils/safe-error.js';

const ENVIRONMENTS = {
  live: {
    gateway: 'https://gateway.saxobank.com/openapi',
    auth: 'https://live.logonvalidation.net',
  },
  sim: {
    gateway: 'https://gateway.saxobank.com/sim/openapi',
    auth: 'https://sim.logonvalidation.net',
  },
} as const;

export type SaxoEnvironment = keyof typeof ENVIRONMENTS;

/** The single row all token state lives in — see the schema comment. */
const TOKEN_ROW_ID = 1;

/** Refresh this long before actual expiry, so a sync never races the boundary. */
const EXPIRY_SKEW_MS = 60_000;

/** Minimum gap between requests. 120/min is the ceiling; this sits well under. */
const MIN_REQUEST_INTERVAL_MS = 250;

export interface SaxoConfig {
  appKey: string;
  appSecret: string;
  redirectUri: string;
  environment: SaxoEnvironment;
}

export function loadSaxoConfig(): SaxoConfig | null {
  const { SAXO_APP_KEY: appKey, SAXO_APP_SECRET: appSecret, SAXO_ENVIRONMENT: environment, SAXO_REDIRECT_URI } = config();
  if (!appKey || !appSecret) return null;
  return {
    appKey,
    appSecret,
    redirectUri: SAXO_REDIRECT_URI ?? 'http://localhost:3001/api/saxo/callback',
    environment,
  };
}

interface TokenResponse {
  access_token: string;
  expires_in: number;
  token_type: string;
  refresh_token: string;
  refresh_token_expires_in: number;
}

export class SaxoNotConnectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SaxoNotConnectedError';
  }
}

/** Saxo answers token failures with a whole HTML page; its title is the useful part. */
const TOKEN_ERROR_BODY_SCAN = 4096;
const TOKEN_ERROR_DETAIL_MAX = 200;

/** A failed POST to Saxo's token endpoint. */
export class SaxoTokenError extends Error {
  /** Saxo's HTTP status, or null when no response arrived. */
  readonly status: number | null;

  constructor(status: number | null, detail: string) {
    super(`Saxo token request failed: ${status ?? 'no response'} ${detail}`);
    this.name = 'SaxoTokenError';
    this.status = status;
  }
}

function tokenErrorDetail(data: unknown): string {
  const text =
    typeof data === 'string'
      ? (/<title>([^<]*)<\/title>/i.exec(data.slice(0, TOKEN_ERROR_BODY_SCAN))?.[1] ?? data)
      : JSON.stringify(data ?? {});
  return text.slice(0, TOKEN_ERROR_BODY_SCAN).replace(/\s+/g, ' ').trim().slice(0, TOKEN_ERROR_DETAIL_MAX);
}

class SaxoClient {
  private http: AxiosInstance;
  /** Serialises refreshes so a rotated token is never used by two callers. */
  private refreshInFlight: Promise<string> | null = null;
  private lastRequestAt = 0;

  constructor() {
    this.http = axios.create({ timeout: 30_000 });
  }

  isConfigured(): boolean {
    return loadSaxoConfig() !== null;
  }

  private config(): SaxoConfig {
    const cfg = loadSaxoConfig();
    if (!cfg) {
      throw new SaxoNotConnectedError(
        'The Saxo app key and secret are not set. Register an app at developer.saxo, then add them under API Keys in Settings.'
      );
    }
    return cfg;
  }

  private urls() {
    return ENVIRONMENTS[this.config().environment];
  }

  // ── OAuth ─────────────────────────────────────────────────────────────────

  /** Browser URL for the one-time consent step. `state` guards against CSRF. */
  buildAuthorizationUrl(state: string): string {
    const cfg = this.config();
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: cfg.appKey,
      redirect_uri: cfg.redirectUri,
      state,
    });
    return `${this.urls().auth}/authorize?${params.toString()}`;
  }

  /** Exchange the authorization code for the first token pair. */
  async exchangeCode(code: string): Promise<void> {
    const cfg = this.config();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: cfg.redirectUri,
    });
    const token = await this.postToken(body);
    await this.persistTokens(token);
    logger.info({ environment: cfg.environment }, 'Saxo connected — refresh token stored');
  }

  private async postToken(body: URLSearchParams): Promise<TokenResponse> {
    const cfg = this.config();
    // Credentials go in the Basic header rather than the body — Saxo accepts
    // both, and this keeps the secret out of any body logging.
    let token: TokenResponse;
    const basic = Buffer.from(`${cfg.appKey}:${cfg.appSecret}`).toString('base64');
    try {
      const { data } = await this.http.post<TokenResponse>(`${this.urls().auth}/token`, body, {
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
      });
      token = data;
    } catch (err) {
      // Not chained as the cause: the request inside carries the app secret.
      if (!(err instanceof AxiosError)) throw new SaxoTokenError(null, redactText(String(err)));
      const { response } = err;
      throw new SaxoTokenError(response?.status ?? null, redactText(response ? tokenErrorDetail(response.data) : err.message));
    }
    const now = loadSaxoConfig();
    if (now?.appKey !== cfg.appKey || now.appSecret !== cfg.appSecret) {
      // disconnect() already ran; storing these tokens would bring the old app's connection back.
      throw new Error('The Saxo app key or secret changed during the request');
    }
    return token;
  }

  private async persistTokens(token: TokenResponse): Promise<void> {
    const now = Date.now();
    const row = {
      accessToken: token.access_token,
      accessTokenExpiresAt: new Date(now + token.expires_in * 1000).toISOString(),
      refreshToken: token.refresh_token,
      refreshTokenExpiresAt: new Date(now + token.refresh_token_expires_in * 1000).toISOString(),
      environment: this.config().environment,
      lastRefreshedAt: new Date(now).toISOString(),
      lastError: null,
      updatedAt: new Date(now).toISOString(),
    };
    await db
      .insert(schema.saxoTokens)
      .values({ id: TOKEN_ROW_ID, ...row })
      .onConflictDoUpdate({ target: schema.saxoTokens.id, set: row });
  }

  /** Forget the tokens: Saxo issues them to one app, so they are useless once its key or secret changes. */
  disconnect(): void {
    db.delete(schema.saxoTokens).run();
  }

  async getStatus(): Promise<{
    configured: boolean;
    connected: boolean;
    environment: string | null;
    accessTokenExpiresAt: string | null;
    refreshTokenExpiresAt: string | null;
    refreshTokenExpired: boolean;
    lastRefreshedAt: string | null;
    lastError: string | null;
    /** Where to start the sign-in: the consent cookie must be set on the host Saxo returns to. */
    connectUrl: string | null;
  }> {
    const cfg = loadSaxoConfig();
    const configured = cfg !== null;
    const row = await db
      .select()
      .from(schema.saxoTokens)
      .where(eq(schema.saxoTokens.id, TOKEN_ROW_ID))
      .get();
    const refreshExpiry = row?.refreshTokenExpiresAt ? Date.parse(row.refreshTokenExpiresAt) : null;
    return {
      configured,
      connected: Boolean(row?.refreshToken),
      environment: row?.environment ?? (configured ? this.config().environment : null),
      accessTokenExpiresAt: row?.accessTokenExpiresAt ?? null,
      refreshTokenExpiresAt: row?.refreshTokenExpiresAt ?? null,
      refreshTokenExpired: refreshExpiry !== null && refreshExpiry <= Date.now(),
      lastRefreshedAt: row?.lastRefreshedAt ?? null,
      lastError: row?.lastError ?? null,
      connectUrl: cfg && URL.canParse('connect', cfg.redirectUri) ? new URL('connect', cfg.redirectUri).href : null,
    };
  }

  /**
   * A usable access token, refreshing if needed. Concurrent callers share one
   * in-flight refresh — issuing two would rotate the token twice and orphan
   * whichever result landed first.
   */
  private async accessToken(): Promise<string> {
    const row = await db
      .select()
      .from(schema.saxoTokens)
      .where(eq(schema.saxoTokens.id, TOKEN_ROW_ID))
      .get();

    if (!row?.refreshToken) {
      throw new SaxoNotConnectedError(
        'Saxo is not connected. Visit /api/saxo/connect once to authorise.'
      );
    }

    const expiresAt = row.accessTokenExpiresAt ? Date.parse(row.accessTokenExpiresAt) : 0;
    if (row.accessToken && expiresAt - EXPIRY_SKEW_MS > Date.now()) {
      return row.accessToken;
    }

    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = this.refreshAccessToken(row.refreshToken).finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async refreshAccessToken(refreshToken: string): Promise<string> {
    const cfg = this.config();
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      redirect_uri: cfg.redirectUri,
    });

    try {
      const token = await this.postToken(body);
      await this.persistTokens(token);
      logger.info('Saxo access token refreshed');
      return token.access_token;
    } catch (err) {
      // A failed refresh usually means the token was rotated out from under us
      // or has expired — both need a browser re-auth, so record it plainly
      // rather than leaving a silent gap.
      const message = err instanceof Error ? err.message : String(err);
      await db
        .update(schema.saxoTokens)
        .set({ lastError: message.slice(0, 500), updatedAt: new Date().toISOString() })
        .where(eq(schema.saxoTokens.id, TOKEN_ROW_ID));
      throw new SaxoNotConnectedError(
        `Saxo refresh failed — re-authorise at /api/saxo/connect. (${message})`
      );
    }
  }

  // ── REST ──────────────────────────────────────────────────────────────────

  private async throttle(): Promise<void> {
    const wait = this.lastRequestAt + MIN_REQUEST_INTERVAL_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastRequestAt = Date.now();
  }

  /** Authenticated GET against the OpenAPI gateway. Read-only by construction. */
  async get<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T> {
    const token = await this.accessToken();
    await this.throttle();

    const url = `${this.urls().gateway}${path.startsWith('/') ? path : `/${path}`}`;
    try {
      const { data } = await this.http.get<T>(url, {
        params,
        headers: {
          Authorization: `Bearer ${token}`,
          // Identical requests inside 15s otherwise collide with a 409.
          'x-request-id': randomUUID(),
        },
      });
      return data;
    } catch (err) {
      if (err instanceof AxiosError) {
        const status = err.response?.status;
        if (status === 429) {
          const reset = err.response?.headers?.['x-ratelimit-session-reset'];
          throw new Error(`Saxo rate limit hit on ${path}; retry in ${reset ?? 'a moment'}s`, { cause: err });
        }
        if (status === 401) {
          throw new SaxoNotConnectedError(
            `Saxo rejected the access token on ${path} — re-authorise at /api/saxo/connect.`
          );
        }
        throw new Error(
          `Saxo GET ${path} failed: ${status} ${JSON.stringify(err.response?.data ?? {})}`,
          { cause: err }
        );
      }
      throw err;
    }
  }
}

export const saxoClient = new SaxoClient();
