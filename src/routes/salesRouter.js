import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware, branchContextMiddleware } from '../middleware/auth.js';
import { invalidateFinancialCaches } from '../utils/financialCache.js';
import { cashContextMiddleware } from '../middleware/cashContext.js';
import { createSale } from '../services/saleService.js';
import { notifyReceivableCreated } from '../services/receivableService.js';
import { getClient } from '../config/database.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import {
  appendSalesScopeConditions,
  resolveSalesReadScope,
} from '../utils/salesReadScope.js';
import { appendBranchCondition, resolveBranchScope } from '../utils/branchScope.js';
import { emitRealtimeOperation } from '../socket.js';
import { createInboxNotification } from '../services/inboxService.js';

const router = express.Router();

const getBranchId = (req) => {
  const branchId = Number(req.branchId || req.user?.branchId);
  return Number.isSafeInteger(branchId) && branchId > 0 ? branchId : null;
};

const getEmissionPointId = async (schema, branchId, requestedEmissionPointId) => {
  if (requestedEmissionPointId !== undefined && requestedEmissionPointId !== null) {
    const emissionPointId = Number(requestedEmissionPointId);
    if (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0) {
      const error = new Error('Invalid emission point');
      error.statusCode = 400;
      throw error;
    }

    const { rows } = await query(
      `SELECT id
       FROM "${schema}".emission_points
       WHERE id = $1
         AND branch_id = $2
         AND active = TRUE
       LIMIT 1`,
      [emissionPointId, branchId]
    );

    if (rows.length === 0) {
      const error = new Error('Emission point not found in selected branch');
      error.statusCode = 403;
      throw error;
    }
    return emissionPointId;
  }

  const { rows } = await query(
    `SELECT id
     FROM "${schema}".emission_points
     WHERE branch_id = $1
       AND active = TRUE
     ORDER BY is_default DESC, id ASC
     LIMIT 1`,
    [branchId]
  );

  if (rows.length === 0) {
    const error = new Error('Selected branch has no active emission point');
    error.statusCode = 400;
    throw error;
  }
  return rows[0].id;
};

