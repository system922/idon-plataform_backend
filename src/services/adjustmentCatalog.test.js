import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADJUSTMENT_TYPES,
  getAdjustmentTypeCodes,
  resolveAdjustmentType
} from './adjustmentCatalog.js';

test('approved adjustment catalog has FIFO-only non-commercial IN and OUT reasons', () => {
  assert.equal(ADJUSTMENT_TYPES.length, 14);
  for (const type of ADJUSTMENT_TYPES) {
    assert.ok(type.code.length <= 20);
    assert.equal(type.affectsFifo, true);
    assert.equal(type.isCommercial, false);
    assert.ok(['IN', 'OUT'].includes(type.direction));
    assert.equal(resolveAdjustmentType(type.code).storedType, type.code);
  }
  assert.equal(getAdjustmentTypeCodes('IN').length, 6);
  assert.equal(getAdjustmentTypeCodes('OUT').length, 8);
});

test('legacy request types preserve their stored movement types and directions', () => {
  assert.deepEqual(
    ['entrada', 'salida', 'return', 'loss'].map(code => {
      const type = resolveAdjustmentType(code);
      return [type.direction, type.storedType];
    }),
    [
      ['IN', 'adjustment'],
      ['OUT', 'adjustment'],
      ['IN', 'return'],
      ['OUT', 'loss']
    ]
  );
  assert.equal(resolveAdjustmentType('other_in').requiresNote, true);
  assert.equal(resolveAdjustmentType('other_out').requiresNote, true);
  assert.equal(resolveAdjustmentType('toString'), null);
});
