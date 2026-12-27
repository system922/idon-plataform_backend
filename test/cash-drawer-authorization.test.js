import assert from 'node:assert/strict';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { verifyCashDrawerAuthorization } from '../src/services/cashDrawerAuthorization.js';

const secret = 'cash-drawer-test-secret';
const context = {
  secret,
  userId: 'user-1',
  businessId: 'business-1',
};
const authorizationId = '00000000-0000-4000-8000-000000000001';

function createGrant(overrides = {}) {
  return jwt.sign({
    purpose: 'cash_drawer_action',
    jti: authorizationId,
    userId: context.userId,
    businessId: context.businessId,
    ...overrides,
  }, secret, { expiresIn: '1m' });
}

test('cash drawer grant is restricted to the authenticated user and business', () => {
  const grant = createGrant({ managerName: 'Jefe de caja' });
  assert.equal(
    verifyCashDrawerAuthorization(grant, context).managerName,
    'Jefe de caja'
  );
  assert.throws(
    () => verifyCashDrawerAuthorization(grant, { ...context, userId: 'user-2' }),
    error => error.status === 403
  );
  assert.throws(
    () => verifyCashDrawerAuthorization(grant, { ...context, businessId: 'business-2' }),
    error => error.status === 403
  );
  assert.throws(
    () => verifyCashDrawerAuthorization(grant, { ...context, businessId: undefined }),
    error => error.status === 403
  );
});

test('cash drawer grant rejects other purposes, missing identifiers and invalid signatures', () => {
  for (const grant of [
    createGrant({ purpose: 'access_token' }),
    createGrant({ jti: undefined }),
    jwt.sign({
      purpose: 'cash_drawer_action',
      jti: authorizationId,
      userId: context.userId,
      businessId: context.businessId,
    }, secret, { expiresIn: '-1s' }),
    jwt.sign({
      purpose: 'cash_drawer_action',
      jti: '00000000-0000-4000-8000-000000000002',
      userId: context.userId,
      businessId: context.businessId,
    }, 'another-secret', { expiresIn: '1m' }),
  ]) {
    assert.throws(
      () => verifyCashDrawerAuthorization(grant, context),
      error => error.status === 403
    );
  }
});
