import assert from 'node:assert/strict';
import test from 'node:test';
import { createBranchContextMiddleware } from '../src/middleware/branchContext.js';
import {
  ensureRefreshBranchContext,
  validateBranchContext,
} from '../src/utils/branchContext.js';

const branchContext = {
  userId: 'user-a',
  businessId: 'business-a',
  schemaName: 'tenant_a',
  branchId: 7,
  userType: 'employee',
};

test('revoked branch assignment fails context validation', async () => {
  const validation = await validateBranchContext({
    ...branchContext,
    dbQuery: async (sql, params) => {
      assert.match(sql, /user_branch_assignments/);
      assert.deepEqual(params, [
        branchContext.branchId,
        branchContext.userId,
        branchContext.businessId,
        branchContext.schemaName,
        false,
        null,
        false,
      ]);
      return { rows: [] };
    },
  });

  assert.deepEqual(validation, { valid: false, reason: 'branch' });
});

test('inactive or unavailable emission point is rejected during refresh validation', async () => {
  await assert.rejects(
    ensureRefreshBranchContext({
      ...branchContext,
      emissionPointId: 12,
    }, async context => {
      assert.equal(context.checkAvailability, true);
      return { valid: false, reason: 'emission_point' };
    }),
    error => error.code === 'STALE_REFRESH_CONTEXT'
  );
});

test('refresh cannot retain a branch after its assignment is revoked', async () => {
  await assert.rejects(
    ensureRefreshBranchContext(branchContext, async () => ({
      valid: false,
      reason: 'branch',
    })),
    error => error.code === 'STALE_REFRESH_CONTEXT'
  );
});

test('branch-scoped request returns 403 and clears revoked JWT context', async () => {
  const middleware = createBranchContextMiddleware({
    resolveContext: async () => ({
      businessId: branchContext.businessId,
      schemaName: branchContext.schemaName,
    }),
    validateContext: async () => ({ valid: false, reason: 'branch' }),
  });
  const req = {
    user: {
      userId: branchContext.userId,
      businessId: branchContext.businessId,
      branchId: branchContext.branchId,
      emissionPointId: 12,
      userType: branchContext.userType,
    },
  };
  let statusCode;
  let responseBody;
  let nextCalled = false;
  const res = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      responseBody = body;
      return this;
    },
  };

  await middleware(req, res, () => {
    nextCalled = true;
  });

  assert.equal(statusCode, 403);
  assert.equal(responseBody.statusCode, 403);
  assert.equal(nextCalled, false);
  assert.equal(req.user.branchId, null);
  assert.equal(req.user.emissionPointId, null);
});
