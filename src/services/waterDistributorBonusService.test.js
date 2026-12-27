import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getBonusProgress,
  getRedemptionAmounts
} from './waterDistributorBonusService.js';

test('bonus progress accumulates whole 100-unit blocks and preserves remainder', () => {
  assert.deepEqual(getBonusProgress(99), {
    balanceUnits: 99,
    bonusesAvailable: 0,
    unitsToNextBonus: 1
  });
  assert.deepEqual(getBonusProgress(100), {
    balanceUnits: 100,
    bonusesAvailable: 1,
    unitsToNextBonus: 100
  });
  assert.deepEqual(getBonusProgress(218), {
    balanceUnits: 218,
    bonusesAvailable: 2,
    unitsToNextBonus: 82
  });
});

test('redemption consumes 100 eligible units for every 10 reward units', () => {
  assert.deepEqual(getRedemptionAmounts(218, 2), {
    consumedUnits: 200,
    rewardQuantity: 20
  });
  assert.throws(() => getRedemptionAmounts(199, 2), RangeError);
});

test('bonus calculations reject invalid balances and counts', () => {
  assert.throws(() => getBonusProgress(-1), RangeError);
  assert.throws(() => getBonusProgress(1.5), RangeError);
  assert.throws(() => getRedemptionAmounts(200, 0), RangeError);
});
