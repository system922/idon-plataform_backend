export const BONUS_THRESHOLD_UNITS = 100;
export const BONUS_REWARD_QUANTITY = 10;

export function getBonusProgress(balanceUnits, thresholdUnits = BONUS_THRESHOLD_UNITS) {
  if (!Number.isSafeInteger(balanceUnits) || balanceUnits < 0) {
    throw new RangeError('Bonus balance must be a non-negative integer');
  }
  if (!Number.isSafeInteger(thresholdUnits) || thresholdUnits < 1) {
    throw new RangeError('Bonus threshold must be a positive integer');
  }

  return {
    balanceUnits,
    bonusesAvailable: Math.floor(balanceUnits / thresholdUnits),
    unitsToNextBonus: balanceUnits === 0
      ? thresholdUnits
      : (balanceUnits % thresholdUnits === 0 ? 0 : thresholdUnits - (balanceUnits % thresholdUnits))
  };
}

export function getRedemptionAmounts(
  balanceUnits,
  bonusCount,
  thresholdUnits = BONUS_THRESHOLD_UNITS,
  rewardQuantity = BONUS_REWARD_QUANTITY
) {
  if (!Number.isSafeInteger(bonusCount) || bonusCount < 1) {
    throw new RangeError('Bonus count must be a positive integer');
  }
  if (!Number.isSafeInteger(rewardQuantity) || rewardQuantity < 1) {
    throw new RangeError('Bonus reward quantity must be a positive integer');
  }

  const progress = getBonusProgress(balanceUnits, thresholdUnits);
  if (bonusCount > progress.bonusesAvailable) {
    throw new RangeError('Insufficient accumulated units for requested bonuses');
  }

  return {
    consumedUnits: bonusCount * thresholdUnits,
    rewardQuantity: bonusCount * rewardQuantity
  };
}
