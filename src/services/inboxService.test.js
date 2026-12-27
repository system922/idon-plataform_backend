import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isAllowedInboxActionUrl,
  listInbox,
  resolveRecipients,
  updateInboxPreference,
} from './inboxService.js';

const userId = '123e4567-e89b-12d3-a456-426614174000';
const businessId = '123e4567-e89b-12d3-a456-426614174001';
const schemaName = 'tenant_inbox_test';

async function captureListQueries(options = {}) {
  const calls = [];
  const dbQuery = async (text, params = []) => {
    calls.push({ text, params });
    return { rows: [] };
  };
  await listInbox({
    schemaName,
    businessId,
    userId,
    limit: 5,
    dbQuery,
    ...options,
  });
  return calls;
}

test('tenant inbox query has contiguous, typed placeholders without an unused business id', async () => {
  const calls = await captureListQueries();
  const tenantQuery = calls[0];

  assert.deepEqual(tenantQuery.params, [userId, null, null, 6]);
  assert.match(tenantQuery.text, /\(\$2::TEXT IS NULL OR n\.category::TEXT = \$2\)/);
  assert.match(tenantQuery.text, /\(\$3::BOOLEAN IS NULL OR r\.is_read = \$3\)/);
  assert.match(tenantQuery.text, /LIMIT \$4/);
});

test('tenant and system cursor placeholders remain aligned with their parameter arrays', async () => {
  const cursor = Buffer.from(JSON.stringify({
    createdAt: '2026-12-23T08:00:00.000Z',
    id: userId,
    source: 'tenant',
  })).toString('base64url');
  const calls = await captureListQueries({ cursor });
  const [tenantQuery, systemQuery] = calls;

  assert.deepEqual(tenantQuery.params, [
    userId,
    null,
    null,
    '2026-12-23T08:00:00.000Z',
    userId,
    'tenant',
    6,
  ]);
  assert.match(tenantQuery.text, /\$4::TIMESTAMPTZ/);
  assert.match(tenantQuery.text, /LIMIT \$7/);
  assert.equal(systemQuery.params.length, 8);
  assert.match(systemQuery.text, /\$5::TIMESTAMPTZ/);
  assert.match(systemQuery.text, /LIMIT \$8/);
});

test('action links allow approved internal routes and reject external destinations', () => {
  assert.equal(isAllowedInboxActionUrl('/inventario'), true);
  assert.equal(isAllowedInboxActionUrl('/inventario/productos'), true);
  assert.equal(isAllowedInboxActionUrl('/core/core.roles'), true);
  assert.equal(isAllowedInboxActionUrl('/pos/pos.cash_register'), true);
  assert.equal(isAllowedInboxActionUrl('/alertas-notificaciones'), true);
  assert.equal(isAllowedInboxActionUrl('/inventario-externo'), false);
  assert.equal(isAllowedInboxActionUrl('//example.com/inventario'), false);
});

test('role recipients are selected by active channel read permission, not role names', async () => {
  const calls = [];
  const client = {
    async query(text, values) {
      calls.push({ text, values });
      if (text.includes('SELECT u.id, r.permissions')) {
        return {
          rows: [
            {
              id: 'reader',
              permissions: [{ modulo: 'notifications', features: [
                { id: 'push-feature', actions: ['read'] },
              ] }],
            },
            {
              id: 'editor-only',
              permissions: [{ modulo: 'notifications', features: [
                { id: 'push-feature', actions: ['update'] },
              ] }],
            },
            {
              id: 'legacy-full-access',
              permissions: [{ modulo: 'notifications', features: ['push-feature'] }],
            },
          ],
        };
      }
      if (text.includes('SELECT f.id::TEXT AS id, f.code')) {
        return { rows: [{ id: 'push-feature', code: 'notifications.push' }] };
      }
      throw new Error(`Unexpected SQL in test: ${text}`);
    },
  };

  const recipients = await resolveRecipients(
    client,
    '"tenant_inbox_test"',
    { type: 'ROLE' },
    'notifications.push'
  );

  assert.deepEqual(recipients, ['reader', 'legacy-full-access']);
  assert.equal(calls.some(({ text }) => text.includes('LOWER(r.name)')), false);
});

test('email preferences can be saved when email is active without push', async () => {
  const calls = [];
  const dbQuery = async (text, params = []) => {
    calls.push({ text, params });
    if (text.includes('FROM public.business_modules bm')) {
      return {
        rows: [{
          moduleId: 'notifications-module-id',
          id: 'email-feature-id',
          code: 'notifications.email',
          isPremium: false,
        }],
      };
    }
    if (text.includes('INSERT INTO "tenant_inbox_test".notification_preferences')) {
      return { rows: [{ type: 'CUSTOM', emailEnabled: true }] };
    }
    throw new Error(`Unexpected SQL in test: ${text}`);
  };

  await updateInboxPreference({
    businessId,
    schemaName,
    userId,
    dbQuery,
    preference: { type: 'CUSTOM', emailEnabled: true },
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[1].params[4], true);
});
