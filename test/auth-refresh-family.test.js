import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import pool from '../src/config/database.js';
import env from '../src/config/env.js';

process.env.RESEND_API_KEY ||= 'test-key-not-used';
const {
  invalidateRefreshToken,
  refreshAccessToken,
} = await import('../src/services/authService.js');

const originalPoolQuery = pool.query;
const userId = 'user-a';
const familyId = 'family-a';

function createRefreshToken() {
  return jwt.sign({
    jti: crypto.randomUUID(),
    userId,
    userSource: 'public',
    schemaName: null,
    branchId: null,
    emissionPointId: null,
    businessId: null,
    type: 'refresh',
  }, env.jwt.secret, { expiresIn: '1h' });
}

function tokenHash(token) {
  return crypto.createHmac('sha256', env.jwt.secret).update(token).digest('hex');
}

function createFamilyState(currentRefreshToken) {
  return {
    initialRefreshToken: currentRefreshToken,
    currentRefreshToken,
    currentAccessToken: null,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    history: new Map(),
    revoked: false,
    revocationReason: null,
  };
}

function familyRow(state, currentRefreshToken = state.currentRefreshToken) {
  return {
    family_id: familyId,
    user_id: userId,
    user_source: 'public',
    schema_name: null,
    current_refresh_token: currentRefreshToken,
    current_access_token: state.currentAccessToken,
    expires_at: state.expiresAt,
    revoked: state.revoked,
    revocation_reason: state.revocationReason,
  };
}

function mockDatabase(t, state, { waitForTwoInitialReads = false } = {}) {
  let initialReads = 0;
  let resolveInitialReads;
  const bothInitialReads = new Promise(resolve => {
    resolveInitialReads = resolve;
  });

  pool.query = async (sql, params = []) => {
    if (sql.includes('UNION ALL') && sql.includes('refresh_token_history')) {
      const isKnownToken = params[0] === state.currentRefreshToken ||
        state.history.has(params[1]);
      return { rows: isKnownToken ? [{ family_id: familyId }] : [] };
    }

    if (
      sql.includes('FROM public.refresh_token_families') &&
      sql.includes('WHERE current_refresh_token = $1')
    ) {
      if (
        waitForTwoInitialReads &&
        params[0] === state.initialRefreshToken
      ) {
        initialReads += 1;
        if (initialReads === 2) resolveInitialReads();
        await bothInitialReads;
      }
      return {
        rows: params[0] === state.currentRefreshToken
          ? [familyRow(state)]
          : [],
      };
    }

    if (sql.includes('FROM public.refresh_token_history h')) {
      const history = state.history.get(params[0]);
      return {
        rows: history
          ? [{
            ...familyRow(state),
            rotated_at: new Date(),
            within_grace: history.withinGrace,
          }]
          : [],
      };
    }

    if (sql.includes('FROM public.users u')) {
      return {
        rows: [{
          id: userId,
          email: 'user@example.test',
          first_name: 'Test',
          last_name: 'User',
          is_active: true,
        }],
      };
    }

    if (sql.includes('FROM public.business_users bu')) {
      return { rows: [] };
    }

    if (sql.includes('WITH rotated AS')) {
      if (params[0] !== state.currentRefreshToken || state.revoked) {
        return { rows: [] };
      }
      state.history.set(params[5], { withinGrace: true });
      state.currentRefreshToken = params[1];
      state.currentAccessToken = params[2];
      state.expiresAt = params[3];
      return { rows: [{ family_id: familyId }] };
    }

    if (sql.startsWith('UPDATE public.refresh_token_families')) {
      if (state.revoked) return { rows: [] };
      state.revoked = true;
      state.revocationReason = params[1];
      return {
        rows: [{
          user_id: userId,
          user_source: 'public',
          current_refresh_token: state.currentRefreshToken,
        }],
      };
    }

    if (sql.startsWith('UPDATE public.refresh_tokens')) {
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unexpected mocked query: ${sql}`);
  };

  t.after(() => {
    pool.query = originalPoolQuery;
  });
}

test('concurrent refreshes of one token return the same rotated pair', async t => {
  const previousRefreshToken = createRefreshToken();
  const state = createFamilyState(previousRefreshToken);
  mockDatabase(t, state, { waitForTwoInitialReads: true });

  const results = await Promise.all([
    refreshAccessToken(previousRefreshToken, null),
    refreshAccessToken(previousRefreshToken, null),
  ]);

  assert.deepEqual(results[0], results[1]);
  assert.notEqual(results[0].refreshToken, previousRefreshToken);
  assert.equal(
    jwt.verify(results[0].refreshToken, env.jwt.secret).type,
    'refresh'
  );
});

test('reuse of a rotated token outside grace revokes its family', async t => {
  const oldRefreshToken = createRefreshToken();
  const state = createFamilyState(createRefreshToken());
  state.history.set(tokenHash(oldRefreshToken), { withinGrace: false });
  mockDatabase(t, state);

  await assert.rejects(
    refreshAccessToken(oldRefreshToken, null),
    error => error.code === 'REFRESH_TOKEN_REVOKED'
  );

  assert.equal(state.revoked, true);
  assert.equal(state.revocationReason, 'reuse');
});

test('logout using a token from the family revokes the current token too', async t => {
  const oldRefreshToken = createRefreshToken();
  const currentRefreshToken = createRefreshToken();
  const state = createFamilyState(currentRefreshToken);
  state.history.set(tokenHash(oldRefreshToken), { withinGrace: true });
  mockDatabase(t, state);

  await invalidateRefreshToken(oldRefreshToken, { reason: 'logout' });

  assert.equal(state.revoked, true);
  assert.equal(state.revocationReason, 'logout');
  await assert.rejects(
    refreshAccessToken(currentRefreshToken, null),
    error => error.code === 'REFRESH_TOKEN_REVOKED'
  );
});
