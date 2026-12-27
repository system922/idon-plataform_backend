import assert from 'node:assert/strict';
import test from 'node:test';
import { getSchemaName, resolveTenantContext } from '../src/utils/tenantHelper.js';
import { createBusinessOwnerMiddleware } from '../src/middleware/businessOwner.js';

test('tenant schema comes from token business membership, not spoofed headers', async () => {
  const req = {
    user: { userId: 'user-a', businessId: 'business-a' },
    headers: {
      'x-business-id': 'business-b',
      'x-db-name': 'tenant_b',
      'x-schema-name': 'tenant_b'
    }
  };
  let lookupCount = 0;
  const dbQuery = async (_sql, params) => {
    lookupCount += 1;
    if (lookupCount === 1) {
      assert.deepEqual(params, ['business-a', 'user-a']);
      return { rows: [{ schema_name: 'tenant_a' }] };
    }
    assert.deepEqual(params, ['user-a']);
    return { rows: [{ is_active: true }] };
  };

  const context = await resolveTenantContext(req, dbQuery);
  req.headers['x-db-name'] = 'tenant_c';

  assert.deepEqual(context, { businessId: 'business-a', schemaName: 'tenant_a' });
  assert.equal(await getSchemaName(req, dbQuery), 'tenant_a');
  assert.equal(req.schemaName, 'tenant_a');
  assert.equal(lookupCount, 2);
});

test('tenant context rejects users without active membership', async () => {
  const req = {
    user: { userId: 'user-a', businessId: 'business-a' },
    headers: { 'x-db-name': 'tenant_b' }
  };

  await assert.rejects(
    resolveTenantContext(req, async () => ({ rows: [] })),
    error => error.status === 403
  );
});

test('active schema employees resolve only through their token business and tenant user record', async () => {
  const req = {
    user: {
      userId: 'employee-a',
      businessId: 'business-a',
      userType: 'schema_employee',
      schemaName: 'tenant_a'
    },
    headers: { 'x-db-name': 'tenant_b' }
  };
  const calls = [];
  const dbQuery = async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('JOIN public.business_users')) return { rows: [] };
    if (sql.includes('FROM public.business_users bu')) return { rows: [] };
    if (sql.includes('FROM public.businesses')) {
      return { rows: [{ schema_name: 'tenant_a' }] };
    }
    if (sql.includes('FROM "tenant_a".users')) {
      return { rows: [{ is_active: true }] };
    }
    throw new Error('Unexpected tenant lookup');
  };

  const context = await resolveTenantContext(req, dbQuery);

  assert.deepEqual(context, { businessId: 'business-a', schemaName: 'tenant_a' });
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.map(call => call.params), [
    ['business-a', 'employee-a'],
    ['business-a', 'employee-a', null],
    ['business-a'],
    ['employee-a'],
    ['employee-a']
  ]);
});

test('inactive tenant user is explicitly rejected as an inactive account', async () => {
  const req = {
    user: {
      userId: 'employee-a',
      businessId: 'business-a',
      userType: 'schema_employee',
      schemaName: 'tenant_a'
    },
    headers: {}
  };
  const dbQuery = async sql => {
    if (sql.includes('JOIN public.business_users')) {
      return { rows: [{ schema_name: 'tenant_a' }] };
    }
    if (sql.includes('FROM "tenant_a".users')) {
      return { rows: [{ is_active: false }] };
    }
    throw new Error('Unexpected tenant lookup');
  };

  await assert.rejects(
    resolveTenantContext(req, dbQuery),
    error => error.status === 403 &&
      error.code === 'BUSINESS_USER_INACTIVE' &&
      error.message.includes('inhabilitado')
  );
});

test('inactive business membership is rejected before resolving legacy tenant access', async () => {
  const req = {
    user: {
      userId: 'employee-a',
      email: 'employee@example.com',
      businessId: 'business-a',
      userType: 'schema_employee',
      schemaName: 'tenant_a'
    },
    headers: {}
  };
  const dbQuery = async sql => {
    if (sql.includes('JOIN public.business_users')) return { rows: [] };
    if (sql.includes('FROM public.business_users bu')) {
      return { rows: [{ '?column?': 1 }] };
    }
    throw new Error('Unexpected tenant lookup');
  };

  await assert.rejects(
    resolveTenantContext(req, dbQuery),
    error => error.status === 403 && error.code === 'BUSINESS_USER_INACTIVE'
  );
});

