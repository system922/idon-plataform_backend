export const PAGE_PERMISSION_CONFIG = Object.freeze({
  'core.settings': { supportedActions: ['read', 'update'], specialActions: [] },
  'core.retail_dashboard': { supportedActions: ['read'], specialActions: [] },
  'core.dashboardactivos_retornables': { supportedActions: ['read'], specialActions: [] },
  'core.dashboard': { supportedActions: ['read'], specialActions: [] },
  'core.users': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Asignar sucursales', operation: 'update' },
    { name: 'Cambiar estado', operation: 'update' },
  ] },
  'core.audit_log': { supportedActions: ['read'], specialActions: [
    { name: 'Exportar', operation: 'read' },
  ] },
  'core.roles': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },

  'pos.cash_register': { supportedActions: ['read', 'update'], specialActions: [
    { name: 'Abrir caja', operation: 'update' },
    { name: 'Cerrar caja', operation: 'update' },
  ] },
  'pos.discounts': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'pos.returns': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'pos.receipt_print': { supportedActions: ['read', 'update'], specialActions: [
    { name: 'Imprimir', operation: 'read' },
    { name: 'Reimprimir', operation: 'read' },
  ] },
  'pos.retail': { supportedActions: ['read', 'create', 'update'], specialActions: [
    { name: 'Cobrar', operation: 'create' },
  ] },
  'pos.general': { supportedActions: ['read', 'create', 'update'], specialActions: [
    { name: 'Aplicar descuento', operation: 'update' },
  ] },
  'pos.sales': { supportedActions: ['read', 'create', 'update'], specialActions: [
    { name: 'Crear venta', operation: 'create' },
  ] },
  'pos.water_pos': { supportedActions: ['read', 'create', 'update'], specialActions: [
    { name: 'Registrar entrega', operation: 'create' },
  ] },

  'inventory.adjustments': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Ajustar inventario', operation: 'update' },
  ] },
  'inventory.categories': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'inventory.products': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Ajustar inventario', operation: 'update' },
    { name: 'Cambiar precio', operation: 'update' },
  ] },
  'inventory.physical': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Contar', operation: 'update' },
  ] },
  'inventory.composite_products': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Producir', operation: 'update' },
    { name: 'Gestionar componentes', operation: 'update' },
    { name: 'Ver composición completa', operation: 'read' },
  ] },
  'inventory.recipes': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Producir', operation: 'update' },
    { name: 'Gestionar ingredientes', operation: 'update' },
  ] },

  'reports.advanced': { supportedActions: ['read'], specialActions: [
    { name: 'Exportar', operation: 'read' },
  ] },
  'reports.products': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'reports.customers': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'reports.profit': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'reports.inventory': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'reports.shifts': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'reports.sales': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'reports.cashiers': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'reports.collaborators': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },

  'treasury.boxes': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Abrir caja', operation: 'update' },
    { name: 'Cerrar caja', operation: 'update' },
  ] },
  'treasury.movements': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'treasury.reconcile_branch': { supportedActions: ['read', 'update'], specialActions: [] },
  'treasury.reconcile_business': { supportedActions: ['read', 'update'], specialActions: [] },

  'accounting.receivable': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Registrar cobro', operation: 'update' },
  ] },
  'accounting.payable': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Registrar pago', operation: 'update' },
  ] },
  'accounting.sri': { supportedActions: ['read', 'update'], specialActions: [
    { name: 'Configurar facturación', operation: 'update' },
  ] },

  'activos_retornables.bonificaciones': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'activos_retornables.configuracion': { supportedActions: ['read', 'update'], specialActions: [] },
  'activos_retornables.clientes': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'activos_retornables.rutas': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },

  'orders.create': { supportedActions: ['read', 'create', 'update'], specialActions: [] },
  'orders.history': { supportedActions: ['read'], specialActions: [
    { name: 'Anular', operation: 'update' },
  ] },
  'kitchen.kds': { supportedActions: ['read', 'update'], specialActions: [
    { name: 'Cambiar estado', operation: 'update' },
  ] },

  'suppliers.manage': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'suppliers.prices': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'suppliers.receiving': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'suppliers.orders': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },

  'purchases.categories': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'purchases.history': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },

  'employees.attendance': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'employees.manage': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Asignar sucursales', operation: 'update' },
  ] },
  'employees.schedules': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'employees.payroll': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Procesar nómina', operation: 'update' },
  ] },
  'employees.leaves': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Aprobar', operation: 'update' },
  ] },

  'crm.analytics': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
  'crm.email': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },
  'crm.customers': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [
    { name: 'Gestionar crédito', operation: 'update' },
    { name: 'Ver historial', operation: 'read' },
  ] },
  'crm.history': { supportedActions: ['read'], specialActions: [] },
  'crm.segments': { supportedActions: ['read', 'create', 'update', 'delete'], specialActions: [] },

  'einvoicing.void': { supportedActions: ['read', 'create', 'update'], specialActions: [
    { name: 'Anular documento', operation: 'update' },
  ] },
  'einvoicing.status': { supportedActions: ['read', 'update'], specialActions: [] },
  'einvoicing.credit_notes': { supportedActions: ['read', 'create', 'update'], specialActions: [] },
  'einvoicing.debit_notes': { supportedActions: ['read', 'create', 'update'], specialActions: [] },
  'einvoicing.remissions': { supportedActions: ['read', 'create', 'update'], specialActions: [] },
  'einvoicing.retentions': { supportedActions: ['read', 'create', 'update'], specialActions: [] },
  'einvoicing.reports': { supportedActions: ['read'], specialActions: [{ name: 'Exportar', operation: 'read' }] },
});

export function getPagePermissionConfig(pageCode) {
  return PAGE_PERMISSION_CONFIG[pageCode] || {
    supportedActions: ['read'],
    specialActions: [],
  };
}
