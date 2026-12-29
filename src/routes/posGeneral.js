// src/routes/posGeneral.js
import express from 'express';
import { randomUUID } from 'node:crypto';
import { getClient, query as dbQuery } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { invalidateFinancialCaches } from '../utils/financialCache.js';
import { emitToBranch, emitRealtimeOperation } from '../socket.js';
import { cashContextMiddleware } from '../middleware/cashContext.js';
import { createSale } from '../services/saleService.js';
import { notifyReceivableCreated } from '../services/receivableService.js';
import { requireAnyFeatureAction } from '../middleware/requireFeatureAction.js';
import {
  appendSalesScopeConditions,
  resolveSalesReadScope,
} from '../utils/salesReadScope.js';

const router = express.Router();

async function ensureOrderMetadata(client, schema) {
  await client.query(`
    ALTER TABLE "${schema}".pos_orders
      ADD COLUMN IF NOT EXISTS collaborator_id UUID REFERENCES "${schema}".employees(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS customer_document_number VARCHAR(20),
      ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255)
  `);
  await client.query(`
    CREATE TABLE IF NOT EXISTS "${schema}".order_collaborators (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id UUID NOT NULL REFERENCES "${schema}".pos_orders(id) ON DELETE CASCADE,
      collaborator_id UUID NOT NULL REFERENCES "${schema}".employees(id) ON DELETE RESTRICT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT uq_order_collaborator UNIQUE (order_id, collaborator_id)
    )
  `);
}

/**
 * GET /api/pos-general/collaborators
 * Lista los colaboradores (employees) activos del tenant para asociarlos a una venta.
 */
router.get('/collaborators', authMiddleware,
  requireAnyFeatureAction(['pos.general', 'pos.sales'], 'create'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });

      const result = await dbQuery(`
        SELECT id, full_name
        FROM "${schema}".employees
        WHERE status IS NULL OR status NOT IN ('inactive', 'terminated')
        ORDER BY full_name ASC NULLS LAST
      `);
      res.json(result.rows);
    } catch (err) {
      console.error('Error en GET /pos-general/collaborators:', err);
      res.status(500).json({ error: err.message });
    }
  }
);

/**
 * GET /api/pos-general/orders/by-number/:orderNumber
 * Obtiene una orden existente, sus productos, cliente y colaborador.
 */
