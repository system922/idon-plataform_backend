import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildModuleMap,
  getFeatureActions,
  getNavigationActions,
  getNavigationFeatures,
  hasFeatureAction,
  normalizePermissions,
  validatePermissions,
} from '../src/utils/permissions.js';

test('legacy feature strings normalize to full access', () => {
  const permissions = normalizePermissions([
    { modulo: 'inventory', features: ['inventory.products'] },
  ]);

  assert.deepEqual(permissions, [{
    modulo: 'inventory',
    features: [{
      id: 'inventory.products',
      actions: ['read', 'create', 'update', 'delete'],
    }],
  }]);
  assert.equal(hasFeatureAction(permissions, 'inventory.products', 'delete'), true);
});

test('feature objects without actions default to read and permissions=[] denies', () => {
  const permissions = normalizePermissions([
    { modulo: 'crm', features: [{ id: 'crm.customers' }] },
  ]);

  assert.deepEqual(getFeatureActions(permissions, 'crm.customers'), ['read']);
  assert.equal(hasFeatureAction([], 'crm.customers', 'read'), false);
  assert.deepEqual(buildModuleMap([]), new Map());
  assert.deepEqual(
    [...buildModuleMap(permissions).get('crm').get('crm.customers')],
    ['read']
  );
  assert.deepEqual(validatePermissions([]), { valid: true, permissions: [] });
});

test('canonical actions are filtered at normalization and validated at the API boundary', () => {
  const permissions = normalizePermissions([
    { modulo: 'crm', features: [{ id: 'crm.customers', actions: ['read', 'invalid'] }] },
  ]);

  assert.deepEqual(getFeatureActions(permissions, 'crm.customers'), ['read']);
  assert.equal(validatePermissions([
    { modulo: 'crm', features: [{ id: 'crm.customers', actions: ['read', 'invalid'] }] },
  ]).valid, false);
  assert.equal(validatePermissions([
    { modulo: 'crm', features: [{ id: 'crm.customers', actions: ['read', 'update'] }] },
  ]).valid, true);
});

test('composite products feature aliases share role actions', () => {
  const permissions = normalizePermissions([
    {
      modulo: 'inventory',
      features: [{
        id: 'inventory.recipes',
        actions: ['read', 'create', 'update'],
      }],
    },
  ]);

  assert.deepEqual(
    getFeatureActions(permissions, 'inventory.composite_products'),
    ['read', 'create', 'update']
  );
  assert.equal(
    hasFeatureAction(permissions, 'inventory.composite_products', 'delete'),
    false
  );
});

test('page catalog exposes supported actions and derived special actions', () => {
  const source = fs.readFileSync(
    new URL('../src/config/pagePermissions.js', import.meta.url),
    'utf8'
  );
  assert.match(source, /'inventory\.composite_products'/);
  assert.match(source, /name: 'Producir', operation: 'update'/);
  assert.match(source, /name: 'Ver composición completa', operation: 'read'/);
});

test('owner navigation includes active business features without depending on role grants', () => {
  const features = [
    { id: 'feature-a', code: 'reports.sales' },
    { id: 'feature-b', code: 'reports.products' },
  ];

  assert.deepEqual(getNavigationFeatures(features, [], true), features);
  assert.deepEqual(
    getNavigationActions([], features[0], true),
    ['read', 'create', 'update', 'delete']
  );
  assert.deepEqual(
    getNavigationFeatures(features, [
      { modulo: 'reports', features: [{ id: 'reports.sales', actions: ['read'] }] },
    ]),
    [features[0]]
  );
});
