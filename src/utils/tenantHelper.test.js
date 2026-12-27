import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveTenantContext } from './tenantHelper.js';

test('owner inbox businessId query selects only an active owned business context', async () => {
  const requestedBusinessId = '123e4567-e89b-12d3-a456-426614174001';
  const calls = [];
  const req = {
    originalUrl: `/api/inbox/access?businessId=${requestedBusinessId}`,
    query: { businessId: requestedBusinessId },
    headers: { 'x-business-id': '123e4567-e89b-12d3-a456-426614174003' },
    user: {
      userId: '123e4567-e89b-12d3-a456-426614174002',
      isOwner: true,
      businessId: '123e4567-e89b-12d3-a456-426614174003',
    },
  };
  const dbQuery = async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [{ schema_name: 'tenant_owner_selected' }] };
  };

  const context = await resolveTenantContext(req, dbQuery);

  assert.equal(context.businessId, requestedBusinessId);
  assert.equal(context.schemaName, 'tenant_owner_selected');
  assert.deepEqual(calls[0].params, [
    requestedBusinessId,
    req.user.userId,
  ]);
  assert.match(calls[0].sql, /bu\.is_owner = TRUE/);
});

test('owner context header selects an active owned business for navigation', async () => {
  const businessId = '123e4567-e89b-12d3-a456-426614174001';
  let queryParams;
  const req = {
    originalUrl: '/api/business-status/navigation',
    headers: {
      'x-business-id': businessId,
      'x-owner-context': 'true',
    },
    user: {
      userId: '123e4567-e89b-12d3-a456-426614174002',
      isOwner: true,
      businessId: null,
    },
  };
  const dbQuery = async (sql, params) => {
    queryParams = params;
    assert.match(sql, /bu\.is_owner = TRUE/);
    return { rows: [{ schema_name: 'tenant_owner_selected' }] };
  };

  const context = await resolveTenantContext(req, dbQuery);

  assert.equal(context.businessId, businessId);
  assert.equal(context.schemaName, 'tenant_owner_selected');
  assert.deepEqual(queryParams, [businessId, req.user.userId]);
});

test('owner cannot select a business without the owner context header', async () => {
  const req = {
    originalUrl: '/api/business-status/navigation',
    headers: {
      'x-business-id': '123e4567-e89b-12d3-a456-426614174001',
    },
    user: {
      userId: '123e4567-e89b-12d3-a456-426614174002',
      isOwner: true,
      businessId: null,
    },
  };

  await assert.rejects(
    resolveTenantContext(req, async sql => (
      /INSERT INTO/i.test(sql)
        ? { rows: [{ id: 'security-event' }] }
        : { rows: [] }
    )),
    error => error.status === 403
  );
});

test('owner cannot select a business without an active owner membership', async () => {
  const businessId = '123e4567-e89b-12d3-a456-426614174004';
  const req = {
    originalUrl: '/api/business-status/navigation',
    headers: {
      'x-business-id': businessId,
      'x-owner-context': 'true',
    },
    user: {
      userId: '123e4567-e89b-12d3-a456-426614174002',
      isOwner: true,
      businessId: null,
    },
  };
  const dbQuery = async sql => {
    if (/INSERT INTO/i.test(sql)) return { rows: [{ id: 'security-event' }] };
    if (/JOIN public\.business_users/i.test(sql)) return { rows: [] };
    if (/FROM public\.businesses/i.test(sql)) {
      return { rows: [{ schema_name: 'tenant_foreign_business' }] };
    }
    return { rows: [] };
  };

  await assert.rejects(
    resolveTenantContext(req, dbQuery),
    error => error.status === 403
  );
});

