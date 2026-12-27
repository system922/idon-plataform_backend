import express from 'express';
import { query as dbQuery } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { emitToBusiness, emitRealtimeOperation } from '../socket.js';
import { getReceivableDashboardMetrics } from '../services/receivableDashboardMetrics.js';
import { cashContextMiddleware } from '../middleware/cashContext.js';
import { createSale, emitCreditInvoiceForSale } from '../services/saleService.js';
import { notifyReceivableCreated } from '../services/receivableService.js';
import { emitInvoice } from '../services/einvoicingService.js';
import { requireAnyFeatureAction, requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { getDashboardCashSession } from '../services/dashboardCashSession.js';
import { hasBusinessWideSalesAccess } from '../utils/salesReadScope.js';

const router = express.Router();
const DASHBOARD_TIME_ZONE = 'America/Guayaquil';

function dashboardFilterError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseDashboardId(value, label) {
  if (value == null || value === '' || value === 'all') return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw dashboardFilterError(400, `Filtro de ${label} inválido`);
  }
  return id;
}

function parseDashboardDate(value, label) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw dashboardFilterError(400, `Fecha ${label} inválida`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw dashboardFilterError(400, `Fecha ${label} inválida`);
  }
  return value;
}

function appendDashboardDateRange(
  conditions,
  params,
  column,
  dateFrom,
  dateTo,
  { dateColumn = false } = {}
) {
  if (dateFrom) {
    params.push(dateFrom);
    conditions.push(dateColumn
      ? `${column} >= $${params.length}::date`
      : `${column} >= ($${params.length}::date::timestamp AT TIME ZONE '${DASHBOARD_TIME_ZONE}')`);
  }
  if (dateTo) {
    params.push(dateTo);
    conditions.push(dateColumn
      ? `${column} <= $${params.length}::date`
      : `${column} < (($${params.length}::date + 1)::timestamp AT TIME ZONE '${DASHBOARD_TIME_ZONE}')`);
  }
}

function appendDashboardBranchPointScope(
  conditions,
  params,
  branchId,
  emissionPointId,
  { branchColumn, emissionPointColumn }
) {
  if (branchId != null) {
    params.push(branchId);
    conditions.push(`${branchColumn} = $${params.length}`);
  }
  if (emissionPointId != null) {
    params.push(emissionPointId);
    conditions.push(`${emissionPointColumn} = $${params.length}`);
  }
}

