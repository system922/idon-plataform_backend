const COST_SCALE = 4;
const COST_RECONCILIATION_TOLERANCE = 0.0001;

function roundCost(value) {
  return Number(Number(value).toFixed(COST_SCALE));
}

export function reconcileFifoAllocationCosts(lots, expectedTotalCost) {
  const expected = Number(expectedTotalCost);
  if (!Array.isArray(lots) || lots.length === 0 ||
      !Number.isFinite(expected) || expected < 0) {
    throw new Error('FIFO allocations require layers and a valid expected total cost');
  }

  const costs = lots.map(lot => roundCost(Number(lot.quantity) * Number(lot.unitCost)));
  if (costs.some(cost => !Number.isFinite(cost) || cost < 0)) {
    throw new Error('FIFO allocation layer cost is invalid');
  }

  let difference = roundCost(expected - costs.reduce((sum, cost) => sum + cost, 0));
  if (difference > 0) {
    const lastIndex = costs.length - 1;
    costs[lastIndex] = roundCost(costs[lastIndex] + difference);
    difference = 0;
  } else if (difference < 0) {
    for (let index = 0; index < costs.length && difference < 0; index += 1) {
      const reduction = Math.min(costs[index], Math.abs(difference));
      costs[index] = roundCost(costs[index] - reduction);
      difference = roundCost(difference + reduction);
    }
  }

  if (Math.abs(difference) > COST_RECONCILIATION_TOLERANCE) {
    throw new Error('FIFO allocation costs cannot be reconciled to the stored total');
  }
  return costs;
}
