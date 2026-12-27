export const ADJUSTMENT_TYPES = Object.freeze([
  { code: 'cust_return', label: 'Devolución de cliente', direction: 'IN', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'count_gain', label: 'Ajuste positivo por conteo', direction: 'IN', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'opening_stock', label: 'Ingreso inicial', direction: 'IN', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'bonus_in', label: 'Bonificación recibida', direction: 'IN', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'internal_return', label: 'Devolución de consumo interno', direction: 'IN', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'other_in', label: 'Otra entrada', direction: 'IN', requiresNote: true, affectsFifo: true, isCommercial: false },
  { code: 'waste_out', label: 'Merma / desperdicio', direction: 'OUT', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'internal_use', label: 'Consumo interno', direction: 'OUT', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'expired_out', label: 'Vencimiento / caducidad', direction: 'OUT', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'theft_loss', label: 'Robo / pérdida', direction: 'OUT', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'count_loss', label: 'Ajuste negativo por conteo', direction: 'OUT', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'supplier_return', label: 'Devolución a proveedor', direction: 'OUT', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'donation_out', label: 'Donación', direction: 'OUT', requiresNote: false, affectsFifo: true, isCommercial: false },
  { code: 'other_out', label: 'Otra salida', direction: 'OUT', requiresNote: true, affectsFifo: true, isCommercial: false }
].map(type => Object.freeze(type)));

const typesByCode = new Map(ADJUSTMENT_TYPES.map(type => [type.code, type]));

const legacyTypesByCode = new Map([
  ['entrada', { direction: 'IN', storedType: 'adjustment' }],
  ['salida', { direction: 'OUT', storedType: 'adjustment' }],
  ['return', { direction: 'IN', storedType: 'return' }],
  ['loss', { direction: 'OUT', storedType: 'loss' }]
]);

export function resolveAdjustmentType(code) {
  const catalogType = typesByCode.get(code);
  if (catalogType) {
    return { ...catalogType, storedType: catalogType.code, legacy: false };
  }

  const legacyType = legacyTypesByCode.get(code);
  return legacyType
    ? { ...legacyType, requiresNote: false, affectsFifo: true, isCommercial: false, legacy: true }
    : null;
}

export function getAdjustmentTypeCodes(direction) {
  return ADJUSTMENT_TYPES
    .filter(type => type.direction === direction)
    .map(type => type.code);
}