async function loadBusinessWideRetailStats({
  schema,
  today,
  branchId,
  emissionPointId,
  dateFrom,
  dateTo,
}) {
  const relationColumns = await dbQuery(
    `SELECT
       EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'expenses'
           AND column_name = 'emission_point_id'
       ) AS has_expense_emission_point,
       EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'expenses'
       ) AS has_expenses,
       EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'receivable_payments'
       ) AS has_receivable_payments`,
    [schema]
  );
  const relations = relationColumns.rows[0] || {};
  if (emissionPointId != null && relations.has_expense_emission_point !== true) {
    throw dashboardFilterError(
      409,
      'El filtro de punto de emisión requiere actualizar el esquema de gastos'
    );
  }

  const orderConditions = [];
  const orderParams = [];
  appendDashboardBranchPointScope(
    orderConditions,
    orderParams,
    branchId,
    emissionPointId,
    { branchColumn: 'po.branch_id', emissionPointColumn: 'po.emission_point_id' }
  );
  appendDashboardDateRange(
    orderConditions,
    orderParams,
    'po.created_at',
    dateFrom,
    dateTo
  );
  const ordersRes = await dbQuery(`
    SELECT COUNT(*)::int AS transacciones,
           COALESCE(SUM(po.total), 0)::numeric AS total_ventas,
           COALESCE(AVG(po.total), 0)::numeric AS ticket_promedio
    FROM "${schema}".pos_orders po
    ${orderConditions.length ? `WHERE ${orderConditions.join(' AND ')}` : ''}
  `, orderParams);

  const receivables = await getReceivableDashboardMetrics(schema, today, {
    branchId,
    emissionPointId,
    dateFrom,
    dateTo,
  });

  const paymentConditions = ["pp.status = 'completed'", "po.status <> 'draft'"];
  const paymentParams = [];
  appendDashboardBranchPointScope(
    paymentConditions,
    paymentParams,
    branchId,
    emissionPointId,
    { branchColumn: 'po.branch_id', emissionPointColumn: 'po.emission_point_id' }
  );
  appendDashboardDateRange(
    paymentConditions,
    paymentParams,
    'pp.paid_at',
    dateFrom,
    dateTo
  );
  const normalizePaymentMethod = column => `CASE
    WHEN LOWER(COALESCE(${column}, '')) IN ('cash', 'efectivo', '') THEN 'cash'
    WHEN LOWER(${column}) IN ('transfer', 'transferencia', 'banco', 'banca',
      'transferencia bancaria', 'transferencia electronica') THEN 'transfer'
    WHEN LOWER(${column}) IN ('card', 'tarjeta', 'credit', 'debit', 'credito',
      'debito', 'tarjeta de credito', 'tarjeta de debito') THEN 'card'
    ELSE LOWER(${column})
  END`;
  const paymentMethodSql = normalizePaymentMethod('pp.payment_method');
  const paymentRes = await dbQuery(`
    SELECT ${paymentMethodSql} AS payment_method,
           COUNT(*)::int AS cantidad,
           COALESCE(SUM(pp.amount), 0)::numeric AS monto
    FROM "${schema}".pos_payments pp
    JOIN "${schema}".pos_orders po ON pp.order_id = po.id
    WHERE ${paymentConditions.join(' AND ')}
    GROUP BY ${paymentMethodSql}
    ORDER BY monto DESC
  `, paymentParams);

  let receivablePaymentRes = { rows: [] };
  if (receivables.has_receivables_table && relations.has_receivable_payments === true) {
    const receivablePaymentConditions = [];
    const receivablePaymentParams = [];
    appendDashboardBranchPointScope(
      receivablePaymentConditions,
      receivablePaymentParams,
      branchId,
      emissionPointId,
      { branchColumn: 'ar.branch_id', emissionPointColumn: 'ar.emission_point_id' }
    );
    appendDashboardDateRange(
      receivablePaymentConditions,
      receivablePaymentParams,
      'rp.paid_at',
      dateFrom,
      dateTo
    );
    const receivablePaymentMethodSql = normalizePaymentMethod('rp.payment_method');
    receivablePaymentRes = await dbQuery(`
      SELECT ${receivablePaymentMethodSql} AS payment_method,
             COUNT(*)::int AS cantidad,
             COALESCE(SUM(rp.amount), 0)::numeric AS monto
      FROM "${schema}".receivable_payments rp
      JOIN "${schema}".accounts_receivable ar ON ar.id = rp.receivable_id
      ${receivablePaymentConditions.length
        ? `WHERE ${receivablePaymentConditions.join(' AND ')}`
        : ''}
      GROUP BY ${receivablePaymentMethodSql}
    `, receivablePaymentParams);
  }

  const paymentMap = new Map();
  for (const payment of [...paymentRes.rows, ...receivablePaymentRes.rows]) {
    const method = payment.payment_method || 'cash';
    const current = paymentMap.get(method) || { method, cantidad: 0, monto: 0 };
    current.cantidad += Number(payment.cantidad) || 0;
    current.monto += Number(payment.monto) || 0;
    paymentMap.set(method, current);
  }
  const paymentRows = [...paymentMap.values()].sort((a, b) => b.monto - a.monto);
  const collectedTotal = paymentRows.reduce((total, payment) => total + payment.monto, 0);

  let expensesTotal = 0;
  if (relations.has_expenses === true) {
    const expenseConditions = [];
    const expenseParams = [];
    appendDashboardBranchPointScope(
      expenseConditions,
      expenseParams,
      branchId,
      emissionPointId,
      {
        branchColumn: 'e.branch_id',
        emissionPointColumn: 'e.emission_point_id',
      }
    );
    appendDashboardDateRange(
      expenseConditions,
      expenseParams,
      'e.date',
      dateFrom,
      dateTo,
      { dateColumn: true }
    );
    const expenseRes = await dbQuery(`
      SELECT COALESCE(SUM(e.amount), 0)::numeric AS total
      FROM "${schema}".expenses e
      ${expenseConditions.length ? `WHERE ${expenseConditions.join(' AND ')}` : ''}
    `, expenseParams);
    expensesTotal = Number(expenseRes.rows[0]?.total) || 0;
  }

  const productConditions = [];
  const productParams = [];
  appendDashboardBranchPointScope(
    productConditions,
    productParams,
    branchId,
    emissionPointId,
    { branchColumn: 'po.branch_id', emissionPointColumn: 'po.emission_point_id' }
  );
  appendDashboardDateRange(
    productConditions,
    productParams,
    'po.created_at',
    dateFrom,
    dateTo
  );
  const topProductsRes = await dbQuery(`
    SELECT oi.product_name,
           SUM(oi.quantity)::int AS cantidad,
           SUM(oi.line_total)::numeric AS total
    FROM "${schema}".pos_order_items oi
    JOIN "${schema}".pos_orders po ON oi.order_id = po.id
    ${productConditions.length ? `WHERE ${productConditions.join(' AND ')}` : ''}
    GROUP BY oi.product_name
    ORDER BY cantidad DESC
    LIMIT 5
  `, productParams);

  const byHourConditions = [];
  const byHourParams = [];
  appendDashboardBranchPointScope(
    byHourConditions,
    byHourParams,
    branchId,
    emissionPointId,
    { branchColumn: 'po.branch_id', emissionPointColumn: 'po.emission_point_id' }
  );
  appendDashboardDateRange(
    byHourConditions,
    byHourParams,
    'po.created_at',
    dateFrom,
    dateTo
  );
  const byHourRes = await dbQuery(`
    SELECT EXTRACT(HOUR FROM po.created_at AT TIME ZONE '${DASHBOARD_TIME_ZONE}')::int AS hora,
           COUNT(*)::int AS transacciones,
           SUM(po.total)::numeric AS total
    FROM "${schema}".pos_orders po
    ${byHourConditions.length ? `WHERE ${byHourConditions.join(' AND ')}` : ''}
    GROUP BY hora
    ORDER BY hora ASC
  `, byHourParams);

  const summary = ordersRes.rows[0] || {};
  return {
    transacciones: Number(summary.transacciones) || 0,
    total_ventas: Number(summary.total_ventas) || 0,
    ticket_promedio: Number(summary.ticket_promedio) || 0,
    ventas_cobradas: collectedTotal,
    gastos_del_dia: expensesTotal,
    saldo_cuentas_por_cobrar: receivables.receivable_balance,
    cuentas_por_cobrar: receivables.receivable_count,
    credito_generado_hoy: receivables.credit_sales_today,
    pagos: paymentRows,
    top_productos: topProductsRes.rows.map(row => ({
      name: row.product_name,
      cantidad: row.cantidad,
      total: Number(row.total) || 0,
    })),
    por_hora: byHourRes.rows.map(row => ({
      hora: row.hora,
      label: `${String(row.hora).padStart(2, '0')}:00`,
      transacciones: row.transacciones,
      total: Number(row.total) || 0,
    })),
  };
}

