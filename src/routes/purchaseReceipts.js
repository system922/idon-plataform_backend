// routes/purchaseReceipts.js
import express from 'express';
import { createHash, randomUUID } from 'crypto';
import { getClient, query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { generateReceiptNumber } from '../utils/orderNumberGenerator.js';
import { applyMovement, changeRawMaterialStock } from '../services/inventoryStockService.js';
import {
  assertSufficientBranchBalance,
  normalizePaymentMethod,
  registerExpense,
  resolvePaymentBox
} from '../services/cashCentralService.js';
import { emitToBusiness, emitRealtimeOperation } from '../socket.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { resolveBranchScope } from '../utils/branchScope.js';
import {
  assertReceiptQuantityWithinPending,
  assertSupplierIsActive,
  findSupplierItemAssignment,
  getActiveCentralWarehouse,
  resolvePriorReceiptRequest
} from '../services/purchaseValidation.js';

const router = express.Router();

// ============================================================
// HELPERS - HISTORIAL SEPARADO
// ============================================================

/**
 * Actualiza o crea el historial de producto-proveedor (para productos COMMERCIAL)
 */
async function updateProductSupplierHistory(schema, productId, supplierId, unitCost, dbQuery = query) {
  const existing = await dbQuery(`
    SELECT id, total_orders, last_unit_cost, last_order_date
    FROM "${schema}".product_supplier_history
    WHERE product_id = $1 AND supplier_id = $2
  `, [productId, supplierId]);

  if (existing.rows.length > 0) {
    await dbQuery(`
      UPDATE "${schema}".product_supplier_history
      SET 
        last_unit_cost = $3,
        last_order_date = CURRENT_TIMESTAMP,
        total_orders = total_orders + 1,
        updated_at = CURRENT_TIMESTAMP
      WHERE product_id = $1 AND supplier_id = $2
    `, [productId, supplierId, unitCost]);
  } else {
    await dbQuery(`
      INSERT INTO "${schema}".product_supplier_history (
        product_id,
        supplier_id,
        last_unit_cost,
        last_order_date,
        total_orders
      ) VALUES ($1, $2, $3, CURRENT_TIMESTAMP, 1)
    `, [productId, supplierId, unitCost]);
  }
}

/**
 * Actualiza o crea el historial de materia prima-proveedor (para productos MANUFACTURED)
 */
async function updateRawMaterialSupplierHistory(schema, rawMaterialId, supplierId, unitCost, dbQuery = query) {
  const existing = await dbQuery(`
    SELECT id, total_orders, last_unit_cost, last_order_date
    FROM "${schema}".raw_material_supplier_history
    WHERE raw_material_id = $1 AND supplier_id = $2
  `, [rawMaterialId, supplierId]);

  if (existing.rows.length > 0) {
    await dbQuery(`
      UPDATE "${schema}".raw_material_supplier_history
      SET 
        last_unit_cost = $3,
        last_order_date = CURRENT_TIMESTAMP,
        total_orders = total_orders + 1,
        updated_at = CURRENT_TIMESTAMP
      WHERE raw_material_id = $1 AND supplier_id = $2
    `, [rawMaterialId, supplierId, unitCost]);
  } else {
    await dbQuery(`
      INSERT INTO "${schema}".raw_material_supplier_history (
        raw_material_id,
        supplier_id,
        last_unit_cost,
        last_order_date,
        total_orders
      ) VALUES ($1, $2, $3, CURRENT_TIMESTAMP, 1)
    `, [rawMaterialId, supplierId, unitCost]);
  }
}

// ============================================================
// HELPERS - INVENTARIO (CORREGIDO)
// ============================================================

/**
 * Crea movimiento de inventario para productos (COMMERCIAL)
 * ✅ SUMA al stock existente: stock = stock + quantity
 * ✅ SOLO columnas que existen en inventory_movements
 */
async function createProductInventoryMovement(
  schema,
  productId,
  quantity,
  unitCost,
  receiptId,
  receiptNumber,
  productName,
  warehouseId,
  client,
) {
  return applyMovement(client, {
    schemaName: schema,
    productId,
    warehouseId,
    type: 'purchase',
    quantity,
    unitCost,
    allowCentral: true,
    referenceType: 'purchase_receipt',
    referenceId: receiptId,
    notes: `Recepción #${receiptNumber} - ${productName} (${quantity} unidades)`
  });
}

/**
 * Crea movimiento de inventario para materias primas (MANUFACTURED)
 * ✅ SUMA al stock existente: stock = stock + quantity
 */
async function createRawMaterialInventoryMovement(
  schema,
  rawMaterialId,
  quantity,
  unitCost,
  receiptId,
  receiptNumber,
  rawMaterialName,
  warehouseId,
  client,
  dbQuery
) {
  const stock = await changeRawMaterialStock(client, {
    schema,
    rawMaterialId,
    warehouseId,
    delta: quantity,
    unitCost,
    allowCentral: true
  });

  const movement = await dbQuery(`
    INSERT INTO "${schema}".raw_material_movements (
      raw_material_id,
      movement_type,
      quantity,
      previous_stock,
      current_stock,
      reference_id,
      reference_type,
      notes,
      warehouse_id,
      unit_cost
    ) VALUES ($1, 'purchase', $2, $3, $4, $5, 'purchase_receipt', $6, $7, $8)
    RETURNING id
  `, [
    rawMaterialId,
    quantity,
    stock.previousTotal,
    stock.total,
    receiptId,
    `Recepción #${receiptNumber} - ${rawMaterialName} (${quantity} unidades) - Stock: ${stock.previousTotal} → ${stock.total}`,
    warehouseId,
    unitCost
  ]);

  await dbQuery(`
    INSERT INTO "${schema}".raw_material_fifo_lots (
      id, raw_material_id, warehouse_id, quantity, remaining_quantity,
      unit_cost, purchase_date, source_reference, created_at, updated_at
    )
    VALUES ($1, $2, $3, $4, $4, $5, CURRENT_DATE, $6, NOW(), NOW())
  `, [
    movement.rows[0].id,
    rawMaterialId,
    warehouseId,
    quantity,
    unitCost,
    `raw_material_movement:${movement.rows[0].id}`
  ]);
}

// ============================================================
// GET /api/purchase-receipts
// Listar todas las recepciones
// ============================================================
router.get('/', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    
    const result = await query(`
      SELECT 
        pr.*,
        po.order_number,
        s.name as supplier_name,
        cb.code as cash_central_box_code,
        cb.name as cash_central_box_name,
        cb.scope_type as cash_central_scope,
        cb.branch_id as cash_central_branch_id,
        ap.balance as pending_balance,
        ap.status as payable_status,
        (
          SELECT COALESCE(COUNT(*), 0) FROM "${schema}".purchase_receipt_items_comm WHERE receipt_id = pr.id
        ) + (
          SELECT COALESCE(COUNT(*), 0) FROM "${schema}".purchase_receipt_items_man WHERE receipt_id = pr.id
        ) as item_count,
        (
          SELECT COALESCE(SUM(line_total), 0) FROM "${schema}".purchase_receipt_items_comm WHERE receipt_id = pr.id
        ) + (
          SELECT COALESCE(SUM(line_total), 0) FROM "${schema}".purchase_receipt_items_man WHERE receipt_id = pr.id
        ) as total
      FROM "${schema}".purchase_receipts pr
      LEFT JOIN "${schema}".purchase_orders po ON pr.purchase_order_id = po.id
      LEFT JOIN "${schema}".suppliers s ON pr.supplier_id = s.id
      LEFT JOIN "${schema}".accounts_payable ap ON ap.id = pr.accounts_payable_id
      LEFT JOIN "${schema}".cash_central_boxes cb ON cb.id = pr.cash_central_box_id
      ORDER BY pr.created_at DESC
    `);
    
    res.json(result.rows);
  } catch (err) {
    console.error('Error en GET /purchase-receipts:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/purchase-receipts/pending
// Órdenes aprobadas pendientes de recibir
// ============================================================
router.get('/pending', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    
    const result = await query(`
      SELECT 
        po.id,
        po.order_number,
        po.created_at,
        po.order_type,
        COUNT(DISTINCT poi.id) as total_items,
        SUM(CASE WHEN poi.received_qty < poi.quantity THEN 1 ELSE 0 END) as pending_items
      FROM "${schema}".purchase_orders po
      JOIN "${schema}".purchase_order_items_comm poi ON po.id = poi.purchase_order_id
      WHERE po.status IN ('approved', 'sent')
        AND poi.quantity > poi.received_qty
      GROUP BY po.id, po.order_type
      HAVING SUM(CASE WHEN poi.received_qty < poi.quantity THEN 1 ELSE 0 END) > 0
      
      UNION ALL
      
      SELECT 
        po.id,
        po.order_number,
        po.created_at,
        po.order_type,
        COUNT(DISTINCT poi.id) as total_items,
        SUM(CASE WHEN poi.received_qty < poi.quantity THEN 1 ELSE 0 END) as pending_items
      FROM "${schema}".purchase_orders po
      JOIN "${schema}".purchase_order_items_man poi ON po.id = poi.purchase_order_id
      WHERE po.status IN ('approved', 'sent')
        AND poi.quantity > poi.received_qty
      GROUP BY po.id, po.order_type
      HAVING SUM(CASE WHEN poi.received_qty < poi.quantity THEN 1 ELSE 0 END) > 0
      
      ORDER BY created_at ASC
    `);
    
    res.json(result.rows);
  } catch (err) {
    console.error('Error en GET /purchase-receipts/pending:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/purchase-receipts/:id
// Obtener una recepción con sus items (TABLAS SEPARADAS)
// ============================================================
router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const schema = await getSchemaName(req);
    
    const receiptResult = await query(`
      SELECT 
        pr.*,
        po.order_number,
        s.name as supplier_name,
        cb.code as cash_central_box_code,
        cb.name as cash_central_box_name,
        cb.scope_type as cash_central_scope,
        cb.branch_id as cash_central_branch_id,
        ap.balance as pending_balance,
        ap.status as payable_status,
        COALESCE((
          SELECT json_agg(json_build_object(
            'id', pp.id,
            'payment_date', pp.payment_date,
            'amount', pp.amount,
            'payment_method', pp.payment_method,
            'reference_number', pp.reference_number,
            'cash_central_box_id', pp.cash_central_box_id,
            'cash_central_box_code', cb.code,
            'cash_central_box_name', cb.name,
            'cash_central_scope', cb.scope_type,
            'central_movement_id', pp.central_movement_id,
            'branch_id', pp.branch_id
          ) ORDER BY pp.payment_date DESC)
          FROM "${schema}".accounts_payable_payments pp
          LEFT JOIN "${schema}".cash_central_boxes cb
            ON cb.id = pp.cash_central_box_id
          WHERE pp.payable_id = ap.id
        ), '[]'::json) as payments
      FROM "${schema}".purchase_receipts pr
      LEFT JOIN "${schema}".purchase_orders po ON pr.purchase_order_id = po.id
      LEFT JOIN "${schema}".suppliers s ON pr.supplier_id = s.id
      LEFT JOIN "${schema}".accounts_payable ap ON ap.id = pr.accounts_payable_id
      LEFT JOIN "${schema}".cash_central_boxes cb ON cb.id = pr.cash_central_box_id
      WHERE pr.id = $1
    `, [id]);
    
    if (receiptResult.rows.length === 0) {
      return res.status(404).json({ error: 'Recepción no encontrada' });
    }
    
    const itemsComm = await query(`
      SELECT 
        pri.id,
        pri.receipt_id,
        pri.purchase_order_item_comm_id,
        pri.purchase_order_item_supplier_id,
        pri.product_id,
        pri.product_name,
        pri.quantity,
        pri.unit_cost,
        pri.line_total,
        pri.notes,
        pri.created_at,
        p.code as product_code,
        p.barcode,
        'COMMERCIAL' as item_type
      FROM "${schema}".purchase_receipt_items_comm pri
      LEFT JOIN "${schema}".products p ON pri.product_id = p.id
      WHERE pri.receipt_id = $1
      ORDER BY pri.created_at ASC
    `, [id]);
    
    const itemsMan = await query(`
      SELECT 
        pri.id,
        pri.receipt_id,
        pri.purchase_order_item_man_id,
        pri.purchase_order_item_supplier_id,
        pri.raw_material_id as product_id,
        pri.raw_material_name as product_name,
        pri.quantity,
        pri.unit_cost,
        pri.line_total,
        pri.notes,
        pri.created_at,
        rm.code as product_code,
        rm.barcode,
        'MANUFACTURED' as item_type
      FROM "${schema}".purchase_receipt_items_man pri
      LEFT JOIN "${schema}".raw_materials rm ON pri.raw_material_id = rm.id
      WHERE pri.receipt_id = $1
      ORDER BY pri.created_at ASC
    `, [id]);
    
    const allItems = [...itemsComm.rows, ...itemsMan.rows];
    
    res.json({
      receipt: receiptResult.rows[0],
      items: allItems
    });
  } catch (err) {
    console.error('Error en GET /purchase-receipts/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/purchase-receipts/suppliers/:productId
// Obtener proveedores para un producto (con fallback a todos)
// ============================================================
router.get('/suppliers/:productId', authMiddleware, async (req, res) => {
  try {
    const { productId } = req.params;
    const schema = await getSchemaName(req);
    
    const historyResult = await query(`
      SELECT 
        s.id,
        s.name,
        s.tax_id,
        s.phone,
        s.email,
        s.is_active,
        psh.last_unit_cost,
        psh.total_orders,
        psh.last_order_date,
        true as has_history
      FROM "${schema}".suppliers s
      INNER JOIN "${schema}".product_supplier_history psh ON s.id = psh.supplier_id
      WHERE psh.product_id = $1
        AND s.is_active = true
      ORDER BY psh.total_orders DESC, psh.last_order_date DESC
    `, [productId]);
    
    const allSuppliers = await query(`
      SELECT 
        id,
        name,
        tax_id,
        phone,
        email,
        is_active,
        NULL as last_unit_cost,
        0 as total_orders,
        NULL as last_order_date,
        false as has_history
      FROM "${schema}".suppliers
      WHERE is_active = true
      ORDER BY name ASC
    `);
    
    const historyIds = new Set(historyResult.rows.map(s => s.id));
    const suppliersWithoutHistory = allSuppliers.rows.filter(s => !historyIds.has(s.id));
    
    const result = [...historyResult.rows, ...suppliersWithoutHistory];
    
    res.json(result);
    
  } catch (err) {
    console.error('Error en GET /purchase-receipts/suppliers/:productId:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/purchase-receipts/suppliers/raw-material/:rawMaterialId
// Obtener proveedores para una materia prima (con fallback a todos)
// ============================================================
router.get('/suppliers/raw-material/:rawMaterialId', authMiddleware, async (req, res) => {
  try {
    const { rawMaterialId } = req.params;
    const schema = await getSchemaName(req);
    
    const historyResult = await query(`
      SELECT 
        s.id,
        s.name,
        s.tax_id,
        s.phone,
        s.email,
        s.is_active,
        rmsh.last_unit_cost,
        rmsh.total_orders,
        rmsh.last_order_date,
        true as has_history
      FROM "${schema}".suppliers s
      INNER JOIN "${schema}".raw_material_supplier_history rmsh ON s.id = rmsh.supplier_id
      WHERE rmsh.raw_material_id = $1
        AND s.is_active = true
      ORDER BY rmsh.total_orders DESC, rmsh.last_order_date DESC
    `, [rawMaterialId]);
    
    const allSuppliers = await query(`
      SELECT 
        id,
        name,
        tax_id,
        phone,
        email,
        is_active,
        NULL as last_unit_cost,
        0 as total_orders,
        NULL as last_order_date,
        false as has_history
      FROM "${schema}".suppliers
      WHERE is_active = true
      ORDER BY name ASC
    `);
    
    const historyIds = new Set(historyResult.rows.map(s => s.id));
    const suppliersWithoutHistory = allSuppliers.rows.filter(s => !historyIds.has(s.id));
    
    const result = [...historyResult.rows, ...suppliersWithoutHistory];
    
    res.json(result);
    
  } catch (err) {
    console.error('Error en GET /purchase-receipts/suppliers/raw-material/:rawMaterialId:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// PATCH /api/purchase-receipts/:id/status
// Actualizar estado de una recepción (para marcar como pagada)
// ============================================================
router.patch(
  '/:id/status',
  authMiddleware,
  requireFeatureAction('suppliers.receiving', 'update'),
  async (req, res) => {
  try {
    const { id } = req.params;
    const { status, payment_method, payment_reference, paid_at } = req.body;
    const schema = await getSchemaName(req);

    if (status === 'paid') {
      return res.status(409).json({
        error: 'Registre el pago mediante POST /purchase-receipts/:id/payments'
      });
    }
    
    const validStatuses = ['draft', 'completed', 'paid'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ 
        error: 'Estado no válido. Debe ser: draft, completed o paid' 
      });
    }
    
    const checkResult = await query(`
      SELECT id, receipt_number, status FROM "${schema}".purchase_receipts WHERE id = $1
    `, [id]);
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json({ error: 'Recepción no encontrada' });
    }
    
    const updateFields = ['status = $1'];
    const values = [status];
    let paramIndex = 2;
    
    if (payment_method) {
      updateFields.push(`payment_method = $${paramIndex}`);
      values.push(payment_method);
      paramIndex++;
    }
    
    if (payment_reference) {
      updateFields.push(`payment_reference = $${paramIndex}`);
      values.push(payment_reference);
      paramIndex++;
    }
    
    if (paid_at) {
      updateFields.push(`paid_at = $${paramIndex}`);
      values.push(paid_at);
      paramIndex++;
    }
    
    updateFields.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(id);
    
    await query(`
      UPDATE "${schema}".purchase_receipts
      SET ${updateFields.join(', ')}
      WHERE id = $${values.length}
    `, values);
    
    const result = await query(`
      SELECT * FROM "${schema}".purchase_receipts WHERE id = $1
    `, [id]);
    
    res.json(result.rows[0]);
    
  } catch (err) {
    console.error('Error en PATCH /purchase-receipts/:id/status:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post(
  '/:id/payments',
  authMiddleware,
  requireFeatureAction('suppliers.receiving', 'update'),
  async (req, res) => {
    const client = await getClient();
    let transactionStarted = false;
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });

      const amount = Number(req.body?.amount);
      if (!Number.isFinite(amount) || amount <= 0 ||
          Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-8) {
        return res.status(400).json({ error: 'El monto debe ser mayor que cero y tener máximo dos decimales' });
      }
      const paymentMethod = normalizePaymentMethod(
        req.body?.payment_method ?? req.body?.paymentMethod
      );
      const referenceNumber = req.body?.reference_number ??
        req.body?.payment_reference ?? req.body?.reference ?? null;
      const idempotencyKey = req.get('Idempotency-Key') ||
        req.body?.idempotencyKey || randomUUID();
      if (!/^[A-Za-z0-9._:-]{1,70}$/.test(String(idempotencyKey))) {
        return res.status(400).json({ error: 'Idempotency-Key inválida' });
      }
      const selectedBoxId = req.body?.cash_central_box_id ??
        req.body?.cashCentralBoxId ?? req.body?.boxId ?? null;
      const selectedScope = req.body?.cash_central_scope ??
        req.body?.cashCentralScope ?? req.body?.scope ?? null;
      const selectedBranchId = req.body?.branch_id ??
        req.body?.branchId ?? null;

      await client.query('BEGIN');
      transactionStarted = true;
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${schema}:receipt-payment:${idempotencyKey}`]
      );

      const receiptResult = await client.query(`
        SELECT id, receipt_number, status, accounts_payable_id
        FROM "${schema}".purchase_receipts
        WHERE id = $1
        FOR UPDATE
      `, [req.params.id]);
      if (!receiptResult.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(404).json({ error: 'Recepción no encontrada' });
      }
      const receipt = receiptResult.rows[0];
      if (receipt.status === 'cancelled') {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({ error: 'No se puede pagar una recepción cancelada' });
      }
      if (!receipt.accounts_payable_id) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({
          error: 'La recepción no tiene una cuenta por pagar vinculada; revise la migración de Tesorería'
        });
      }

      const payableResult = await client.query(`
        SELECT id, balance, status
        FROM "${schema}".accounts_payable
        WHERE id = $1
        FOR UPDATE
      `, [receipt.accounts_payable_id]);
      if (!payableResult.rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({ error: 'No se encontró la cuenta por pagar de esta recepción' });
      }
      const payable = payableResult.rows[0];

      const priorResult = await client.query(`
        SELECT pp.id, pp.payable_id, pp.amount, pp.payment_method,
               pp.reference_number, pp.cash_central_box_id,
               pp.central_movement_id, pp.branch_id,
               cb.scope_type, ap.balance
        FROM "${schema}".accounts_payable_payments pp
        JOIN "${schema}".accounts_payable ap ON ap.id = pp.payable_id
        LEFT JOIN "${schema}".cash_central_boxes cb ON cb.id = pp.cash_central_box_id
        WHERE pp.idempotency_key = $1
        FOR UPDATE OF pp
      `, [idempotencyKey]);
      if (priorResult.rows.length) {
        const prior = priorResult.rows[0];
        const payloadMatches =
          Number(prior.payable_id) === Number(receipt.accounts_payable_id) &&
          Math.round(Number(prior.amount) * 100) === Math.round(amount * 100) &&
          prior.payment_method === paymentMethod &&
          (prior.reference_number || null) === referenceNumber &&
          (selectedBoxId == null || String(prior.cash_central_box_id) === String(selectedBoxId)) &&
          (selectedBranchId == null || Number(prior.branch_id) === Number(selectedBranchId)) &&
          (selectedScope == null || prior.scope_type === selectedScope);
        if (!payloadMatches) {
          await client.query('ROLLBACK');
          transactionStarted = false;
          return res.status(409).json({ error: 'La clave de idempotencia ya fue usada con otro pago' });
        }
        await client.query('COMMIT');
        transactionStarted = false;
        return res.json({
          success: true,
          idempotent: true,
          data: {
            paymentId: prior.id,
            cashCentralBoxId: prior.cash_central_box_id,
            centralMovementId: prior.central_movement_id,
            branchId: prior.branch_id,
            pendingBalance: Number(prior.balance)
          }
        });
      }

      const pendingBalance = Number(payable.balance);
      if (payable.status === 'paid' || pendingBalance <= 0) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(409).json({ error: 'Esta cuenta ya ha sido pagada' });
      }
      if (amount > pendingBalance) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(400).json({ error: 'El monto excede el saldo pendiente' });
      }

      const centralBox = await resolvePaymentBox({
        schemaName: schema,
        boxId: selectedBoxId,
        scope: selectedScope,
        branchId: selectedBranchId,
        client
      });
      const branchId = centralBox?.scope_type === 'branch'
        ? Number(centralBox.branch_id)
        : null;
      if (branchId != null) {
        await resolveBranchScope(schema, req.user, branchId, (sql, params) =>
          client.query(sql, params)
        );
        await assertSufficientBranchBalance({
          schemaName: schema,
          boxId: centralBox.id,
          paymentMethod,
          amount,
          client
        });
      }

      const paymentResult = await client.query(`
        INSERT INTO "${schema}".accounts_payable_payments (
          payable_id, payment_date, amount, payment_method, reference_number,
          cash_central_box_id, central_movement_id, branch_id, idempotency_key
        ) VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, $8)
        RETURNING id
      `, [
        receipt.accounts_payable_id,
        req.body?.payment_date || new Date(),
        amount,
        paymentMethod,
        referenceNumber,
        centralBox?.id || null,
        branchId,
        idempotencyKey
      ]);
      const paymentId = paymentResult.rows[0].id;
      let centralMovementId = null;
      if (centralBox) {
        const movement = await registerExpense({
          schemaName: schema,
          boxId: centralBox.id,
          branchId,
          paymentMethod,
          amount,
          movementType: 'purchase_payment',
          sourceType: 'accounts_payable_payment',
          sourceId: String(paymentId),
          purchaseReceiptId: receipt.id,
          userId: req.user?.userId || req.user?.id || null,
          referenceNumber,
          notes: `Pago de recepción ${receipt.receipt_number}`,
          idempotencyKey: `accounts_payable_payment:${paymentId}:${paymentMethod}`
        }, client);
        centralMovementId = movement.movementId;
        await client.query(`
          UPDATE "${schema}".accounts_payable_payments
          SET cash_central_box_id = $1, central_movement_id = $2
          WHERE id = $3
        `, [centralBox.id, centralMovementId, paymentId]);
      }

      const balanceAfter = Math.round((pendingBalance - amount) * 100) / 100;
      const newStatus = balanceAfter === 0 ? 'paid' : 'pending';
      await client.query(`
        UPDATE "${schema}".accounts_payable
        SET paid_amount = paid_amount + $1,
            balance = balance - $1,
            status = $2,
            paid_date = CASE WHEN $2 = 'paid' THEN CURRENT_DATE ELSE paid_date END,
            updated_at = NOW()
        WHERE id = $3
      `, [amount, newStatus, receipt.accounts_payable_id]);
      await client.query(`
        UPDATE "${schema}".purchase_receipts
        SET status = $1,
            payment_method = $2,
            payment_reference = $3,
            cash_central_box_id = $4,
            central_movement_id = $5,
            paid_at = CASE WHEN $1 = 'paid' THEN NOW() ELSE NULL END,
            updated_at = NOW()
        WHERE id = $6
      `, [
        balanceAfter === 0 ? 'paid' : 'completed',
        paymentMethod,
        referenceNumber,
        centralBox?.id || null,
        centralMovementId,
        receipt.id
      ]);

      await client.query('COMMIT');
      transactionStarted = false;
      res.status(201).json({
        success: true,
        data: {
          paymentId,
          cashCentralBoxId: centralBox?.id || null,
          centralMovementId,
          branchId,
          pendingBalance: balanceAfter,
          idempotent: false
        }
      });
    } catch (err) {
      if (transactionStarted) await client.query('ROLLBACK').catch(() => {});
      console.error('Error al registrar pago de recepción:', err);
      res.status(err.status || 500).json({ error: err.message });
    } finally {
      client.release();
    }
  }
);

// ============================================================
// POST /api/purchase-receipts - CON INVENTARIO COMPLETO Y SOPORTE PARA ABONOS POR PROVEEDOR
// ============================================================
router.post(
  '/',
  authMiddleware,
  requireFeatureAction('suppliers.receiving', 'create'),
  async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const { 
      purchase_order_id, 
      supplier_groups, 
      notes,
      payment_option,      // ✅ Global (fallback)
      payment_method,      // ✅ Global (fallback)
      payment_reference,   // ✅ Global (fallback)
      invoice_number,      // ✅ Global (fallback)
      due_date,           // ✅ Global (fallback)
      abono_amount,       // ✅ Global (fallback)
      is_partial          // ✅ Global (fallback)
    } = req.body;
    
    const schema = await getSchemaName(req);
    const userId = req.user.userId;
    
    console.log('📦 Recibiendo recepción:', { 
      purchase_order_id, 
      supplier_groups: supplier_groups?.length,
      payment_option,
      payment_method,
      invoice_number,
      due_date,
      abono_amount,
      is_partial
    });
    
    if (!purchase_order_id) {
      return res.status(400).json({ error: 'Orden de compra requerida' });
    }
    
    if (!Array.isArray(supplier_groups) || supplier_groups.length === 0) {
      return res.status(400).json({ error: 'Se requieren grupos de proveedores' });
    }
    
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(purchase_order_id)) {
      return res.status(400).json({ error: 'ID de orden de compra inválido' });
    }

    const groupedQuantities = new Map();
    
    for (const group of supplier_groups) {
      if (!group.supplier_id) {
        return res.status(400).json({ error: 'Todos los grupos deben tener un proveedor asignado' });
      }
      
      if (!uuidRegex.test(group.supplier_id)) {
        return res.status(400).json({ 
          error: `ID de proveedor inválido: ${group.supplier_id}` 
        });
      }
      
      if (!Array.isArray(group.items) || group.items.length === 0) {
        return res.status(400).json({ error: `El proveedor ${group.supplier_id} no tiene items` });
      }
      
      for (const item of group.items) {
        if (!item.purchase_order_item_id) {
          return res.status(400).json({ 
            error: 'Cada item debe tener un purchase_order_item_id' 
          });
        }
        
        if (!uuidRegex.test(item.purchase_order_item_id)) {
          return res.status(400).json({ 
            error: `ID de item inválido: ${item.purchase_order_item_id}` 
          });
        }

        const quantity = Number(item.quantity);
        const unitCost = Number(item.unit_cost);
        const lineTotal = Number(item.line_total);
        if (!Number.isFinite(quantity) || quantity <= 0) {
          return res.status(400).json({ error: 'Las cantidades recibidas deben ser mayores que cero' });
        }
        if (!Number.isFinite(unitCost) || unitCost < 0 || !Number.isFinite(lineTotal) || lineTotal < 0) {
          return res.status(400).json({ error: 'El costo y el total de cada ítem deben ser válidos' });
        }
        groupedQuantities.set(
          item.purchase_order_item_id,
          (groupedQuantities.get(item.purchase_order_item_id) || 0) + quantity
        );
      }
    }

    const payloadHash = createHash('sha256').update(JSON.stringify(req.body)).digest('hex');
    const suppliedIdempotencyKey = req.get('Idempotency-Key');
    if (suppliedIdempotencyKey && !/^[A-Za-z0-9._:-]{1,100}$/.test(suppliedIdempotencyKey)) {
      return res.status(400).json({ error: 'Idempotency-Key inválida' });
    }
    const idempotencyKey = suppliedIdempotencyKey || payloadHash;

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const query = (text, params) => client.query(text, params);
    const rejectTransaction = async (status, error) => {
      await query('ROLLBACK');
      transactionStarted = false;
      return res.status(status).json({ error });
    };

    const idempotencyInsert = await query(`
      INSERT INTO "${schema}".purchase_receipt_requests (request_key, purchase_order_id, payload_hash)
      VALUES ($1, $2, $3)
      ON CONFLICT (request_key) DO NOTHING
      RETURNING request_key
    `, [idempotencyKey, purchase_order_id, payloadHash]);
    if (idempotencyInsert.rowCount === 0) {
      const priorRequest = await query(`
        SELECT purchase_order_id, payload_hash, response
        FROM "${schema}".purchase_receipt_requests
        WHERE request_key = $1
        FOR SHARE
      `, [idempotencyKey]);
      let priorResponse;
      try {
        priorResponse = resolvePriorReceiptRequest(
          priorRequest.rows[0],
          purchase_order_id,
          payloadHash
        );
      } catch (error) {
        if (error.status === 409) {
          await query('ROLLBACK');
          transactionStarted = false;
          return res.status(409).json({ error: error.message });
        }
        throw error;
      }
      await query('COMMIT');
      transactionStarted = false;
      return res.status(200).json(priorResponse);
    }

    const orderCheck = await query(`
      SELECT status, order_number, order_type
      FROM "${schema}".purchase_orders
      WHERE id = $1
      FOR UPDATE
    `, [purchase_order_id]);
    
    if (orderCheck.rows.length === 0) {
      return await rejectTransaction(404, 'Orden no encontrada');
    }
    
    if (orderCheck.rows[0].status !== 'approved') {
      return await rejectTransaction(
        400,
        `La orden debe estar aprobada para recibir mercadería. Estado actual: ${orderCheck.rows[0].status}`
      );
    }

    const orderType = orderCheck.rows[0].order_type;
    if (!['COMMERCIAL', 'MANUFACTURED'].includes(orderType)) {
      return await rejectTransaction(400, `Tipo de orden no soportado: ${orderType}`);
    }

    const centralWarehouseId = await getActiveCentralWarehouse(query, schema);

    for (const [itemId, requestedQuantity] of groupedQuantities) {
      const table = orderType === 'COMMERCIAL' ? 'purchase_order_items_comm' : 'purchase_order_items_man';
      const itemCheck = await query(`
        SELECT quantity, received_qty
        FROM "${schema}".${table}
        WHERE id = $1 AND purchase_order_id = $2
        FOR UPDATE
      `, [itemId, purchase_order_id]);
      if (!itemCheck.rows.length) {
        return await rejectTransaction(400, `El ítem ${itemId} no pertenece a la orden indicada`);
      }
      try {
        assertReceiptQuantityWithinPending(
          requestedQuantity,
          itemCheck.rows[0].quantity,
          itemCheck.rows[0].received_qty
        );
      } catch (error) {
        error.message = `El ítem ${itemId}: ${error.message}`;
        throw error;
      }
    }

    await query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${schema}:purchase-receipt-number`]);
    const receiptNumber = await generateReceiptNumber(schema, query);
    
    const createdReceipts = [];
    const allProcessedItems = [];
    let receiptCounter = 1;
    
    for (const group of supplier_groups) {
      const { 
        supplier_id, 
        items,
        // ✅ Configuración por proveedor (opcional, sobrescribe la global)
        payment_option: groupPaymentOption,
        payment_method: groupPaymentMethod,
        payment_reference: groupPaymentReference,
        cash_central_box_id: groupCashCentralBoxId,
        cash_central_scope: groupCashCentralScope,
        branch_id: groupPaymentBranchId,
        invoice_number: groupInvoiceNumber,
        due_date: groupDueDate,
        abono_amount: groupAbonoAmount,
        is_partial: groupIsPartial
      } = group;
      
      // ✅ Usar configuración del grupo o fallback a global
      const finalPaymentOption = groupPaymentOption || payment_option || 'pay_later';
      const finalPaymentMethod = groupPaymentMethod || payment_method || null;
      const finalPaymentReference = groupPaymentReference || payment_reference || null;
      const finalInvoiceNumber = groupInvoiceNumber || invoice_number || null;
      const finalDueDate = groupDueDate || due_date || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
      const finalAbonoAmount = (
        groupAbonoAmount !== undefined &&
        groupAbonoAmount !== null &&
        groupAbonoAmount !== ''
      )
        ? Number(groupAbonoAmount)
        : (Number(abono_amount) || 0);
      const finalIsPartial = groupIsPartial !== undefined ? groupIsPartial : (is_partial || false);
      
      const supplierCheck = await query(`
        SELECT id, name FROM "${schema}".suppliers
        WHERE id = $1 AND is_active = true
        FOR SHARE
      `, [supplier_id]);
      const supplierName = assertSupplierIsActive(supplierCheck.rows, supplier_id).name;
      const groupTotal = items.reduce((sum, item) => sum + (Number(item.line_total) || 0), 0);

      if (!Number.isFinite(finalAbonoAmount) || finalAbonoAmount < 0) {
        throw new Error(`El abono del proveedor ${supplierName} no puede ser negativo o inválido`);
      }
      if (Math.abs(finalAbonoAmount * 100 - Math.round(finalAbonoAmount * 100)) > 1e-8) {
        const error = new Error(
          `El abono del proveedor ${supplierName} debe tener máximo dos decimales`
        );
        error.status = 400;
        throw error;
      }

      if (finalAbonoAmount > groupTotal) {
        throw new Error(`El abono del proveedor ${supplierName} no puede ser mayor al total`);
      }

      if (finalPaymentOption === 'pay_later' && finalAbonoAmount < groupTotal && !finalDueDate) {
        throw new Error(`La fecha de vencimiento es obligatoria para la cuenta del proveedor ${supplierName}`);
      }
      
      // ✅ Generar número de recepción con sufijo si hay múltiples proveedores
      let finalReceiptNumber;
      if (supplier_groups.length > 1) {
        finalReceiptNumber = `${receiptNumber}-${receiptCounter}`;
        receiptCounter++;
      } else {
        finalReceiptNumber = receiptNumber;
      }
      
      const receiptResult = await query(`
        INSERT INTO "${schema}".purchase_receipts (
          receipt_number,
          purchase_order_id,
          supplier_id,
          destination_warehouse_id,
          notes,
          created_by,
          status,
          total
        ) VALUES ($1, $2, $3, $4, $5, $6, 'completed', $7)
        RETURNING *
      `, [
        finalReceiptNumber,
        purchase_order_id,
        supplier_id,
        centralWarehouseId,
        notes || null,
        userId,
        groupTotal
      ]);
      
      const receipt = receiptResult.rows[0];
      createdReceipts.push(receipt);
      
      console.log(`✅ Recepción creada: ${finalReceiptNumber} - ${supplierName} - $${groupTotal}`);
      
      // ============================================================
      // CREAR CUENTA POR PAGAR CON SOPORTE PARA ABONOS
      // ============================================================
      
      // Determinar si es pago ahora o cuenta por pagar
      const isPaidNow = finalPaymentOption === 'pay_now';
      const abono = finalAbonoAmount;
      const hasAbono = abono > 0 && abono < groupTotal;
      
      // Calcular valores para la cuenta
      let accountStatus = 'pending';
      let paidAmount = 0;
      let balance = groupTotal;
      let accountInvoiceNumber = finalInvoiceNumber || finalReceiptNumber;
      
      // Si es pago ahora con abono parcial
      if (isPaidNow && hasAbono) {
        balance = groupTotal - abono;
        paidAmount = abono;
        accountStatus = balance === 0 ? 'paid' : 'pending';
        accountInvoiceNumber = finalInvoiceNumber || `${finalReceiptNumber}-P`;
      } 
      // Si es pago ahora sin abono (pago total)
      else if (isPaidNow && !hasAbono) {
        paidAmount = groupTotal;
        balance = 0;
        accountStatus = 'paid';
        accountInvoiceNumber = finalInvoiceNumber || finalReceiptNumber;
      } 
      // Si es cuenta por pagar (pay_later) con abono
      else if (!isPaidNow && hasAbono) {
        balance = groupTotal - abono;
        paidAmount = abono;
        accountStatus = balance === 0 ? 'paid' : 'pending';
        accountInvoiceNumber = finalInvoiceNumber || finalReceiptNumber;
      }
      // Si es cuenta por pagar sin abono
      else {
        balance = groupTotal;
        paidAmount = 0;
        accountStatus = 'pending';
        accountInvoiceNumber = finalInvoiceNumber || finalReceiptNumber;
      }
      
      // Crear la cuenta por pagar
      const accountResult = await query(`
        INSERT INTO "${schema}".accounts_payable (
          invoice_number,
          supplier_name,
          supplier_id,
          amount,
          paid_amount,
          balance,
          issue_date,
          due_date,
          status,
          type,
          description,
          category
        ) VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE, $7, $8, 'purchase', $9, 'inventory')
        RETURNING id
      `, [
        accountInvoiceNumber,
        supplierName,
        supplier_id,
        groupTotal,
        paidAmount,
        balance,
        finalDueDate,
        accountStatus,
        `Recepción #${finalReceiptNumber} - ${supplierName}`
      ]);
      
      const accountId = accountResult.rows[0].id;
      
      // Registrar pago si hay abono o pago completo
      let centralBoxId = null;
      let centralMovementId = null;
      let normalizedPaymentMethod = null;
      if (paidAmount > 0) {
        if (!finalPaymentMethod) {
          const error = new Error(
            `El método de pago es obligatorio para el pago/abono del proveedor ${supplierName}`
          );
          error.status = 400;
          throw error;
        }
        normalizedPaymentMethod = normalizePaymentMethod(finalPaymentMethod);
        const centralBox = await resolvePaymentBox({
          schemaName: schema,
          boxId: groupCashCentralBoxId ??
            req.body?.cash_central_box_id ??
            req.body?.cashCentralBoxId ??
            req.body?.boxId ??
            null,
          scope: groupCashCentralScope ??
            req.body?.cash_central_scope ??
            req.body?.cashCentralScope ??
            req.body?.scope ??
            null,
          branchId: groupPaymentBranchId ??
            req.body?.branch_id ??
            req.body?.branchId ??
            null,
          client
        });
        const paymentBranchId = centralBox?.scope_type === 'branch'
          ? Number(centralBox.branch_id)
          : null;
        if (paymentBranchId != null) {
          await resolveBranchScope(schema, req.user, paymentBranchId, (sql, params) =>
            query(sql, params)
          );
          await assertSufficientBranchBalance({
            schemaName: schema,
            boxId: centralBox.id,
            paymentMethod: normalizedPaymentMethod,
            amount: paidAmount,
            client
          });
        }
        if (centralBox) {
          const centralMovement = await registerExpense({
            schemaName: schema,
            boxId: centralBox.id,
            branchId: paymentBranchId,
            paymentMethod: normalizedPaymentMethod,
            amount: paidAmount,
            movementType: 'purchase_payment',
            sourceType: 'purchase_receipt',
            sourceId: String(receipt.id),
            purchaseReceiptId: receipt.id,
            userId,
            referenceNumber: finalPaymentReference || finalReceiptNumber,
            notes: `Pago de recepción ${finalReceiptNumber}`,
            idempotencyKey: `purchase_receipt:${receipt.id}:${normalizedPaymentMethod}:${paidAmount.toFixed(2)}`
          }, client);
          centralBoxId = centralBox.id;
          centralMovementId = centralMovement.movementId;
        }

        await query(`
          INSERT INTO "${schema}".accounts_payable_payments (
            payable_id,
            payment_date,
            amount,
            payment_method,
            reference_number,
            cash_central_box_id,
            central_movement_id,
            branch_id,
            idempotency_key
          ) VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7, $8)
        `, [
          accountId,
          paidAmount,
          normalizedPaymentMethod,
          finalPaymentReference || null,
          centralBoxId,
          centralMovementId,
          paymentBranchId,
          `purchase_receipt:${receipt.id}:${normalizedPaymentMethod}:${paidAmount.toFixed(2)}`
        ]);

        await query(`
          UPDATE "${schema}".purchase_receipts
          SET accounts_payable_id = $1,
              cash_central_box_id = $2,
              central_movement_id = $3,
              payment_method = $4,
              payment_reference = $5,
              paid_at = CASE WHEN $6::boolean THEN NOW() ELSE paid_at END,
              updated_at = NOW()
          WHERE id = $7
        `, [
          accountId,
          centralBoxId,
          centralMovementId,
          normalizedPaymentMethod,
          finalPaymentReference || null,
          balance === 0,
          receipt.id
        ]);
        Object.assign(receipt, {
          accounts_payable_id: accountId,
          cash_central_box_id: centralBoxId,
          central_movement_id: centralMovementId,
          payment_method: normalizedPaymentMethod,
          payment_reference: finalPaymentReference || null
        });
      } else {
        await query(`
          UPDATE "${schema}".purchase_receipts
          SET accounts_payable_id = $1, updated_at = NOW()
          WHERE id = $2
        `, [accountId, receipt.id]);
        receipt.accounts_payable_id = accountId;
      }
      
      // Si el saldo es 0, marcar como pagada
      if (balance === 0) {
        await query(`
          UPDATE "${schema}".accounts_payable
          SET status = 'paid',
              paid_date = NOW()
          WHERE id = $1
        `, [accountId]);
        
        // Actualizar recepción como pagada
        await query(`
          UPDATE "${schema}".purchase_receipts
          SET status = 'paid',
              payment_method = $1,
              payment_reference = $2,
              paid_at = NOW(),
              updated_at = NOW()
          WHERE id = $3
        `, [normalizedPaymentMethod || 'cash', finalPaymentReference || null, receipt.id]);
      } else if (isPaidNow && hasAbono) {
        await query(`
          UPDATE "${schema}".purchase_receipts
          SET notes = COALESCE(notes || '', '') || ' Abono parcial de ' || $1 || ' registrado.',
              updated_at = NOW()
          WHERE id = $2
        `, [Number(paidAmount).toFixed(2), receipt.id]);
      }
      
      console.log(`💰 Cuenta por pagar: ${accountInvoiceNumber} - ${supplierName} - Total: $${groupTotal} - Pagado: $${paidAmount} - Saldo: $${balance}`);
      
      // ============================================================
      // PROCESAR ITEMS
      // ============================================================
      for (const item of items) {
        const itemId = item.purchase_order_item_id;
        const quantity = Number(item.quantity) || 0;
        const unitCost = Number(item.unit_cost) || 0;
        const lineTotal = Number(item.line_total) || 0;
        
        let orderItemData = null;
        let productId = null;
        let productName = null;
        let rawMaterialId = null;
        let rawMaterialName = null;
        let itemCommId = null;
        let itemManId = null;
        
        if (orderType === 'COMMERCIAL') {
          const result = await query(`
            SELECT 
              poi.*,
              p.id as product_id,
              p.name as product_name,
              p.code as product_code,
              p.unit_cost as default_cost,
              p.barcode
            FROM "${schema}".purchase_order_items_comm poi
            LEFT JOIN "${schema}".products p ON poi.product_id = p.id
            WHERE poi.id = $1 AND poi.purchase_order_id = $2
            FOR UPDATE OF poi
          `, [itemId, purchase_order_id]);
          
          if (result.rows.length === 0) {
            throw new Error(`Item de orden ${itemId} no encontrado en purchase_order_items_comm`);
          }
          
          orderItemData = result.rows[0];
          productId = orderItemData.product_id;
          productName = orderItemData.product_name;
          itemCommId = itemId;
          
        } else if (orderType === 'MANUFACTURED') {
          const result = await query(`
            SELECT 
              poi.*,
              p.id as product_id,
              p.name as product_name,
              p.code as product_code,
              p.unit_cost as default_cost,
              p.barcode,
              rm.id as raw_material_id,
              rm.name as raw_material_name,
              rm.code as raw_material_code
            FROM "${schema}".purchase_order_items_man poi
            LEFT JOIN "${schema}".products p ON poi.product_id = p.id
            LEFT JOIN "${schema}".raw_materials rm ON poi.raw_material_id = rm.id
            WHERE poi.id = $1 AND poi.purchase_order_id = $2
            FOR UPDATE OF poi
          `, [itemId, purchase_order_id]);
          
          if (result.rows.length === 0) {
            throw new Error(`Item de orden ${itemId} no encontrado en purchase_order_items_man`);
          }
          
          orderItemData = result.rows[0];
          productId = orderItemData.product_id;
          productName = orderItemData.product_name;
          rawMaterialId = orderItemData.raw_material_id;
          rawMaterialName = orderItemData.raw_material_name;
          itemManId = itemId;
        }
        
        let receiptItemId = null;
        
        if (orderType === 'COMMERCIAL') {
          const receiptItemResult = await query(`
            INSERT INTO "${schema}".purchase_receipt_items_comm (
              receipt_id,
              purchase_order_item_comm_id,
              product_id,
              product_name,
              quantity,
              unit_cost,
              line_total,
              purchase_order_item_supplier_id,
              notes
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING id
          `, [
            receipt.id,
            itemCommId,
            productId,
            productName || 'Producto sin nombre',
            quantity,
            unitCost,
            lineTotal,
            null,
            item.notes || null
          ]);
          receiptItemId = receiptItemResult.rows[0].id;
          
        } else if (orderType === 'MANUFACTURED') {
          const receiptItemResult = await query(`
            INSERT INTO "${schema}".purchase_receipt_items_man (
              receipt_id,
              purchase_order_item_man_id,
              raw_material_id,
              raw_material_name,
              quantity,
              unit_cost,
              line_total,
              purchase_order_item_supplier_id,
              notes
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING id
          `, [
            receipt.id,
            itemManId,
            rawMaterialId,
            rawMaterialName || 'Materia prima sin nombre',
            quantity,
            unitCost,
            lineTotal,
            null,
            item.notes || null
          ]);
          receiptItemId = receiptItemResult.rows[0].id;
        }
        
        let supplierItemId = null;
        
        if (orderType === 'COMMERCIAL') {
          const checkResult = await findSupplierItemAssignment(
            query, schema, orderType, itemCommId, supplier_id
          );
          
          if (checkResult) {
            const updateResult = await query(`
              UPDATE "${schema}".purchase_order_item_suppliers
              SET 
                quantity = quantity + $1,
                received_qty = received_qty + $2,
                line_total = line_total + $3,
                updated_at = CURRENT_TIMESTAMP
              WHERE item_comm_id = $4 AND supplier_id = $5
              RETURNING id
            `, [
              quantity,
              quantity,
              lineTotal,
              itemCommId,
              supplier_id
            ]);
            supplierItemId = updateResult.rows[0]?.id;
          } else {
            const insertResult = await query(`
              INSERT INTO "${schema}".purchase_order_item_suppliers (
                item_comm_id,
                supplier_id,
                quantity,
                unit_cost,
                line_total,
                received_qty,
                notes
              ) VALUES ($1, $2, $3, $4, $5, $6, $7)
              RETURNING id
            `, [
              itemCommId,
              supplier_id,
              quantity,
              unitCost,
              lineTotal,
              quantity,
              `Recepción #${finalReceiptNumber} - ${item.notes || ''}`
            ]);
            supplierItemId = insertResult.rows[0]?.id;
          }
          
        } else if (orderType === 'MANUFACTURED') {
          const checkResult = await findSupplierItemAssignment(
            query, schema, orderType, itemManId, supplier_id
          );
          
          if (checkResult) {
            const updateResult = await query(`
              UPDATE "${schema}".purchase_order_item_suppliers
              SET 
                quantity = quantity + $1,
                received_qty = received_qty + $2,
                line_total = line_total + $3,
                updated_at = CURRENT_TIMESTAMP
              WHERE item_man_id = $4 AND supplier_id = $5
              RETURNING id
            `, [
              quantity,
              quantity,
              lineTotal,
              itemManId,
              supplier_id
            ]);
            supplierItemId = updateResult.rows[0]?.id;
          } else {
            const insertResult = await query(`
              INSERT INTO "${schema}".purchase_order_item_suppliers (
                item_man_id,
                supplier_id,
                quantity,
                unit_cost,
                line_total,
                received_qty,
                notes
              ) VALUES ($1, $2, $3, $4, $5, $6, $7)
              RETURNING id
            `, [
              itemManId,
              supplier_id,
              quantity,
              unitCost,
              lineTotal,
              quantity,
              `Recepción #${finalReceiptNumber} - ${item.notes || ''}`
            ]);
            supplierItemId = insertResult.rows[0]?.id;
          }
        }
        
        if (!supplierItemId) {
          throw new Error(`No se pudo guardar el item en purchase_order_item_suppliers`);
        }
        
        if (orderType === 'COMMERCIAL') {
          await query(`
            UPDATE "${schema}".purchase_receipt_items_comm
            SET purchase_order_item_supplier_id = $1
            WHERE id = $2
          `, [supplierItemId, receiptItemId]);
        } else {
          await query(`
            UPDATE "${schema}".purchase_receipt_items_man
            SET purchase_order_item_supplier_id = $1
            WHERE id = $2
          `, [supplierItemId, receiptItemId]);
        }
        
        if (orderType === 'COMMERCIAL') {
          await query(`
            UPDATE "${schema}".purchase_order_items_comm 
            SET received_qty = received_qty + $1,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
          `, [quantity, itemCommId]);
        } else {
          await query(`
            UPDATE "${schema}".purchase_order_items_man 
            SET received_qty = received_qty + $1,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = $2
          `, [quantity, itemManId]);
        }
        
        if (orderType === 'COMMERCIAL') {
          await updateProductSupplierHistory(schema, productId, supplier_id, unitCost, query);
        } else {
          await updateRawMaterialSupplierHistory(schema, rawMaterialId, supplier_id, unitCost, query);
        }
        
        if (orderType === 'COMMERCIAL') {
          await createProductInventoryMovement(
            schema,
            productId,
            quantity,
            unitCost,
            receipt.id,
            finalReceiptNumber,
            productName || 'Producto sin nombre',
            centralWarehouseId,
            client
          );

          // A receipt lot is tied to the warehouse where the goods were received.
          await query(`
            INSERT INTO "${schema}".fifo_lots (
              product_id,
              purchase_receipt_id,
              purchase_order_item_comm_id,
              warehouse_id,
              quantity,
              remaining_quantity,
              unit_cost,
              purchase_date,
              is_active
            ) VALUES ($1, $2, $3, $4, $5, $5, $6, CURRENT_DATE, true)
          `, [
            productId,
            receipt.id,
            itemCommId,
            centralWarehouseId,
            quantity,
            unitCost
          ]);
      
        } else {
          await createRawMaterialInventoryMovement(
            schema,
            rawMaterialId,
            quantity,
            unitCost,
            receipt.id,
            finalReceiptNumber,
            rawMaterialName || 'Materia prima sin nombre',
            centralWarehouseId,
            client,
            query
          );
        }
        
        allProcessedItems.push({
          product_id: orderType === 'MANUFACTURED' ? rawMaterialId : productId,
          product_name: orderType === 'MANUFACTURED' ? rawMaterialName : productName,
          quantity,
          unit_cost: unitCost,
          line_total: lineTotal,
          supplier_id,
          receipt_id: receipt.id,
          order_type: orderType
        });
      }
    }
    
    let pendingCount = 0;
    
    if (orderType === 'COMMERCIAL') {
      const pendingResult = await query(`
        SELECT COUNT(*) as pending
        FROM "${schema}".purchase_order_items_comm
        WHERE purchase_order_id = $1
          AND quantity > received_qty
      `, [purchase_order_id]);
      pendingCount = parseInt(pendingResult.rows[0].pending);
    } else {
      const pendingResult = await query(`
        SELECT COUNT(*) as pending
        FROM "${schema}".purchase_order_items_man
        WHERE purchase_order_id = $1
          AND quantity > received_qty
      `, [purchase_order_id]);
      pendingCount = parseInt(pendingResult.rows[0].pending);
    }
    
    if (pendingCount === 0) {
      await query(`
        UPDATE "${schema}".purchase_orders 
        SET 
          status = 'received', 
          received_at = CURRENT_TIMESTAMP,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = $1
      `, [purchase_order_id]);
    }
    
    const responseBody = {
      success: true,
      receipts: createdReceipts,
      items_processed: allProcessedItems.length,
      message: `Se crearon ${createdReceipts.length} recepción(es) para ${allProcessedItems.length} items - INVENTARIO ACTUALIZADO`,
      pending_items: pendingCount
    };
    await query(`
      UPDATE "${schema}".purchase_receipt_requests
      SET response = $2::jsonb, completed_at = NOW()
      WHERE request_key = $1
    `, [idempotencyKey, JSON.stringify(responseBody)]);
    await query('COMMIT');
    transactionStarted = false;
    
    try {
      const businessId = req.businessId || req.user?.businessId;
      if (businessId) {
        emitRealtimeOperation({
          businessId,
          operation: 'receipt',
          action: 'created',
          context: {
            purchaseOrderId: purchase_order_id,
            receiptIds: createdReceipts.map(receipt => receipt.id)
          }
        });
        const eventId = randomUUID();
        for (const entity of [
          'purchase_receipts',
          'purchase_orders',
          'inventory',
          'movements',
          'suppliers',
          'reports'
        ]) {
          emitToBusiness(businessId, 'data_changed', {
            eventId,
            entity,
            action: 'receipt_created'
          });
        }
      }
    } catch (socketError) {
      console.warn('⚠️ Error al emitir evento socket:', socketError.message);
    }
    
    res.status(201).json(responseBody);
    
  } catch (err) {
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('❌ Rollback de recepción falló:', rollbackError);
      }
    }
    console.error('❌ Error en POST /purchase-receipts:', err);
    res.status(err.status || 500).json({
      error: err.message,
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  } finally {
    if (client) client.release();
  }
});

// ============================================================
// DELETE /api/purchase-receipts/:id
// Eliminar una recepción (solo si está en draft)
// ============================================================
router.delete(
  '/:id',
  authMiddleware,
  requireFeatureAction('suppliers.receiving', 'delete'),
  async (req, res) => {
  try {
    const { id } = req.params;
    const schema = await getSchemaName(req);
    
    const checkResult = await query(`
      SELECT status, receipt_number FROM "${schema}".purchase_receipts WHERE id = $1
    `, [id]);
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json({ error: 'Recepción no encontrada' });
    }
    
    if (checkResult.rows[0].status !== 'draft') {
      return res.status(400).json({ error: 'Solo se pueden eliminar recepciones en borrador' });
    }
    
    await query(`
      DELETE FROM "${schema}".purchase_receipts WHERE id = $1
    `, [id]);
    
    res.json({ 
      success: true, 
      message: `Recepción ${checkResult.rows[0].receipt_number} eliminada correctamente` 
    });
  } catch (err) {
    console.error('Error en DELETE /purchase-receipts/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// GET /api/purchase-receipts/stats
// Estadísticas de recepciones
// ============================================================
router.get('/stats', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    
    const result = await query(`
      SELECT 
        COUNT(*) as total_recepciones,
        COUNT(CASE WHEN status = 'completed' THEN 1 END) as completadas,
        COUNT(CASE WHEN status = 'draft' THEN 1 END) as borradores,
        COALESCE(SUM(total), 0) as total_mercaderia,
        COUNT(DISTINCT supplier_id) as proveedores_activos
      FROM "${schema}".purchase_receipts
    `);
    
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error en GET /purchase-receipts/stats:', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;