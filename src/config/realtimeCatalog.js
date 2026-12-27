export const REALTIME_CATALOG = Object.freeze({
  receipt: ['purchase_receipts', 'purchase_orders', 'inventory', 'movements', 'suppliers', 'reports'],
  sale: ['sales', 'items', 'payments', 'cash', 'receivable', 'invoicing', 'reports', 'inventory'],
  payment: ['receivable', 'payments', 'cash', 'reports'],
  close: ['cash', 'journal', 'inventory', 'reports'],
  transfer: ['stock', 'transfers', 'warehouse', 'inventory', 'reports'],
  expense: ['expenses', 'reports', 'cash'],
  treasury_box: ['treasury_boxes'],
  treasury_movement: ['treasury_movements', 'treasury_boxes'],
  treasury_movement_posted: ['treasury_movements', 'treasury_boxes'],
  treasury_transfer_completed: ['treasury_transfers', 'treasury_movements', 'treasury_boxes'],
  treasury_reconciliation_confirmed: ['treasury_reconciliations', 'treasury_boxes'],
  cash_journey_central_posted: ['treasury_movements', 'treasury_boxes', 'cash_register_closing'],
  crm: ['customers', 'segments', 'campaigns', 'sales', 'receivable', 'reports'],
  employee: ['employees', 'attendance', 'payroll', 'reports'],
  payroll: ['payroll', 'employees', 'reports'],
  attendance: ['attendance', 'employees', 'payroll', 'reports'],
  inventory: ['inventory', 'movements', 'stock', 'reports']
});

export function realtimeEntities(operation) {
  return REALTIME_CATALOG[operation] || [];
}

export function realtimeEventName(operation) {
  return [
    'treasury_movement_posted',
    'treasury_transfer_completed',
    'treasury_reconciliation_confirmed',
    'cash_journey_central_posted',
  ].includes(operation)
    ? operation
    : null;
}