/**
 * POST /api/retail/orders
 * Crea una venta de POS Retail: orden + items + pago en una sola transacción.
 * NO emite new_order (sin impresión de cocina/comanda).
 * Retorna { id, order_number, items } plano para uso inmediato en facturación.
 */
router.post('/orders', authMiddleware, cashContextMiddleware,
  requireAnyFeatureAction(['pos.retail', 'pos.sales', 'pos.general'], 'create'),
  async (req, res) => {
  let client;
  try {
    const schema = await getSchemaName(req);

    if (!schema) {
      return res.status(400).json({
        error: 'Business context required'
      });
    }

    const result = await createSale({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      branchId: req.branchId || req.user?.branchId,
      emissionPointId: req.emissionPointId || req.user?.emissionPointId,
      userId: req.user?.userId || req.user?.id,
      cashSessionId: req.cashSessionId,
      customerId: req.body.cliente_id,
      customerName: req.body.customer_name,
      customerDocumentNumber: req.body.customer_document_number,
      customerEmail: req.body.customer_email,
      orderType: req.body.order_type || 'takeout',
      orderNumber: req.body.order_number,
      items: req.body.items,
      payments: req.body.payments,
      paymentMethod: req.body.payment_method,
      amountPaid: req.body.amount_paid,
      dueDate: req.body.due_date,
      paymentTermDays: req.body.payment_term_days,
      referenceNumber: req.body.reference_number,
      notes: req.body.notas,
      discountId: req.body.discount_id,
      discountAmount: req.body.discount_amount,
      idempotencyKey: req.get('Idempotency-Key'),
      deferInvoice: true
    });
    if (!result.idempotent && result.receivable) {
      await notifyReceivableCreated({
        schemaName: schema,
        receivable: result.receivable,
        fallbackEmail: req.body.customer_email
      });
    }
    const invoicePayload = req.body.invoice_payload;
    const hasInvoicePayload = invoicePayload &&
      typeof invoicePayload === 'object' &&
      Array.isArray(invoicePayload.items) &&
      invoicePayload.items.length > 0;
    const hasCreditSaleItems = result.creditAmount > 0 &&
      Array.isArray(req.body.items) &&
      req.body.items.length > 0;
    const shouldEmitInvoice = hasCreditSaleItems || hasInvoicePayload;
    res.status(201).json({
      id: result.order.id,
      order_number: result.order.order_number,
      items: result.order.items || [],
      total: result.total,
      payments: result.payments,
      creditAmount: result.creditAmount,
      receivable: result.receivable,
      invoice: shouldEmitInvoice ? { status: 'pendiente' } : result.invoice,
      invoice_pending: shouldEmitInvoice,
      invoiceError: result.invoiceError,
      idempotent: result.idempotent
    });

    if (shouldEmitInvoice) {
      const invoiceItems = (req.body.items || []).map(item => ({
        code: item.code || 'PROD',
        productName: item.product_name,
        quantity: item.quantity,
        unitPrice: item.unit_price ?? item.selling_price,
        taxRate: item.tax_rate,
        ivaAmount: item.iva_amount,
        lineTotal: item.line_total,
      }));
      setImmediate(async () => {
        try {
          if (result.creditAmount > 0) {
            await emitCreditInvoiceForSale({
              schemaName: schema,
              orderId: result.order.id,
              customerDocumentNumber: req.body.customer_document_number,
              customerName: req.body.customer_name,
              customerEmail: req.body.customer_email,
              items: invoiceItems,
              subtotal: result.subtotal,
              taxAmount: result.taxAmount,
              total: result.total,
              discountAmount: req.body.discount_amount,
              paymentTermDays: req.body.payment_term_days,
              authenticatedBranchId: result.order.branch_id,
              authenticatedUserId: req.user?.userId || req.user?.id,
            });
          } else {
            await emitInvoice(schema, {
              ...invoicePayload,
              order_id: result.order.id,
              authenticated_branch_id: result.order.branch_id,
              authenticated_user_id: req.user?.userId || req.user?.id,
            });
          }
        } catch (error) {
          console.error('[Retail] Error preparando factura en segundo plano:', error);
        }
      });
    }
    return;

    const {
      numero_mesa,
      cliente_id,
      items = [],
      notas = '',
      order_type = 'takeout',
      order_number: customOrderNumber,

      // Compatibilidad con tu frontend actual
      customer_document_number,
      customer_name,

      // Descuento
      discount_id,
      discount_amount = 0,

      // Pagos
      payment_method = 'cash',
      payments = [],
      amount_paid,
      reference_number,
    } = req.body;

    if (!items.length) {
      return res.status(400).json({
        error: 'La venta debe tener al menos un ítem'
      });
    }

    await client.query('BEGIN');

    // ============================================================
    // NUMERACIÓN DIARIA
    // ============================================================

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".daily_order_counter (
        id SERIAL PRIMARY KEY,
        order_date DATE NOT NULL UNIQUE,
        last_number INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT (
          CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil'
        ),
        updated_at TIMESTAMP DEFAULT (
          CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil'
        )
      )
    `);

    const counterResult = await client.query(
      `SELECT ${schema}.get_next_order_number() AS next_number`
    );

    const dailyNumber = counterResult.rows[0].next_number;

    const datePrefix = new Date()
      .toLocaleDateString('en-CA', {
        timeZone: 'America/Guayaquil'
      })
      .replace(/-/g, '')
      .slice(2);

    const orderNumber =
      customOrderNumber ||
      `${datePrefix}-${String(dailyNumber).padStart(3, '0')}`;

    // ============================================================
    // OBTENER CLIENTE
    // Misma lógica que /orders
    // ============================================================

    let customerName = customer_name || 'CONSUMIDOR FINAL';

    if (cliente_id) {
      const customerRes = await client.query(
        `SELECT name
           FROM "${schema}".customers
          WHERE id = $1
          LIMIT 1`,
        [cliente_id]
      );

      customerName =
        customerRes.rows[0]?.name ||
        customer_name ||
        'CONSUMIDOR FINAL';
    }

    // ============================================================
    // CALCULAR TOTALES DESDE LOS ÍTEMS
    // Misma lógica que /orders
    // ============================================================

    let calculatedSubtotal = 0;
    let calculatedTax = 0;
    let calculatedTotal = 0;

    for (const item of items) {
      const unitPrice = Number(item.unit_price) || 0;
      const quantity = Number(item.quantity) || 1;
      const ivaAmount = Number(item.iva_amount) || 0;

      const lineTotal =
        Number(item.line_total) ||
        (unitPrice * quantity + ivaAmount);

      calculatedSubtotal += unitPrice * quantity;
      calculatedTax += ivaAmount;
      calculatedTotal += lineTotal;
    }

    // ============================================================
    // INSERTAR ORDEN
    // Misma estructura que /orders
    //
    // Se mantiene:
    // - status = paid
    // - printed = TRUE
    // porque retail no pasa por cocina.
    // ============================================================

    const insertRes = await client.query(
      `INSERT INTO "${schema}".pos_orders
         (
           order_number,
           order_type,
           status,
           customer_id,
           customer_name,
           mesa_numero,
           subtotal,
           tax_amount,
           total,
           discount_id,
           discount_amount,
           printed,
           notes
         )
       VALUES
         (
           $1,
           $2,
           'paid',
           $3,
           $4,
           $5,
           $6,
           $7,
           $8,
           $9,
           $10,
           TRUE,
           $11
         )
       RETURNING *`,
      [
        orderNumber,
        order_type,
        cliente_id || null,
        customerName,
        numero_mesa
          ? parseInt(numero_mesa, 10)
          : null,
        calculatedSubtotal,
        calculatedTax,
        calculatedTotal,
        discount_id || null,
        Number(discount_amount) || 0,
        notas,
      ]
    );

    const order = insertRes.rows[0];

    // ============================================================
    // INSERTAR ITEMS
    // Misma lógica que /orders
    // ============================================================

    const insertedItems = [];

    for (const item of items) {
      const unitPrice = Number(item.unit_price) || 0;
      const quantity = Number(item.quantity) || 1;
      const ivaAmount = Number(item.iva_amount) || 0;
      const taxRate = Number(item.tax_rate) || 0;

      const lineTotal =
        Number(item.line_total) ||
        (unitPrice * quantity + ivaAmount);

      const productName =
        item.product_name || 'Producto';

      const itemNotes =
        item.notes || null;

      const itemRes = await client.query(
        `INSERT INTO "${schema}".pos_order_items
           (
             order_id,
             product_id,
             product_name,
             code,
             quantity,
             unit_price,
             tax_rate,
             iva_amount,
             line_total,
             notes
           )
         VALUES
           ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          order.id,
          item.product_id,
          productName,
          item.code || '',
          quantity,
          unitPrice,
          taxRate,
          ivaAmount,
          lineTotal,
          itemNotes,
        ]
      );

      insertedItems.push(itemRes.rows[0]);
    }

    // ============================================================
    // CREAR TABLA DE PAGOS SI NO EXISTE
    // ============================================================

    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".pos_payments (
        id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id         UUID NOT NULL
          REFERENCES "${schema}".pos_orders(id)
          ON DELETE RESTRICT,
        payment_method   VARCHAR(50) NOT NULL DEFAULT 'cash',
        amount           NUMERIC(12,2) NOT NULL,
        reference_number VARCHAR(100),
        status           VARCHAR(50) NOT NULL DEFAULT 'pending',
        paid_at          TIMESTAMP,
        created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // ============================================================
    // REGISTRAR PAGOS
    // ============================================================

    const insertPayment = (method, amount, ref = null) =>
      client.query(
        `INSERT INTO "${schema}".pos_payments
           (
             order_id,
             payment_method,
             amount,
             reference_number,
             status,
             paid_at
           )
         VALUES
           ($1, $2, $3, $4, 'completed', NOW())`,
        [
          order.id,
          method,
          parseFloat(amount) || 0,
          ref
        ]
      );

    if (payments.length > 0) {
      for (const p of payments) {
        if ((parseFloat(p.amount) || 0) > 0) {
          await insertPayment(
            p.method || 'cash',
            p.amount,
            p.reference_number || null
          );
        }
      }
    } else {
      await insertPayment(
        payment_method,
        amount_paid ?? calculatedTotal,
        reference_number || null
      );
    }

    // ============================================================
    // COMMIT
    // ============================================================

    await client.query('COMMIT');

    // ============================================================
    // NOTIFICACIÓN
    // Se mantiene como tu retail actual:
    // NO dispara new_order para cocina.
    // ============================================================

    const businessId = req.user?.businessId;

    if (businessId) {
      emitRealtimeOperation({
        businessId,
        branchId: req.branchId || req.user?.branchId,
        emissionPointId: req.emissionPointId || req.user?.emissionPointId,
        operation: 'sale',
        action: 'created',
        context: { orderId: order.id }
      });
      emitToBusiness(
        businessId,
        'data_changed',
        {
          entity: 'orders',
          action: 'created'
        }
      );
    }

    // ============================================================
    // RESPUESTA
    // ============================================================

    return res.status(201).json({
      id: order.id,
      order_number: order.order_number,
      items: insertedItems,
    });

  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});

    console.error(
      'Error en POST /retail/orders:',
      err
    );

    if (err.code === '23505') {
      return res.status(409).json({
        error:
          'Conflicto al generar número de orden. Reintente.',
        retry: true
      });
    }

    return res.status(err.status || 500).json({
      error: err.message
    });

  } finally {
    if (client) client.release();
  }
});

