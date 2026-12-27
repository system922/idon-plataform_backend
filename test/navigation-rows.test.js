import test from 'node:test';
import assert from 'node:assert/strict';
import {
  coalescePendingRequest,
  groupNavigationRows,
} from '../src/utils/navigationRows.js';

test('groups module and feature rows in one module list', () => {
  const modules = groupNavigationRows([
    {
      module_id: 1,
      module_code: 'reports',
      module_name: 'Reportes',
      module_icon: 'analytics',
      module_icon_code: 'truck',
      module_sort_order: 1,
      feature_id: 10,
      feature_code: 'reports.sales',
      feature_name: 'Ventas',
      feature_description: null,
      feature_icon_code: 'gift',
    },
    {
      module_id: 1,
      module_code: 'reports',
      module_name: 'Reportes',
      module_icon: 'analytics',
      module_icon_code: 'truck',
      module_sort_order: 1,
      feature_id: 11,
      feature_code: 'reports.profit',
      feature_name: 'Ganancias',
      feature_description: null,
      feature_icon_code: null,
    },
    {
      module_id: 2,
      module_code: 'einvoicing',
      module_name: 'Facturación',
      module_icon: 'document',
      module_icon_code: null,
      module_sort_order: 2,
      feature_id: null,
      feature_code: null,
      feature_name: null,
      feature_description: null,
      feature_icon_code: null,
    },
  ]);

  assert.deepEqual(modules, [
    {
      id: 1,
      code: 'reports',
      name: 'Reportes',
      icon: 'analytics',
      icon_code: 'truck',
      sort_order: 1,
      features: [
        {
          id: 10,
          code: 'reports.sales',
          name: 'Ventas',
          description: null,
          icon_code: 'gift',
        },
        {
          id: 11,
          code: 'reports.profit',
          name: 'Ganancias',
          description: null,
          icon_code: null,
        },
      ],
    },
    {
      id: 2,
      code: 'einvoicing',
      name: 'Facturación',
      icon: 'document',
      icon_code: null,
      sort_order: 2,
      features: [],
    },
  ]);
});

test('coalesces concurrent requests and clears only the matching request', async () => {
  const pending = new Map();
  let resolveFirst;
  let resolveSecond;
  const first = new Promise(resolve => { resolveFirst = resolve; });
  const second = new Promise(resolve => { resolveSecond = resolve; });
  let factoryCalls = 0;

  const sharedOne = coalescePendingRequest(pending, 'business:1', () => {
    factoryCalls += 1;
    return first;
  });
  const sharedTwo = coalescePendingRequest(pending, 'business:1', () => {
    factoryCalls += 1;
    return second;
  });

  assert.equal(sharedOne, sharedTwo);
  assert.equal(factoryCalls, 1);

  pending.set('business:1', second);
  resolveFirst('first');
  await sharedOne;
  assert.equal(pending.get('business:1'), second);

  pending.delete('business:1');
});
