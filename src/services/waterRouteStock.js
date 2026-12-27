export function getRouteLiquidStockDelta(deliveryType, quantityDelta) {
  if (!['full', 'refill'].includes(deliveryType)) return 0;
  const delta = Number(quantityDelta);
  if (!Number.isFinite(delta)) throw new Error('Route liquid quantity must be finite');
  return -delta;
}
