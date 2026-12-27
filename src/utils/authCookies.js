import jwt from 'jsonwebtoken';
import env from '../config/env.js';

export const ACCESS_COOKIE_NAME = 'idon_access_token';
export const REFRESH_COOKIE_NAME = 'idon_refresh_token';
const LEGACY_REFRESH_COOKIE_NAME = 'refreshToken';

const baseCookieOptions = httpOnly => ({
  httpOnly,
  secure: env.authCookie.secure,
  sameSite: env.authCookie.sameSite,
  path: '/',
  ...(env.authCookie.domain ? { domain: env.authCookie.domain } : {}),
});

function tokenMaxAge(token) {
  const expiresAt = jwt.decode(token)?.exp;
  if (!Number.isFinite(expiresAt)) {
    throw new Error('No se pudo determinar la expiración del token de sesión');
  }
  return Math.max(0, expiresAt * 1000 - Date.now());
}

export function getAccessToken(req) {
  const cookieToken = req.cookies?.[ACCESS_COOKIE_NAME];
  if (cookieToken) return cookieToken;

  const authHeader = req.headers.authorization || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
}

export function setAuthCookies(res, { token, refreshToken }) {
  if (!token || !refreshToken) {
    throw new Error('Se requieren ambos tokens para establecer la sesión');
  }

  res.cookie(ACCESS_COOKIE_NAME, token, {
    ...baseCookieOptions(true),
    maxAge: tokenMaxAge(token),
  });
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    ...baseCookieOptions(true),
    maxAge: tokenMaxAge(refreshToken),
  });
  res.clearCookie(LEGACY_REFRESH_COOKIE_NAME, baseCookieOptions(true));
}

export function clearAuthCookies(res) {
  res.clearCookie(ACCESS_COOKIE_NAME, baseCookieOptions(true));
  res.clearCookie(REFRESH_COOKIE_NAME, baseCookieOptions(true));
  res.clearCookie(LEGACY_REFRESH_COOKIE_NAME, baseCookieOptions(true));
}