// Lista todas las ventas pagadas
router.get('/', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const conditions = ["o.status = 'paid'"];
    const params = [];
    const branchCondition = appendBranchCondition('o', branchScope, params);
    if (branchCondition) conditions.push(branchCondition);

    const result = await query(
      `SELECT o.*
       FROM "${schema}".pos_orders o
       WHERE ${conditions.join(' AND ')}
       ORDER BY o.created_at DESC`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Crear nueva venta pagada
router.post('/', authMiddleware, cashContextMiddleware,
  requireFeatureAction('pos.sales', 'create'),
  async (req, res) => {
  const schema = await getSchemaName(req);
  const branchId = getBranchId(req);
  if (!branchId) return res.status(403).json({ error: 'Branch context required' });

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const result = await createSale({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      branchId,
      emissionPointId: req.emissionPointId || req.user?.emissionPointId,
      userId: req.user?.userId || req.user?.id,
      cashSessionId: req.cashSessionId,
      customerId: req.body.customer_id,
      customerName: req.body.customer_name,
      orderType: req.body.order_type || 'dine_in',
      orderNumber: req.body.order_number,
      items: req.body.items,
      payments: req.body.payments,
      paymentMethod: req.body.payment_method,
      amountPaid: req.body.amount_paid,
      dueDate: req.body.due_date,
      paymentTermDays: req.body.payment_term_days,
      referenceNumber: req.body.reference_number,
      notes: req.body.notes,
      discountId: req.body.discount_id,
      discountAmount: req.body.discount_amount,
      idempotencyKey: req.get('Idempotency-Key'),
      client
    });
    if (!result.idempotent) {
      await createInboxNotification({
        client,
        businessId: req.businessId || req.user?.businessId,
        schemaName: schema,
        notification: {
          type: 'SALE_COMPLETED',
          category: 'OPERATIONAL',
          severity: 'SUCCESS',
          audience: { type: 'ROLE' },
          title: 'Venta completada',
          message: `Se registró la venta ${result.order.order_number}.`,
          details: {
            orderId: result.order.id,
            orderNumber: result.order.order_number,
            total: Number(result.total),
          },
          actionUrl: '/app/pos/pos.sales',
          createdBy: req.user?.userId || req.user?.id || null,
          idempotencyKey: `sale:${result.order.id}:completed`,
        },
      });
    }
    await client.query('COMMIT');
    if (!result.idempotent && result.receivable) {
      await notifyReceivableCreated({
        schemaName: schema,
        receivable: result.receivable,
        fallbackEmail: req.body.customer_email
      });
    }
    await invalidateFinancialCaches(req.businessId);
    emitRealtimeOperation({
      businessId: req.businessId || req.user?.businessId,
      branchId,
      emissionPointId: req.emissionPointId || req.user?.emissionPointId,
      operation: 'sale',
      action: 'created',
      context: { orderId: result.order.id }
    });
    res.status(201).json({
      id: result.order.id,
      order_number: result.order.order_number,
      items: result.order.items,
      total: result.total,
      payments: result.payments,
      creditAmount: result.creditAmount,
      receivable: result.receivable,
      idempotent: result.idempotent
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(error.status || error.statusCode || 500).json({ error: error.message });
  } finally {
    client.release();
  }
});

// Ventas de hoy para el dashboard
router.get('/today', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) return res.json({ tickets_count: 0, total_cobrado: 0 });

    const { date } = req.query;
    const targetDate = date || new Date().toISOString().split('T')[0];
    const conditions = [
      "o.status = 'paid'",
      "p.status = 'completed'",
      "DATE(o.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Guayaquil') = $1",
    ];
    const params = [targetDate];
    appendSalesScopeConditions(scope, 'o', conditions, params);

    const result = await query(
      `SELECT
         COUNT(DISTINCT o.id)::INT                                                       AS tickets_count,
         COALESCE(SUM(CASE WHEN p.amount::text != 'NaN' THEN p.amount ELSE 0 END), 0)   AS total_cobrado
       FROM "${schema}".pos_orders o
       JOIN "${schema}".pos_payments p ON p.order_id = o.id
       WHERE ${conditions.join(' AND ')}`,
      params
    );

    res.json(result.rows[0] || { tickets_count: 0, total_cobrado: 0 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Gráfico: ventas por día (solo pagadas)
router.get('/by-day', authMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  if (!schema) return res.status(400).json({ error: 'Business context required' });
  const scope = await resolveSalesReadScope(req, schema);
  if (!scope.allowed) return res.json([]);
  const conditions = ["o.status = 'paid'"];
  const params = [];
  appendSalesScopeConditions(scope, 'o', conditions, params);

  const result = await query(
    `SELECT to_char(o.created_at, 'Dy') AS day, SUM(o.total)::float AS total
     FROM "${schema}".pos_orders o
     WHERE ${conditions.join(' AND ')}
     GROUP BY day
     ORDER BY MIN(o.created_at)`,
    params
  );
  res.json(result.rows);
});

// Detalle por ID
router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );

    const { id } = req.params;
    const conditions = ['o.id = $1'];
    const params = [id];
    const branchCondition = appendBranchCondition('o', branchScope, params);
    if (branchCondition) conditions.push(branchCondition);
    const result = await query(
      `SELECT o.*
       FROM "${schema}".pos_orders o
       WHERE ${conditions.join(' AND ')}`,
      params
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Venta no encontrada' });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

// Actualizar venta
router.put('/:id', authMiddleware, branchContextMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const branchId = getBranchId(req);
  if (!branchId) return res.status(403).json({ error: 'Branch context required' });

  const { id } = req.params;
  const {
    subtotal, tax_rate, tax_amount, total, notes, mesa_numero
  } = req.body;
  await query(
    `UPDATE "${schema}".pos_orders
     SET subtotal=$1, tax_rate=$2, tax_amount=$3, total=$4, notes=$5, mesa_numero=$6, updated_at=NOW()
     WHERE id=$7
       AND branch_id=$8`,
    [subtotal, tax_rate, tax_amount, total, notes, mesa_numero, id, branchId]
  );
  await invalidateFinancialCaches(req.businessId);
  res.json({ success: true });
});

// Borrado lógico (cancelled)
router.delete('/:id', authMiddleware, branchContextMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const branchId = getBranchId(req);
  if (!branchId) return res.status(403).json({ error: 'Branch context required' });

  const { id } = req.params;
  await query(
    `UPDATE "${schema}".pos_orders
     SET status='cancelled', updated_at=NOW()
     WHERE id=$1
       AND branch_id=$2`,
    [id, branchId]
  );
  await invalidateFinancialCaches(req.businessId);
  res.json({ success: true });
});

export default router;