test('schema employee without active tenant user is rejected', async () => {
  const req = {
    user: {
      userId: 'employee-a',
      businessId: 'business-a',
      userType: 'schema_employee',
      schemaName: 'tenant_a'
    },
    headers: {}
  };
  const dbQuery = async sql => {
    if (sql.includes('JOIN public.business_users')) return { rows: [] };
    if (sql.includes('FROM public.businesses')) {
      return { rows: [{ schema_name: 'tenant_a' }] };
    }
    return { rows: [] };
  };

  await assert.rejects(
    resolveTenantContext(req, dbQuery),
    error => error.status === 403
  );
});

test('tenant context rejects a header-only business selection', async () => {
  const req = {
    user: { userId: 'user-a', businessId: null },
    headers: { 'x-business-id': 'business-b', 'x-db-name': 'tenant_b' }
  };
  let queried = false;

  await assert.rejects(
    resolveTenantContext(req, async () => {
      queried = true;
      return { rows: [{ schema_name: 'tenant_b' }] };
    }),
    error => error.status === 403
  );
  assert.equal(queried, false);
});

test('owner context can select an owned business without changing the token context', async () => {
  const req = {
    user: { userId: 'owner-a', businessId: 'business-a', isOwner: true },
    headers: {
      'x-owner-context': 'true',
      'x-business-id': 'business-b'
    }
  };
  const dbQuery = async (_sql, params) => {
    assert.deepEqual(params, ['business-b', 'owner-a']);
    assert.match(_sql, /bu\.is_owner = TRUE/);
    return { rows: [{ schema_name: 'tenant_b' }] };
  };

  const context = await resolveTenantContext(req, dbQuery);

  assert.deepEqual(context, { businessId: 'business-b', schemaName: 'tenant_b' });
});

test('owner-selected business headers resolve only an actively owned tenant', async () => {
  const req = {
    originalUrl: '/api/core/users',
    headers: {
      'x-owner-context': 'true',
      'x-business-id': 'business-b',
    },
    user: {
      userId: 'owner-a',
      isOwner: true,
      businessId: 'business-a',
    },
  };
  let queriedSql = '';
  const context = await resolveTenantContext(req, async (sql, params) => {
    queriedSql = sql;
    assert.deepEqual(params, ['business-b', 'owner-a']);
    return { rows: [{ schema_name: 'tenant_b' }] };
  });

  assert.deepEqual(context, {
    businessId: 'business-b',
    schemaName: 'tenant_b',
  });
  assert.equal(req.businessId, 'business-b');
  assert.match(queriedSql, /bu\.is_owner = TRUE/);
  assert.equal(req.user.businessId, 'business-a');
});

test('owner role can resolve its selected business without a tenant schema claim', async () => {
  const req = {
    user: {
      userId: 'owner-a',
      businessId: null,
      role: 'owner',
      userType: 'owner',
      schemaName: undefined
    },
    headers: {
      'x-owner-context': 'true',
      'x-business-id': 'business-b',
    }
  };
  const dbQuery = async (sql, params) => {
    assert.deepEqual(params, ['business-b', 'owner-a']);
    assert.match(sql, /bu\.is_owner = TRUE/);
    return { rows: [{ schema_name: 'tenant_b' }] };
  };

  const context = await resolveTenantContext(req, dbQuery);

  assert.deepEqual(context, { businessId: 'business-b', schemaName: 'tenant_b' });
  assert.equal(req.schemaName, 'tenant_b');
});

test('owner claims do not replace active owner membership validation', async () => {
  const req = {
    user: { userId: 'owner-a', role: 'owner', isOwner: true },
    headers: { 'x-business-id': 'business-b' }
  };

  await assert.rejects(
    resolveTenantContext(req, async () => ({ rows: [] })),
    error => error.status === 403
  );
});

test('only active business owners pass warehouse authorization', async () => {
  const ownerMiddleware = createBusinessOwnerMiddleware(async (_sql, [userId, businessId]) => ({
    rows: userId === 'owner' && businessId === 'business-a' ? [{ '?column?': 1 }] : []
  }));
  const invoke = userId => new Promise(resolve => {
    let statusCode = 200;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json() {
        resolve({ statusCode, nextCalled: false });
      }
    };
    ownerMiddleware({ user: { userId }, businessId: 'business-a' }, res, () => {
      resolve({ statusCode, nextCalled: true });
    });
  });

  assert.deepEqual(await invoke('owner'), { statusCode: 200, nextCalled: true });
  assert.deepEqual(await invoke('collaborator'), { statusCode: 403, nextCalled: false });
});
