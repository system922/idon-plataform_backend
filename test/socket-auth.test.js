import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSocketAuthMiddleware,
  getAuthorizedSocketRooms,
  joinAuthorizedSocketRooms,
} from '../src/socket.js';

function createSocket({ claims, auth = {} }) {
  return {
    handshake: {
      auth,
      query: {},
      headers: { cookie: 'idon_access_token=valid-token' },
    },
    claims,
  };
}

function middlewareFor({
  claims,
  tenantContext,
  branchValid = true,
  userActive = true,
  observe = () => {},
}) {
  return createSocketAuthMiddleware({
    tokenVerifier(token) {
      assert.equal(token, 'valid-token');
      return claims;
    },
    async tenantResolver(request) {
      observe({ type: 'tenant', request });
      return tenantContext;
    },
    async activeUserValidator() {
      return userActive;
    },
    async branchValidator(context) {
      observe({ type: 'branch', context });
      return branchValid
        ? {
          valid: true,
          branchId: context.branchId,
          emissionPointId: context.emissionPointId,
        }
        : { valid: false, reason: 'branch' };
    },
  });
}

test('socket rooms derive from the token and validated branch context', async () => {
  const observations = [];
  const socket = createSocket({
    claims: {
      userId: 'user-a',
      businessId: 'business-a',
      userType: 'employee',
      branchId: 7,
      emissionPointId: 3,
    },
    auth: { businessId: 'business-b', branchId: 99, emissionPointId: 44 },
  });
  let middlewareError;

  await middlewareFor({
    claims: socket.claims,
    tenantContext: { businessId: 'business-a', schemaName: 'tenant_a' },
    observe: value => observations.push(value),
  })(socket, error => { middlewareError = error; });

  assert.equal(middlewareError, undefined);
  assert.equal(observations[0].request.user.businessId, 'business-a');
  assert.deepEqual(observations[0].request.headers, {});
  assert.equal(observations[1].context.businessId, 'business-a');
  assert.equal(observations[1].context.branchId, 7);
  assert.equal(observations[1].context.emissionPointId, 3);

  Object.assign(socket, {
    userId: 'user-a',
    businessId: 'business-a',
    branchId: 7,
    emissionPointId: 3,
  });
  const rooms = getAuthorizedSocketRooms(socket);
  const joinedRooms = [];
  socket.join = room => joinedRooms.push(room);
  assert.deepEqual(joinAuthorizedSocketRooms(socket), rooms);
  assert.deepEqual(joinedRooms, rooms);
  assert.deepEqual(rooms, [
    'user:user-a',
    'business-user:business-a:user-a',
    'business:business-a',
    'branch:business-a:7',
    'cash:business-a:3',
  ]);
  assert.ok(!rooms.includes('business:business-b'));
  assert.ok(!rooms.includes('branch:business-b:99'));
});

test('socket handshake rejects a revoked branch before assigning socket context', async () => {
  const socket = createSocket({
    claims: {
      userId: 'user-a',
      businessId: 'business-a',
      userType: 'employee',
      branchId: 7,
      emissionPointId: null,
    },
  });
  let middlewareError;

  await middlewareFor({
    claims: socket.claims,
    tenantContext: { businessId: 'business-a', schemaName: 'tenant_a' },
    branchValid: false,
  })(socket, error => { middlewareError = error; });

  assert.match(middlewareError.message, /sucursal o caja denegado/i);
  assert.equal(socket.businessId, undefined);
});

test('socket handshake rejects a deactivated user before assigning socket context', async () => {
  const socket = createSocket({
    claims: {
      userId: 'user-a',
      businessId: 'business-a',
      userType: 'employee',
    },
  });
  let middlewareError;

  await middlewareFor({
    claims: socket.claims,
    tenantContext: { businessId: 'business-a', schemaName: 'tenant_a' },
    userActive: false,
  })(socket, error => { middlewareError = error; });

  assert.match(middlewareError.message, /usuario inactivo/i);
  assert.equal(socket.businessId, undefined);
});

test('owner socket business context comes from the verified cookie token', async () => {
  const observations = [];
  const socket = createSocket({
    claims: {
      userId: 'owner-a',
      businessId: 'business-a',
      userType: 'owner',
      isOwner: true,
    },
    auth: { businessId: 'business-b', branchId: 12, emissionPointId: null },
  });
  let middlewareError;

  await middlewareFor({
    claims: socket.claims,
    tenantContext: { businessId: 'business-a', schemaName: 'tenant_a' },
    observe: value => observations.push(value),
  })(socket, error => { middlewareError = error; });

  assert.equal(middlewareError, undefined);
  assert.equal(observations.length, 1);
  assert.deepEqual(observations[0].request.headers, {});
  assert.equal(observations[0].request.user.businessId, 'business-a');

  Object.assign(socket, {
    userId: 'owner-a',
    businessId: 'business-a',
    branchId: null,
    emissionPointId: null,
  });
  const rooms = getAuthorizedSocketRooms(socket);
  assert.ok(rooms.includes('business:business-a'));
  assert.ok(!rooms.includes('business:business-b'));
});

test('socket handshake does not accept tokens from query or auth payload', async () => {
  const socket = createSocket({
    claims: { userId: 'user-a', businessId: 'business-a' },
  });
  socket.handshake.headers.cookie = '';
  socket.handshake.auth.token = 'valid-token';
  socket.handshake.query.token = 'valid-token';
  let middlewareError;

  await middlewareFor({
    claims: socket.claims,
    tenantContext: { businessId: 'business-a', schemaName: 'tenant_a' },
  })(socket, error => { middlewareError = error; });

  assert.match(middlewareError.message, /cookie de sesión requerida/i);
});