router.get('/orders/by-number/:orderNumber', authMiddleware, async (req, res) => {
  const client = await getClient();
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveSalesReadScope(req, schema);
    if (!scope.allowed) {
      return res.status(404).json({ error: 'No se encontró la orden asociada a esta cuenta por cobrar' });
    }
    await ensureOrderMetadata(client, schema);
    const conditions = ['o.order_number = $1'];
    const params = [req.params.orderNumber];
    appendSalesScopeConditions(scope, 'o', conditions, params);

    const orderResult = await client.query(`
      SELECT o.*,
        COALESCE(o.customer_document_number, c.document_number) AS resolved_customer_document_number,
        COALESCE(o.customer_email, c.email) AS resolved_customer_email,
        COALESCE(o.collaborator_id, oc.collaborator_id) AS resolved_collaborator_id,
        e.full_name AS collaborator_name
      FROM "${schema}".pos_orders o
      LEFT JOIN "${schema}".customers c ON c.id = o.customer_id
      LEFT JOIN LATERAL (
        SELECT collaborator_id
        FROM "${schema}".order_collaborators
        WHERE order_id = o.id
        ORDER BY created_at ASC
        LIMIT 1
      ) oc ON TRUE
      LEFT JOIN "${schema}".employees e
        ON e.id = COALESCE(o.collaborator_id, oc.collaborator_id)
      WHERE ${conditions.join(' AND ')}
      ORDER BY o.created_at DESC
      LIMIT 1
    `, params);

    if (!orderResult.rows.length) {
      return res.status(404).json({ error: 'No se encontró la orden asociada a esta cuenta por cobrar' });
    }

    const order = orderResult.rows[0];
    const itemsResult = await client.query(`
      SELECT id, product_id, product_name, code, quantity, unit_price, tax_rate, iva_amount, line_total
      FROM "${schema}".pos_order_items
      WHERE order_id = $1
      ORDER BY created_at ASC, id ASC
    `, [order.id]);

    return res.json({
      ...order,
      customer_document_number: order.resolved_customer_document_number,
      customer_email: order.resolved_customer_email,
      collaborator_id: order.resolved_collaborator_id,
      items: itemsResult.rows,
    });
  } catch (err) {
    console.error('Error en GET /pos-general/orders/by-number:', err);
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/pos-general/orders
 * Crea una venta asociando colaborador (employees.id) OBLIGATORIO.
 */
router.post('/orders', authMiddleware, cashContextMiddleware,
  requireAnyFeatureAction(['pos.general', 'pos.sales'], 'create'),
  async (req, res) => {
  const client = await getClient();
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const result = await createSale({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      branchId: req.branchId || req.user?.branchId,
      emissionPointId: req.emissionPointId || req.user?.emissionPointId,
      userId: req.user?.userId || req.user?.id,
      cashSessionId: req.cashSessionId,
      customerId: req.body.customer_id,
      customerName: req.body.customer_name,
      customerDocumentNumber: req.body.customer_document_number,
      customerEmail: req.body.customer_email,
      collaboratorId: req.body.collaborator_id,
      orderType: 'takeout',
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
      discountsApplied: req.body.discounts_applied,
      idempotencyKey: req.get('Idempotency-Key')
    });
    if (!result.idempotent && result.receivable) {
      await notifyReceivableCreated({
        schemaName: schema,
        receivable: result.receivable,
        fallbackEmail: req.body.customer_email
      });
    }
    await invalidateFinancialCaches(req.businessId);
    return res.status(201).json({
      id: result.order.id,
      order_number: result.order.order_number,
      items: result.order.items || [],
      subtotal: result.subtotal,
      tax_amount: result.taxAmount,
      total: result.total,
      discount_amount: result.order.discount_amount,
      payments: result.payments,
      creditAmount: result.creditAmount,
      receivable: result.receivable,
      invoice: result.invoice,
      invoiceError: result.invoiceError,
      idempotent: result.idempotent
    });

    const {
      items = [],
      customer_document_number,
      customer_name,
      customer_id,
      customer_email,
      discount_id,
      discount_amount = 0,
      subtotal,
      iva_amount,
      total,
      payment_method = 'cash',
      payments = [],
      amount_paid,
      reference_number,
      collaborator_id,          // employees.id
    } = req.body;

    // ── Validaciones ──
    if (!items.length) {
      return res.status(400).json({ error: 'La venta debe tener al menos un ítem' });
    }
    if (!collaborator_id) {
      return res.status(400).json({ error: 'El colaborador es obligatorio' });
    }

    await client.query('BEGIN');
    await ensureOrderMetadata(client, schema);

    const branchId = Number(req.user?.branchId);
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Una sucursal activa es obligatoria para registrar la venta' });
    }
    const branchRes = await client.query(
      `SELECT id
       FROM "${schema}".branches
       WHERE id = $1 AND active = TRUE
       FOR SHARE`,
      [branchId]
    );
    if (branchRes.rowCount !== 1) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'La sucursal no existe o está inactiva' });
    }

    // ── Verificar que el colaborador (empleado) existe y está activo ──
    const colabRes = await client.query(
      `SELECT id FROM "${schema}".employees
       WHERE id = $1 AND (status IS NULL OR status NOT IN ('inactive','terminated'))
       LIMIT 1`,
      [collaborator_id]
    );
    if (colabRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Colaborador inválido o inactivo' });
    }

    // ── Numeración diaria ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".daily_order_counter (
        id SERIAL PRIMARY KEY,
        order_date DATE NOT NULL UNIQUE,
        last_number INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil'),
        updated_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil')
      )
    `);

    const counterResult = await client.query(
      `SELECT ${schema}.get_next_order_number() AS next_number`
    );
    const dailyNumber = counterResult.rows[0].next_number;

    const datePrefix = new Date()
      .toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' })
      .replace(/-/g, '')
      .slice(2);

    const orderNumber = `${datePrefix}-${String(dailyNumber).padStart(3, '0')}`;

    // ── Cliente ──
    let customerName = customer_name || 'CONSUMIDOR FINAL';
    const isCreditSale = payment_method === 'credit';

    // ── Totales ──
    let calculatedSubtotal = 0;
    let calculatedTax = 0;
    let calculatedTotal = 0;
    for (const item of items) {
      const unitPrice = Number(item.unit_price) || 0;
      const quantity = Number(item.quantity) || 1;
      const ivaAmount = Number(item.iva_amount) || 0;
      const lineTotal = Number(item.line_total) || (unitPrice * quantity + ivaAmount);
      calculatedSubtotal += unitPrice * quantity;
      calculatedTax += ivaAmount;
      calculatedTotal += lineTotal;
    }

    // ── Insertar orden ──
    const hasSubmittedTotals = [subtotal, iva_amount, total].every(value =>
      value !== undefined && value !== null && Number.isFinite(Number(value)) && Number(value) >= 0
    );
    const orderSubtotal = hasSubmittedTotals ? Number(subtotal) : calculatedSubtotal;
    const orderTax = hasSubmittedTotals ? Number(iva_amount) : calculatedTax;
    const orderTotal = hasSubmittedTotals ? Number(total) : calculatedTotal;

    const insertRes = await client.query(
      `INSERT INTO "${schema}".pos_orders
        (order_number, order_type, status, customer_id, customer_name, customer_document_number,
         customer_email, collaborator_id, branch_id, emission_point_id, subtotal, tax_amount, total, discount_id,
         discount_amount, printed, notes, created_by)
       VALUES ($1, 'takeout', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, TRUE, $15, $16)
       RETURNING *`,
      [
        orderNumber, isCreditSale ? 'draft' : 'paid', customer_id || null, customerName,
        customer_document_number || null, customer_email || null, collaborator_id, branchId,
        req.user?.emissionPointId || null, orderSubtotal, orderTax, orderTotal, discount_id || null,
        Number(discount_amount) || 0, null,
        req.user?.userId || req.user?.id
      ]
    );
    const order = insertRes.rows[0];

    // ── Insertar items ──
    const insertedItems = [];
    for (const item of items) {
      const unitPrice = Number(item.unit_price) || 0;
      const quantity = Number(item.quantity) || 1;
      const ivaAmount = Number(item.iva_amount) || 0;
      const taxRate = Number(item.tax_rate) || 0;
      const lineTotal = Number(item.line_total) || (unitPrice * quantity + ivaAmount);
      const productName = item.product_name || 'Producto';

      const itemRes = await client.query(
        `INSERT INTO "${schema}".pos_order_items
          (order_id, product_id, product_name, code, quantity, unit_price, tax_rate,
           iva_amount, line_total, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [order.id, item.product_id, productName, item.code || '', quantity,
         unitPrice, taxRate, ivaAmount, lineTotal, item.notes || null]
      );
      insertedItems.push(itemRes.rows[0]);
    }

    // ── Asociar colaborador (employees) ──
    await client.query(
      `INSERT INTO "${schema}".order_collaborators (order_id, collaborator_id)
       VALUES ($1, $2)
       ON CONFLICT (order_id, collaborator_id) DO NOTHING`,
      [order.id, collaborator_id]
    );

    // ── Pagos ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schema}".pos_payments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        order_id UUID NOT NULL REFERENCES "${schema}".pos_orders(id) ON DELETE RESTRICT,
        payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
        amount NUMERIC(12,2) NOT NULL,
        reference_number VARCHAR(100),
        status VARCHAR(50) NOT NULL DEFAULT 'pending',
        paid_at TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const insertPayment = (method, amount, ref = null) =>
      client.query(
        `INSERT INTO "${schema}".pos_payments
           (order_id, payment_method, amount, reference_number, status, paid_at)
         VALUES ($1, $2, $3, $4, 'completed', NOW())`,
        [order.id, method, parseFloat(amount) || 0, ref]
      );

    if (!isCreditSale) {
      if (payments.length > 0) {
        for (const p of payments) {
          if ((parseFloat(p.amount) || 0) > 0) {
            await insertPayment(p.method || 'cash', p.amount, p.reference_number || null);
          }
        }
      } else {
        await insertPayment(payment_method, amount_paid ?? calculatedTotal, reference_number || null);
      }
    }

    await client.query('COMMIT');
    await invalidateFinancialCaches(req.businessId);

    const businessId = req.businessId || req.user?.businessId;
    if (businessId) {
      emitRealtimeOperation({
        businessId,
        branchId: order.branch_id,
        emissionPointId: order.emission_point_id,
        operation: 'sale',
        action: 'created',
        context: { orderId: order.id }
      });
      emitToBranch(businessId, order.branch_id, 'data_changed', {
        entity: 'orders',
        action: 'created',
        eventId: randomUUID(),
      });
    }

    return res.status(201).json({
      id: order.id,
      order_number: order.order_number,
      items: insertedItems,
    });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error en POST /pos-general/orders:', err);
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Conflicto al generar número de orden. Reintente.', retry: true });
    }
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

export default router;