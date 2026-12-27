import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REALTIME_CATALOG,
  realtimeEntities,
  realtimeEventName
} from '../src/config/realtimeCatalog.js';

test('receipt catalog includes all dependent entities', () => {
  assert.deepEqual(realtimeEntities('receipt'), [
    'purchase_receipts',
    'purchase_orders',
    'inventory',
    'movements',
    'suppliers',
    'reports'
  ]);
});

test('sale and close catalogs cover downstream entities', () => {
  assert.ok(realtimeEntities('sale').includes('cash'));
  assert.ok(realtimeEntities('sale').includes('receivable'));
  assert.ok(realtimeEntities('close').includes('inventory'));
  assert.ok(realtimeEntities('close').includes('journal'));
});

test('unknown operations return no entities', () => {
  assert.deepEqual(realtimeEntities('unknown-operation'), []);
  assert.equal(REALTIME_CATALOG.transfer.includes('stock'), true);
});

test('treasury operations expose explicit deduplicatable realtime events', () => {
  assert.equal(realtimeEventName('treasury_movement_posted'), 'treasury_movement_posted');
  assert.equal(realtimeEventName('treasury_transfer_completed'), 'treasury_transfer_completed');
  assert.equal(
    realtimeEventName('treasury_reconciliation_confirmed'),
    'treasury_reconciliation_confirmed'
  );
  assert.equal(
    realtimeEventName('cash_journey_central_posted'),
    'cash_journey_central_posted'
  );
  assert.ok(realtimeEntities('cash_journey_central_posted').includes('cash_register_closing'));
});
