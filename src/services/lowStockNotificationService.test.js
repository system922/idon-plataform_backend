import assert from 'node:assert/strict';
import test from 'node:test';
import { createLowStockNotification } from './lowStockNotificationService.js';

const businessId = '123e4567-e89b-12d3-a456-426614174001';
const userId = '123e4567-e89b-12d3-a456-426614174002';
const notificationId = '123e4567-e89b-12d3-a456-426614174003';
const schemaName = 'tenant_low_stock_test';

function createClient({ inboxEnabled = true } = {}) {
  const calls = [];
  return {
    calls,
    async query(text, values = []) {
      calls.push({ text, values });
      if (text.includes('FROM public.businesses') && text.includes('schema_name AS')) {
        return { rows: [{ id: businessId, schemaName }] };
      }
      if (text.includes("m.code = 'inbox'")) {
        return {
          rows: inboxEnabled
            ? [{ moduleId: 'inbox-module', featureId: 'inbox-view' }]
            : [{ moduleId: 'inbox-module', featureId: null }],
        };
      }
      if (text.includes("m.code = 'notifications'")) return { rows: [] };
      if (text.includes('FROM public.businesses WHERE id = $1 AND schema_name = $2')) {
        return { rows: [{ id: businessId }] };
      }
      if (text.includes('SELECT u.id, r.permissions')) {
        return {
          rows: [{
            id: userId,
            permissions: [{
              modulo: 'inbox',
              features: [{ id: 'inbox-view', actions: ['read'] }],
            }],
          }],
        };
      }
      if (text.includes('SELECT f.id::TEXT AS id, f.code')) {
        return { rows: [{ id: 'inbox-view', code: 'inbox.view' }] };
      }
      if (text.includes('INSERT INTO') && text.includes('.notifications')) {
        return { rows: [{ id: notificationId }] };
      }
      return { rows: [] };
    },
  };
}

test('low stock notification checks feature access before inserting tenant records', async () => {
  const client = createClient({ inboxEnabled: false });
  const result = await createLowStockNotification({
    businessId,
    product: { id: 41, name: 'Producto de prueba', code: 'PROD-41' },
    stockActual: 2,
    stockMinimo: 5,
    client,
  });

  assert.deepEqual(result, { created: false, reason: 'FEATURE_NOT_ENABLED' });
  assert.equal(client.calls.some(({ text }) => text.includes('notification_outbox')), false);
  assert.equal(client.calls.some(({ text }) => text.includes('INSERT INTO') &&
    text.includes('.notifications')), false);
});

test('low stock notification writes typed warning, recipients, and outbox in the transaction client', async () => {
  const client = createClient();
  const result = await createLowStockNotification({
    businessId,
    product: { id: 41, name: 'Producto de prueba', code: 'PROD-41' },
    stockActual: 2,
    stockMinimo: 5,
    client,
  });

  const insert = client.calls.find(({ text }) =>
    text.includes('INSERT INTO') && text.includes('.notifications'));
  const outbox = client.calls.find(({ text }) => text.includes('INSERT INTO') &&
    text.includes('.notification_outbox'));
  const details = JSON.parse(insert.values[6]);

  assert.equal(result.created, true);
  assert.equal(result.type, 'INVENTORY_LOW_STOCK');
  assert.match(insert.text, /\$1::"tenant_low_stock_test"\.notification_type/);
  assert.match(insert.text, /\$2::"tenant_low_stock_test"\.notification_category/);
  assert.match(insert.text, /\$3::"tenant_low_stock_test"\.notification_severity/);
  assert.equal(insert.values[0], 'INVENTORY_LOW_STOCK');
  assert.equal(insert.values[1], 'OPERATIONAL');
  assert.equal(insert.values[2], 'WARNING');
  assert.equal(insert.values[3], 'ROLE');
  assert.equal(insert.values[7], '/inventory');
  assert.match(insert.values[11], /^low_stock:.*:low_stock:\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(details, {
    productId: 41,
    code: 'PROD-41',
    stockActual: 2,
    stockMinimo: 5,
  });
  assert.ok(outbox);
  assert.ok(client.calls.some(({ text }) => text.includes('INSERT INTO') &&
    text.includes('.notification_recipients')));
});

test('zero stock produces a critical out-of-stock notification', async () => {
  const client = createClient();
  await createLowStockNotification({
    businessId,
    product: { id: 41, name: 'Producto de prueba' },
    stockActual: 0,
    stockMinimo: 5,
    client,
  });

  const insert = client.calls.find(({ text }) =>
    text.includes('INSERT INTO') && text.includes('.notifications'));
  assert.equal(insert.values[0], 'INVENTORY_OUT_OF_STOCK');
  assert.equal(insert.values[2], 'CRITICAL');
  assert.match(insert.values[11], /:out_of_stock:\d{4}-\d{2}-\d{2}$/);
});
