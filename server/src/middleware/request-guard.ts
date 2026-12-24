import type { Request, Response, NextFunction } from 'express';
import { config } from '../config.js';
import { AppError } from './error-handler.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/**
 * A passwordless loopback listener must reject non-local Host headers to prevent DNS
 * rebinding, even when the operator explicitly opted out of authentication.
 */
export function localHostOnly(req: Request, _res: Response, next: NextFunction): void {
  const { HOST, AUTH_USERNAME, AUTH_PASSWORD, AUTH_DISABLED } = config();
  if (AUTH_USERNAME && AUTH_PASSWORD) return next();
  // The IPv6 loopback address is bracketed in a Host header but bare on the listener.
  const bindHost = HOST === '::1' ? '[::1]' : HOST.toLowerCase();
  if (AUTH_DISABLED && !LOCAL_HOSTS.has(bindHost)) return next();
  const hostname = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  if (LOCAL_HOSTS.has(hostname)) return next();
  next(new AppError('FORBIDDEN_HOST', 'Set AUTH_USERNAME and AUTH_PASSWORD to use the app from this address', 403));
}

/**
 * Browsers attach Basic Auth credentials to cross-site requests too, so refuse writes that
 * another website started. Clients that are not browsers send neither header and are allowed.
 */
export function sameOriginWrites(req: Request, _res: Response, next: NextFunction): void {
  if (SAFE_METHODS.has(req.method)) return next();
  const { origin } = req.headers;
  const site = req.headers['sec-fetch-site'];
  const clientUrl = config().CLIENT_URL;

  if (origin && clientUrl && hostOf(origin) === hostOf(clientUrl)) return next();
  const allowed = site
    ? site === 'same-origin' || site === 'none'
    : !origin || hostOf(origin) === req.headers.host;
  if (allowed) return next();
  next(new AppError('CROSS_SITE_REQUEST', 'Request from another site refused', 403));
}