/**
 * GET /api/retail/stats
 * Estadísticas generales para administradores y dueños, delimitadas por filtros.
 */
router.get('/stats', async (req, res, next) => {
  if (!hasBusinessWideSalesAccess(req.user)) return next();

  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const tz = DASHBOARD_TIME_ZONE;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
    const selectedPeriod = req.query.period == null ? 'day' : String(req.query.period);
    const supportedPeriods = new Set([
      'all', 'day', 'week', 'month', 'quarter', 'year', 'custom'
    ]);
    if (!supportedPeriods.has(selectedPeriod)) {
      return res.status(400).json({ error: 'Filtro de período inválido' });
    }

    let dateFrom = parseDashboardDate(req.query.date_from, 'inicial');
    let dateTo = parseDashboardDate(req.query.date_to, 'final');
    if (selectedPeriod === 'all') {
      dateFrom = null;
      dateTo = null;
    } else if (selectedPeriod === 'custom' && (!dateFrom || !dateTo)) {
      return res.status(400).json({
        error: 'El período personalizado requiere fecha inicial y final'
      });
    } else if (!dateFrom && !dateTo) {
      dateFrom = today;
      dateTo = today;
    }
    if (dateFrom && dateTo && dateFrom > dateTo) {
      return res.status(400).json({
        error: 'La fecha inicial no puede ser posterior a la fecha final'
      });
    }

    const branchId = parseDashboardId(req.query.branch_id, 'sucursal');
    const emissionPointId = parseDashboardId(
      req.query.emission_point_id,
      'punto de emisión'
    );
    const { rows: branches } = await dbQuery(
      `SELECT id, code, name
       FROM "${schema}".branches
       WHERE active = TRUE
       ORDER BY name, id`
    );
    if (branchId != null && !branches.some(branch => Number(branch.id) === branchId)) {
      return res.status(404).json({ error: 'Sucursal no encontrada o inactiva' });
    }

    const pointParams = [];
    const pointConditions = ['ep.active = TRUE', 'b.active = TRUE'];
    if (branchId != null) {
      pointParams.push(branchId);
      pointConditions.push(`ep.branch_id = $${pointParams.length}`);
    }
    const { rows: emissionPoints } = await dbQuery(
      `SELECT ep.id, ep.branch_id, ep.code, ep.description AS name
       FROM "${schema}".emission_points ep
       JOIN "${schema}".branches b ON b.id = ep.branch_id
       WHERE ${pointConditions.join(' AND ')}
       ORDER BY b.name, ep.code`,
      pointParams
    );
    if (emissionPointId != null &&
        !emissionPoints.some(point => Number(point.id) === emissionPointId)) {
      return res.status(404).json({
        error: 'Punto de emisión no encontrado para la sucursal seleccionada'
      });
    }

    const stats = await loadBusinessWideRetailStats({
      schema,
      today,
      branchId,
      emissionPointId,
      dateFrom,
      dateTo,
    });

    return res.json({
      ok: true,
      data: {
        ...stats,
        business_wide: true,
        sesion_caja: null,
        filtros: {
          sucursales: branches,
          puntos_emision: emissionPoints,
          aplicados: {
            sucursal_id: branchId,
            punto_emision_id: emissionPointId,
            periodo: selectedPeriod,
            fecha_desde: dateFrom,
            fecha_hasta: dateTo,
          },
        },
      },
    });
  } catch (error) {
    console.error('Error en GET /retail/stats para acceso general:', error);
    return res.status(error.status || 500).json({ error: error.message });
  }
});

