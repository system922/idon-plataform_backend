import assert from 'node:assert/strict';
import test from 'node:test';
import {
  pruneSecurityEvents,
  recordSecurityEvent,
} from './securityEventService.js';
import { enrichSecurityEventDetails } from '../utils/securityEventDetails.js';

const businessId = '123e4567-e89b-12d3-a456-426614174001';
const actorUserId = '123e4567-e89b-12d3-a456-426614174002';
const targetUserId = '123e4567-e89b-12d3-a456-426614174003';

test('security events group within a 15-minute bucket and expose escalation threshold', async () => {
  const calls = [];
  const insertCalls = [];
  let count = 0;
  const queryFn = async (text, values) => {
    calls.push({ text, values });
    if (text.includes('public.businesses')) {
      return { rows: [{ name: 'Negocio de prueba' }] };
    }
    insertCalls.push({ text, values });
    count += 1;
    return {
      rows: [{
        id: 'security-event-id',
        count: count === 1 ? 1 : 3,
        severity: count === 1 ? 'WARNING' : 'CRITICAL',
        inserted: count === 1,
      }],
    };
  };
  const now = new Date('2025-01-01T10:00:00.000Z');

  const first = await recordSecurityEvent({
    queryFn,
    eventType: 'ACCESS_DENIED',
    actorUserId,
    businessId,
    feature: 'pos.cash_register',
    escalationThreshold: 3,
    now,
    details: {
      password: 'must-not-persist',
      branchId: 7,
      nested: { accessToken: 'must-not-persist-either' },
    },
  });
  const second = await recordSecurityEvent({
    queryFn,
    eventType: 'ACCESS_DENIED',
    actorUserId,
    businessId,
    feature: 'pos.cash_register',
    escalationThreshold: 3,
    now: new Date(now.getTime() + 60_000),
  });

  assert.equal(first.count, 1);
  assert.equal(second.severity, 'CRITICAL');
  assert.equal(insertCalls[0].values[16], insertCalls[1].values[16]);
  assert.equal(insertCalls[0].values[18], 3);
  assert.deepEqual(JSON.parse(insertCalls[0].values[15]).branchId, 7);
  assert.equal(JSON.parse(insertCalls[0].values[15]).password, undefined);
  assert.equal(JSON.parse(insertCalls[0].values[15]).nested.accessToken, undefined);
});

test('security details resolve user, business, and role names and translate changed fields', async () => {
  const result = await enrichSecurityEventDetails({
    details: {
      actorId: actorUserId,
      targetUserId,
      businessId,
      oldRoleId: 1,
      newRoleId: 2,
      changedFields: ['permissions', 'features'],
    },
    businessId,
    schemaName: 'tenant_security_test',
    dbQuery: async text => {
      if (text.includes('.users')) {
        return {
          rows: [
            { id: actorUserId, firstName: 'Ana', lastName: 'Pérez', email: 'ana@example.test' },
            { id: targetUserId, firstName: 'Luis', lastName: 'Vega', email: 'luis@example.test' },
          ],
        };
      }
      if (text.includes('.roles')) {
        return { rows: [{ id: '1', name: 'Cajero' }, { id: '2', name: 'Administrador' }] };
      }
      if (text.includes('public.businesses')) {
        return { rows: [{ name: 'Negocio de prueba' }] };
      }
      throw new Error(`Unexpected SQL in test: ${text}`);
    },
  });

  assert.equal(result.actorName, 'Ana Pérez');
  assert.equal(result.actorEmail, 'ana@example.test');
  assert.equal(result.targetUserName, 'Luis Vega');
  assert.equal(result.businessName, 'Negocio de prueba');
  assert.equal(result.oldRoleName, 'Cajero');
  assert.equal(result.newRoleName, 'Administrador');
  assert.deepEqual(result.changedFieldsLabels, ['Permisos', 'Funcionalidades']);
});

test('notification insertion failure rolls back only to its savepoint', async () => {
  const statements = [];
  const client = {
    async query(text) {
      statements.push(text);
      if (text.startsWith('INSERT INTO public.security_events')) {
        return {
          rows: [{
            id: 'security-event-id',
            count: 1,
            severity: 'WARNING',
            inserted: true,
          }],
        };
      }
      if (text.startsWith('SELECT')) throw new Error('Inbox storage unavailable');
      return { rows: [] };
    },
  };

  const event = await recordSecurityEvent({
    client,
    eventType: 'USER_ACCESS_CHANGED',
    businessId,
    schemaName: 'tenant_security_test',
    notification: { title: 'Security event', message: 'Test' },
  });

  assert.equal(event.id, 'security-event-id');
  assert.ok(statements.includes('SAVEPOINT security_inbox_notification'));
  assert.ok(statements.includes('ROLLBACK TO SAVEPOINT security_inbox_notification'));
  assert.ok(statements.includes('RELEASE SAVEPOINT security_inbox_notification'));
});

test('security event write failure rolls back to its savepoint without throwing', async () => {
  const statements = [];
  const client = {
    async query(text) {
      statements.push(text);
      if (text.startsWith('INSERT INTO public.security_events')) {
        throw new Error('Control-plane table unavailable');
      }
      return { rows: [] };
    },
  };

  const event = await recordSecurityEvent({
    client,
    eventType: 'ACCESS_DENIED',
    businessId,
    now: new Date('2025-01-01T10:00:00.000Z'),
  });

  assert.equal(event, null);
  assert.ok(statements.includes('SAVEPOINT security_event_write'));
  assert.ok(statements.includes('ROLLBACK TO SAVEPOINT security_event_write'));
  assert.ok(statements.includes('RELEASE SAVEPOINT security_event_write'));
});

test('retention clears identifying hashes from columns and details', async () => {
  const statements = [];
  await pruneSecurityEvents(async text => {
    statements.push(text);
    return { rows: [] };
  });

  assert.match(statements[0], /details = details - 'identifierHash'/);
  assert.match(statements[0], /privacy_expires_at <= NOW\(\)/);
  assert.match(statements[1], /created_at < NOW\(\) - INTERVAL '365 days'/);
});
