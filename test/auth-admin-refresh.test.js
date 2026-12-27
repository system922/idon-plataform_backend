import assert from 'node:assert/strict';
import test from 'node:test';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import pool from '../src/config/database.js';
import env from '../src/config/env.js';

process.env.RESEND_API_KEY ||= 'test-key-not-used';
const { login, refreshAccessToken } = await import('../src/services/authService.js');

const originalPoolQuery = pool.query;
const originalPoolConnect = pool.connect;

test('admin login refreshes as admin without business membership checks', async t => {
  const password = 'valid-password';
  const admin = {
    id: 'admin-id',
    email: 'admin@example.test',
    password_hash: await bcrypt.hash(password, 4),
    first_name: 'Platform',
    last_name: 'Admin',
    role: 'super_admin',
    is_active: true,
  };
  let family = null;

  pool.query = async (sql, params = []) => {
    if (sql.includes('FROM public.admin_users')) return { rows: [admin] };
    if (sql.includes('FROM public.users u')) return { rows: [] };
    if (sql.startsWith('UPDATE public.admin_users')) return { rows: [] };

    if (
      sql.includes('FROM public.refresh_token_families') &&
      sql.includes('WHERE current_refresh_token = $1')
    ) {
      return { rows: family ? [family] : [] };
    }

    if (sql.startsWith('WITH rotated AS')) {
      family = {
        ...family,
        current_refresh_token: params[1],
        current_access_token: params[2],
        expires_at: params[3],
      };
      return { rows: [{ family_id: family.family_id }] };
    }

    throw new Error(`Unexpected mocked query: ${sql}`);
  };

  pool.connect = async () => ({
    query: async (sql, params = []) => {
      if (sql.startsWith('INSERT INTO public.refresh_token_families')) {
        family = {
          family_id: params[0],
          user_id: params[1],
          user_source: params[2],
          schema_name: params[3],
          current_refresh_token: params[4],
          current_access_token: null,
          expires_at: new Date(Date.now() + 60 * 60 * 1000),
          revoked: false,
          revocation_reason: null,
        };
      }
      return { rows: [] };
    },
    release() {},
  });
  t.after(() => {
    pool.query = originalPoolQuery;
    pool.connect = originalPoolConnect;
  });

  const session = await login(admin.email, password);
  assert.equal(jwt.verify(session.refreshToken, env.jwt.secret).userSource, 'admin_idon');
  assert.equal(family.user_source, 'admin_idon');

  const refreshed = await refreshAccessToken(session.refreshToken, null);
  const accessClaims = jwt.verify(refreshed.token, env.jwt.secret);
  const refreshClaims = jwt.verify(refreshed.refreshToken, env.jwt.secret);

  assert.equal(accessClaims.userType, 'admin_idon');
  assert.equal(accessClaims.role, 'super_admin');
  assert.equal(accessClaims.businessId, undefined);
  assert.equal(refreshClaims.userSource, 'admin_idon');
});