router.get('/stats', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const tz = 'America/Guayaquil';
    const today = new Date().toLocaleDateString('en-CA', { timeZone: tz });
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Authenticated user required' });
    }

    const cashSession = await getDashboardCashSession(schema, userId, today);
    if (!cashSession) {
      return res.json({
        ok: true,
        data: {
          transacciones: 0,
          total_ventas: 0,
          ticket_promedio: 0,
          ventas_cobradas: 0,
          gastos_del_dia: 0,
          saldo_cuentas_por_cobrar: 0,
          cuentas_por_cobrar: 0,
          credito_generado_hoy: 0,
          pagos: [],
          top_productos: [],
          por_hora: [],
          sesion_caja: null,
        },
      });
    }

    const relationColumns = await dbQuery(
      `SELECT
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'session_id'
         ) AS has_order_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'created_by'
         ) AS has_order_creator,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_payments' AND column_name = 'session_id'
         ) AS has_payment_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'receivable_payments' AND column_name = 'session_id'
         ) AS has_receivable_payment_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'receivable_payments' AND column_name = 'user_id'
         ) AS has_receivable_payment_user,
         EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = 'receivable_payments'
         ) AS has_receivable_payments,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'expenses' AND column_name = 'cash_session_id'
         ) AS has_expense_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'expenses' AND column_name = 'emission_point_id'
         ) AS has_expense_emission_point,
         EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = 'expenses'
         ) AS has_expenses`,
      [schema]
    );
    const relations = relationColumns.rows[0] || {};
    const sessionId = cashSession.id;
    const branchId = cashSession.branch_id;
    const emissionPointId = cashSession.emission_point_id;
    const openedAt = cashSession.opened_at;
    const closedAt = cashSession.closed_at;

    const buildOrderScope = alias => {
      const conditions = [
        `${alias}.branch_id = $1`,
        `${alias}.emission_point_id = $2`,
        `${alias}.created_at >= $3`,
      ];
      const params = [branchId, emissionPointId, openedAt];
      if (closedAt) {
        params.push(closedAt);
        conditions.push(`${alias}.created_at <= $${params.length}`);
      }
      if (relations.has_order_session === true) {
        params.push(sessionId);
        conditions.push(`${alias}.session_id = $${params.length}`);
      } else if (relations.has_order_creator === true) {
        params.push(userId);
        conditions.push(`${alias}.created_by::text = $${params.length}::text`);
      } else {
        conditions.push('FALSE');
      }
      return { conditions, params };
    };

    const orderScope = buildOrderScope('po');
    const ordersRes = await dbQuery(`
      SELECT COUNT(*)::int AS transacciones,
             COALESCE(SUM(po.total), 0)::numeric AS total_ventas,
             COALESCE(AVG(po.total), 0)::numeric AS ticket_promedio
      FROM "${schema}".pos_orders po
      WHERE ${orderScope.conditions.join(' AND ')}
    `, orderScope.params);

    const receivables = await getReceivableDashboardMetrics(schema, today, {
      branchId,
      emissionPointId,
      sessionId,
      dateFrom: today,
      dateTo: today,
    });

    const paymentConditions = [
      "pp.status = 'completed'",
      "po.status <> 'draft'",
      'po.branch_id = $1',
      'po.emission_point_id = $2',
      'pp.paid_at >= $3',
    ];
    const paymentParams = [branchId, emissionPointId, openedAt];
    if (closedAt) {
      paymentParams.push(closedAt);
      paymentConditions.push(`pp.paid_at <= $${paymentParams.length}`);
    }
    if (relations.has_payment_session === true) {
      paymentParams.push(sessionId);
      paymentConditions.push(`pp.session_id = $${paymentParams.length}`);
    } else if (relations.has_order_session === true) {
      paymentParams.push(sessionId);
      paymentConditions.push(`po.session_id = $${paymentParams.length}`);
    } else if (relations.has_order_creator === true) {
      paymentParams.push(userId);
      paymentConditions.push(`po.created_by::text = $${paymentParams.length}::text`);
    } else {
      paymentConditions.push('FALSE');
    }

    const normalizePaymentMethod = column => `CASE
      WHEN LOWER(COALESCE(${column}, '')) IN ('cash', 'efectivo', '') THEN 'cash'
      WHEN LOWER(${column}) IN ('transfer', 'transferencia', 'banco', 'banca',
        'transferencia bancaria', 'transferencia electronica') THEN 'transfer'
      WHEN LOWER(${column}) IN ('card', 'tarjeta', 'credit', 'debit', 'credito',
        'debito', 'tarjeta de credito', 'tarjeta de debito') THEN 'card'
      ELSE LOWER(${column})
    END`;
    const paymentMethodSql = normalizePaymentMethod('pp.payment_method');
    const paymentRes = await dbQuery(`
      SELECT ${paymentMethodSql} AS payment_method,
             COUNT(*)::int AS cantidad,
             COALESCE(SUM(pp.amount), 0)::numeric AS monto
      FROM "${schema}".pos_payments pp
      JOIN "${schema}".pos_orders po ON pp.order_id = po.id
      WHERE ${paymentConditions.join(' AND ')}
      GROUP BY ${paymentMethodSql}
      ORDER BY monto DESC
    `, paymentParams);

    let receivablePaymentRes = { rows: [] };
    if (receivables.has_receivables_table && relations.has_receivable_payments === true) {
      const receivablePaymentConditions = [
        'ar.branch_id = $1',
        'ar.emission_point_id = $2',
        'rp.paid_at >= $3',
      ];
      const receivablePaymentParams = [branchId, emissionPointId, openedAt];
      if (closedAt) {
        receivablePaymentParams.push(closedAt);
        receivablePaymentConditions.push(`rp.paid_at <= $${receivablePaymentParams.length}`);
      }
      if (relations.has_receivable_payment_session === true) {
        receivablePaymentParams.push(sessionId);
        receivablePaymentConditions.push(`rp.session_id = $${receivablePaymentParams.length}`);
      } else if (relations.has_receivable_payment_user === true) {
        receivablePaymentParams.push(userId);
        receivablePaymentConditions.push(`rp.user_id::text = $${receivablePaymentParams.length}::text`);
      } else {
        receivablePaymentConditions.push('FALSE');
      }
      const receivablePaymentMethodSql = normalizePaymentMethod('rp.payment_method');
      receivablePaymentRes = await dbQuery(`
        SELECT ${receivablePaymentMethodSql} AS payment_method,
               COUNT(*)::int AS cantidad,
               COALESCE(SUM(rp.amount), 0)::numeric AS monto
        FROM "${schema}".receivable_payments rp
        JOIN "${schema}".accounts_receivable ar ON ar.id = rp.receivable_id
        WHERE ${receivablePaymentConditions.join(' AND ')}
        GROUP BY ${receivablePaymentMethodSql}
      `, receivablePaymentParams);
    }

    const paymentMap = new Map();
    for (const payment of [...paymentRes.rows, ...receivablePaymentRes.rows]) {
      const method = payment.payment_method || 'cash';
      const current = paymentMap.get(method) || { method, cantidad: 0, monto: 0 };
      current.cantidad += Number(payment.cantidad) || 0;
      current.monto += Number(payment.monto) || 0;
      paymentMap.set(method, current);
    }
    const paymentRows = [...paymentMap.values()].sort((a, b) => b.monto - a.monto);
    const collectedTotal = paymentRows.reduce((total, payment) => total + payment.monto, 0);

    let expensesTotal = 0;
    if (relations.has_expenses === true) {
      let expenseRes;
      if (relations.has_expense_session === true) {
        expenseRes = await dbQuery(
          `SELECT COALESCE(SUM(amount), 0)::numeric AS total
           FROM "${schema}".expenses
           WHERE cash_session_id = $1`,
          [sessionId]
        );
      } else {
        const conditions = ['branch_id = $1', 'created_by::text = $2::text', 'date = $3'];
        const params = [branchId, userId, today];
        if (relations.has_expense_emission_point === true) {
          params.push(emissionPointId);
          conditions.push(`emission_point_id = $${params.length}`);
        }
        expenseRes = await dbQuery(
          `SELECT COALESCE(SUM(amount), 0)::numeric AS total
           FROM "${schema}".expenses
           WHERE ${conditions.join(' AND ')}`,
          params
        );
      }
      expensesTotal = Number(expenseRes.rows[0]?.total) || 0;
    }

    const productScope = buildOrderScope('po');
    const topProductsRes = await dbQuery(`
      SELECT oi.product_name,
             SUM(oi.quantity)::int          AS cantidad,
             SUM(oi.line_total)::numeric    AS total
      FROM "${schema}".pos_order_items oi
      JOIN "${schema}".pos_orders po ON oi.order_id = po.id
      WHERE ${productScope.conditions.join(' AND ')}
      GROUP BY oi.product_name
      ORDER BY cantidad DESC
      LIMIT 5
    `, productScope.params);

    const byHourScope = buildOrderScope('po');
    const byHourRes = await dbQuery(`
      SELECT EXTRACT(HOUR FROM po.created_at AT TIME ZONE '${tz}')::int AS hora,
             COUNT(*)::int              AS transacciones,
             SUM(po.total)::numeric     AS total
      FROM "${schema}".pos_orders po
      WHERE ${byHourScope.conditions.join(' AND ')}
      GROUP BY hora
      ORDER BY hora ASC
    `, byHourScope.params);

    const summary = ordersRes.rows[0] || {};

    res.json({
      ok: true,
      data: {
        transacciones: Number(summary.transacciones) || 0,
        total_ventas: Number(summary.total_ventas) || 0,
        ticket_promedio: Number(summary.ticket_promedio) || 0,
        ventas_cobradas: collectedTotal,
        gastos_del_dia: expensesTotal,
        saldo_cuentas_por_cobrar: receivables.receivable_balance,
        cuentas_por_cobrar: receivables.receivable_count,
        credito_generado_hoy: receivables.credit_sales_today,
        pagos: paymentRows,
        top_productos:  topProductsRes.rows.map(r => ({
          name: r.product_name,
          cantidad: r.cantidad,
          total: parseFloat(r.total),
        })),
        por_hora: byHourRes.rows.map(r => ({
          hora: r.hora,
          label: `${String(r.hora).padStart(2, '0')}:00`,
          transacciones: r.transacciones,
          total: parseFloat(r.total),
        })),
        sesion_caja: {
          id: sessionId,
          status: cashSession.status,
          opened_at: cashSession.opened_at,
          closed_at: cashSession.closed_at,
          branch_name: cashSession.branch_name,
          branch_code: cashSession.branch_code,
          emission_point_code: cashSession.emission_point_code,
          cashier_name: cashSession.cashier_name,
        },
      },
    });
  } catch (err) {
    console.error('Error en GET /retail/stats:', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;