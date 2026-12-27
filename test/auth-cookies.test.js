import assert from 'node:assert/strict';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import env from '../src/config/env.js';
import {
  ACCESS_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  clearAuthCookies,
  getAccessToken,
  setAuthCookies,
} from '../src/utils/authCookies.js';

function createToken(expiresInSeconds) {
  return jwt.sign({
    exp: Math.floor(Date.now() / 1000) + expiresInSeconds,
  }, env.jwt.secret);
}

test('access token is read from the HttpOnly session cookie before bearer compatibility', () => {
  const request = {
    cookies: { [ACCESS_COOKIE_NAME]: 'cookie-token' },
    headers: { authorization: 'Bearer header-token' },
  };

  assert.equal(getAccessToken(request), 'cookie-token');
  assert.equal(getAccessToken({
    cookies: {},
    headers: { authorization: 'Bearer header-token' },
  }), 'header-token');
});

test('auth cookies use the configured attributes and JWT expiry', () => {
  const cookies = [];
  const clearedCookies = [];
  const response = {
    cookie: (...args) => cookies.push(args),
    clearCookie: (...args) => clearedCookies.push(args),
  };
  const token = createToken(3600);
  const refreshToken = createToken(7 * 24 * 60 * 60);

  setAuthCookies(response, { token, refreshToken });

  assert.deepEqual(
    cookies.map(([name]) => name),
    [ACCESS_COOKIE_NAME, REFRESH_COOKIE_NAME]
  );
  for (const [, , options] of cookies) {
    assert.equal(options.httpOnly, true);
    assert.equal(options.secure, env.authCookie.secure);
    assert.equal(options.sameSite, env.authCookie.sameSite);
    assert.equal(options.path, '/');
    assert.equal(options.domain, env.authCookie.domain);
    assert.ok(options.maxAge > 0);
  }
  assert.ok(cookies[0][2].maxAge <= 60 * 60 * 1000);
  assert.ok(cookies[1][2].maxAge <= 7 * 24 * 60 * 60 * 1000);

  clearAuthCookies(response);
  assert.ok(clearedCookies.some(([name]) => name === ACCESS_COOKIE_NAME));
  assert.ok(clearedCookies.some(([name]) => name === REFRESH_COOKIE_NAME));
  for (const [, options] of clearedCookies) {
    assert.equal(options.httpOnly, true);
    assert.equal(options.secure, env.authCookie.secure);
    assert.equal(options.sameSite, env.authCookie.sameSite);
    assert.equal(options.path, '/');
    assert.equal(options.domain, env.authCookie.domain);
  }
});
