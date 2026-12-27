import assert from 'node:assert/strict';
import test from 'node:test';
import env from '../src/config/env.js';
import { cookieCsrfMiddleware } from '../src/middleware/cookieCsrf.js';

function runMiddleware({ method = 'POST', cookies = {}, requestHeader = null }) {
  const req = {
    method,
    cookies,
    get: name => name.toLowerCase() === 'x-idon-request'
      ? requestHeader
      : null,
  };
  let nextCalled = false;
  const response = {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  cookieCsrfMiddleware(req, response, () => {
    nextCalled = true;
  });
  return { nextCalled, response };
}

test('cross-site cookie mutations require the custom CSRF header', t => {
  const previousSameSite = env.authCookie.sameSite;
  env.authCookie.sameSite = 'none';
  t.after(() => {
    env.authCookie.sameSite = previousSameSite;
  });

  const denied = runMiddleware({
    cookies: {},
  });
  assert.equal(denied.nextCalled, false);
  assert.equal(denied.response.statusCode, 403);

  const accepted = runMiddleware({
    cookies: {},
    requestHeader: '1',
  });
  assert.equal(accepted.nextCalled, true);
});

test('safe requests do not require the CSRF header', t => {
  const previousSameSite = env.authCookie.sameSite;
  env.authCookie.sameSite = 'none';
  t.after(() => {
    env.authCookie.sameSite = previousSameSite;
  });

  assert.equal(runMiddleware({ method: 'GET' }).nextCalled, true);
});
