import assert from 'node:assert/strict';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import pool from '../src/config/database.js';
import env from '../src/config/env.js';
import fs from 'node:fs';

process.env.RESEND_API_KEY ||= 'test-key-not-used';
const { refreshAccessToken } = await import('../src/services/authService.js');
const { businessContextMiddleware } = await import('../src/middleware/auth.js');

const originalPoolQuery = pool.query;
const userId = 'user-a';
const businessId = 'business-a';

function createRefreshToken(emissionPointId = null) {
  return jwt.sign({
    userId,
    userSource: 'public',
    schemaName: null,
    branchId: 7,
    emissionPointId,
    businessId,
    type: 'refresh',
  }, env.jwt.secret, { expiresIn: '1h' });
}

function stubDatabase(t, branchRows) {
  const statements = [];
  pool.query = async (sql, params) => {
    statements.push({ sql, params });
    if (sql.includes('UNION ALL') && sql.includes('refresh_token_history')) {
      return { rows: [{ family_id: 'family-a' }] };
    }
    if (
      sql.includes('FROM public.refresh_token_families') &&
      sql.includes('WHERE current_refresh_token = $1')
    ) {
      return {
        rows: [{
          family_id: 'family-a',
          user_id: userId,
          user_source: 'public',
          schema_name: null,
          current_refresh_token: params[0],
          current_access_token: null,
          expires_at: new Date(Date.now() + 60_000),
          revoked: false,
          revocation_reason: null,
        }],
      };
    }
    if (sql.includes('FROM public.refresh_token_history h')) {
      return { rows: [] };
    }
    if (sql.startsWith('UPDATE public.refresh_token_families')) {
      return {
        rows: [{
          user_id: userId,
          user_source: 'public',
          current_refresh_token: 'current-refresh-token',
        }],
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
    if (sql.includes('user_branch_assignments')) {
      return { rows: branchRows };
    }
    if (sql.includes('FROM public.business_users bu')) {
      return {
        rows: [{
          id: businessId,
          slug: 'business',
          schema_name: 'tenant_a',
          is_owner: false,
          role_code: 'cashier',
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
  return statements;
}

async function assertRefreshFailsWithoutIssuingTokens(
  token,
  errorPredicate = error => error.message === 'Invalid refresh token'
) {
  const originalSign = jwt.sign;
  let signCount = 0;
  jwt.sign = (...args) => {
    signCount += 1;
    return originalSign(...args);
  };
  try {
    await assert.rejects(
      refreshAccessToken(token, null),
      errorPredicate
    );
  } finally {
    jwt.sign = originalSign;
  }
  assert.equal(signCount, 0);
}

test('new device login does not revoke existing refresh families', () => {
  const source = fs.readFileSync(
    new URL('../src/services/authService.js', import.meta.url),
    'utf8'
  );
  const generateSection = source.slice(
    source.indexOf('export const generateRefreshToken'),
    source.indexOf('export const verifyRefreshToken')
  );
  assert.doesNotMatch(
    generateSection,
    /UPDATE public\.refresh_token_families[\s\S]*revocation_reason = 'replaced'/
  );
});

test('database migration removes the one-active-family-per-user index', () => {
  const migration = fs.readFileSync(
    new URL('../src/db/migrations/control-plane/00042-independent-refresh-token-families.sql', import.meta.url),
    'utf8'
  );
  assert.match(
    migration,
    /DROP INDEX IF EXISTS public\.refresh_token_families_one_active_per_user/
  );
});

test('refresh rejects a token whose branch assignment was removed without revoking the family', async t => {
  const statements = stubDatabase(t, []);

  await assertRefreshFailsWithoutIssuingTokens(
    createRefreshToken(),
    error => error.code === 'NO_BRANCH_ASSIGNED' && error.statusCode === 403
  );

  assert.ok(statements.some(({ sql }) => sql.includes('user_branch_assignments')));
  assert.ok(!statements.some(({ sql }) =>
    sql.includes('UPDATE public.refresh_token_families') &&
    sql.includes('revoked = TRUE')
  ));
  assert.ok(!statements.some(({ sql }) => sql.startsWith('INSERT INTO public.refresh_tokens')));
});

test('refresh rejects an inactive emission point instead of reissuing its context', async t => {
  const statements = stubDatabase(t, [{
    id: 7,
    emission_point_available: false,
  }]);

  await assertRefreshFailsWithoutIssuingTokens(
    createRefreshToken(12),
    error => error.code === 'STALE_REFRESH_CONTEXT'
  );

  const branchQuery = statements.find(({ sql }) =>
    sql.includes('emission_points') && sql.includes('CASE')
  );
  assert.ok(branchQuery);
  assert.equal(branchQuery.params[5], 12);
  assert.equal(branchQuery.params[6], true);
  assert.ok(statements.some(({ sql }) => sql.startsWith('UPDATE public.refresh_tokens')));
  assert.ok(!statements.some(({ sql }) => sql.startsWith('INSERT INTO public.refresh_tokens')));
});

test('business middleware rejects a revoked branch on the next authenticated request', async t => {
  pool.query = async sql => {
    if (sql.includes('JOIN public.business_users bu')) {
      return { rows: [{ schema_name: 'tenant_a' }] };
    }
    if (sql.includes('user_branch_assignments')) {
      return { rows: [] };
    }
    if (sql.includes('FROM "tenant_a".users')) {
      return { rows: [{ id: userId }] };
    }
    throw new Error(`Unexpected mocked query: ${sql}`);
  };
  t.after(() => {
    pool.query = originalPoolQuery;
  });

  const req = {
    user: {
      userId,
      businessId,
      branchId: 7,
      emissionPointId: null,
      userType: 'employee',
    },
    path: '/products',
    headers: {},
    originalUrl: '/api/products',
  };
  const resultPromise = new Promise(resolve => {
    const res = {
      status(statusCode) {
        this.statusCode = statusCode;
        return this;
      },
      json(body) {
        resolve({ statusCode: this.statusCode, body });
      },
    };
    businessContextMiddleware(req, res, error => resolve({ error }));
  });

  const response = await resultPromise;
  assert.equal(response.statusCode, 403);
  assert.equal(response.body.statusCode, 403);
});

test('owner branch and warehouse reads bypass branch context but require active owner membership', async t => {
  const statements = [];
  pool.query = async (sql, params) => {
    statements.push({ sql, params });
    assert.match(sql, /bu\.is_active = TRUE/);
    assert.match(sql, /bu\.is_owner = TRUE/);
    return { rows: [{ schema_name: 'tenant_a' }] };
  };
  t.after(() => {
    pool.query = originalPoolQuery;
  });

  for (const [path, originalUrl] of [
    ['/branches/7/emission-points', '/api/branches/7/emission-points'],
    ['/warehouses', '/api/warehouses'],
  ]) {
    statements.length = 0;
    const req = {
      user: {
        userId: 'owner-a',
        businessId,
        branchId: 7,
        emissionPointId: 12,
        userType: 'owner',
        isOwner: true,
      },
      headers: {
        'x-business-id': businessId,
        'x-owner-context': 'true',
      },
      path,
      originalUrl,
    };
    const resultPromise = new Promise(resolve => {
      const res = {
        status(statusCode) {
          this.statusCode = statusCode;
          return this;
        },
        json(body) {
          resolve({ statusCode: this.statusCode, body });
        },
      };
      businessContextMiddleware(req, res, error => resolve({ error }));
    });

    assert.deepEqual(await resultPromise, { error: undefined });
    assert.equal(statements.length, 1);
    assert.equal(req.user.branchId, null);
    assert.equal(req.user.emissionPointId, null);
  }
});
