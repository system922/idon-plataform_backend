import express from 'express';
import { query, getClient } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  appendBranchCondition,
  resolveBranchScope,
} from '../utils/branchScope.js';
import {
  normalizePaymentMethod,
  assertSufficientBranchBalance,
  registerExpense,
  resolvePaymentBox
} from '../services/cashCentralService.js';

const router = express.Router();

async function getRequestedBranchScope(req, schema) {
  if (req.query.branch_id === undefined) return null;
  return resolveBranchScope(schema, req.user, req.query.branch_id);
}

function appendPayableBranchCondition(scope, params) {
  if (!scope) return null;
  const condition = appendBranchCondition('p', scope, params);
  if (!condition) return null;
  if (scope.branchId == null && Array.isArray(scope.branchIds)) {
    return `(${condition} OR p.branch_id IS NULL)`;
  }
  return condition;
}

/**
 * GET /api/accounting/payable
 * Lista todas las cuentas por pagar
 */
router.get('/payable', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const branchScope = await getRequestedBranchScope(req, schema);
    const { page = 1, limit = 20, search = '', status = 'all', type = 'all' } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereConditions = [];
    let params = [];
    let paramIndex = 1;

    if (search) {
      whereConditions.push(`(p.name ILIKE $${paramIndex} OR p.invoice_number ILIKE $${paramIndex} OR p.supplier_name ILIKE $${paramIndex})`);
      params.push(`%${search}%`);
      paramIndex++;
    }

    if (status === 'pending') {
      whereConditions.push(`p.status = 'pending'`);
    } else if (status === 'paid') {
      whereConditions.push(`p.status = 'paid'`);
    } else if (status === 'overdue') {
      whereConditions.push(`p.status = 'pending' AND p.due_date < NOW()`);
    }

    if (type !== 'all') {
      whereConditions.push(`p.type = $${paramIndex}`);
      params.push(type);
      paramIndex++;
    }

    const branchCondition = appendPayableBranchCondition(branchScope, params);
    if (branchCondition) paramIndex = params.length + 1;
    if (branchCondition) whereConditions.push(branchCondition);
    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    // Total de registros
    const countResult = await query(`
      SELECT COUNT(*) as total 
      FROM "${schema}".accounts_payable p
      ${whereClause}
    `, params);
    const total = parseInt(countResult.rows[0].total);

    // Obtener cuentas por pagar
    const result = await query(`
      SELECT 
        p.id,
        p.invoice_number,
        p.supplier_name,
        p.supplier_id,
        p.amount,
        p.paid_amount,
        p.balance,
        p.issue_date,
        p.due_date,
        p.paid_date,
        p.status,
        p.type,
        p.description,
        p.category,
        p.notes,
        p.branch_id,
        p.created_at,
        p.updated_at,
        CASE 
          WHEN p.status = 'pending' AND p.due_date < NOW() THEN 
            EXTRACT(DAY FROM (NOW() - p.due_date))::int
          ELSE 0
        END as days_overdue,
        CASE 
          WHEN p.status = 'pending' AND p.due_date < NOW() THEN 'overdue'
          WHEN p.status = 'pending' THEN 'pending'
          ELSE 'paid'
        END as payable_status
      FROM "${schema}".accounts_payable p
      ${whereClause}
      ORDER BY 
        CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END,
        p.due_date ASC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `, [...params, parseInt(limit), offset]);

    // Calcular resumen
    const summaryParams = [];
    const summaryBranchCondition = appendPayableBranchCondition(branchScope, summaryParams);
    const summary = await query(`
      SELECT 
        COALESCE(SUM(CASE WHEN p.status = 'pending' THEN p.balance ELSE 0 END), 0) as total_pending,
        COALESCE(SUM(CASE WHEN p.status = 'pending' AND p.due_date < NOW() THEN p.balance ELSE 0 END), 0) as total_overdue,
        COALESCE(SUM(CASE WHEN p.status = 'paid' THEN p.amount ELSE 0 END), 0) as total_paid,
        COUNT(CASE WHEN p.status = 'pending' THEN 1 END) as pending_count,
        COUNT(CASE WHEN p.status = 'paid' THEN 1 END) as paid_count,
        COUNT(CASE WHEN p.status = 'pending' AND p.due_date < NOW() THEN 1 END) as overdue_count
      FROM "${schema}".accounts_payable p
      ${summaryBranchCondition ? `WHERE ${summaryBranchCondition}` : ''}
    `, summaryParams);

    res.json({
      success: true,
      data: result.rows,
      summary: summary.rows[0],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (err) {
    console.error('Error al listar cuentas por pagar:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/accounting/payable/:id
 * Obtiene detalle de una cuenta por pagar específica
 */
router.get('/payable/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;

    const result = await query(`
      SELECT 
        p.*,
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
          WHERE pp.payable_id = p.id
        ), '[]'::json) as payments
      FROM "${schema}".accounts_payable p
      WHERE p.id = $1
    `, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    }

    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Error al obtener detalle:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/accounting/payable
 * Crea una nueva cuenta por pagar
 */
router.post('/payable', authMiddleware, async (req, res) => {
  const client = await getClient();
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const branchId = Number(req.branchId || req.user?.branchId);
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      return res.status(400).json({ success: false, error: 'Valid branch context required' });
    }
    const branchScope = await resolveBranchScope(schema, req.user, String(branchId));
    const requestedBranchId = req.body?.branch_id ?? req.body?.branchId;
    if (
      requestedBranchId !== undefined &&
      String(requestedBranchId) !== String(branchId)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Payable branch must match the validated active branch context'
      });
    }

    const {
      invoice_number,
      supplier_name,
      supplier_id,
      amount,
      issue_date,
      due_date,
      type,
      description,
      category,
      notes
    } = req.body;

    if (!supplier_name || !amount || !due_date) {
      return res.status(400).json({ success: false, error: 'Proveedor, monto y fecha de vencimiento son requeridos' });
    }

    await client.query('BEGIN');

    const result = await client.query(`
      INSERT INTO "${schema}".accounts_payable
        (invoice_number, supplier_name, supplier_id, amount, paid_amount, balance,
         issue_date, due_date, status, type, description, category, notes, branch_id, created_at)
      VALUES ($1, $2, $3, $4, 0, $4, $5, $6, 'pending', $7, $8, $9, $10, $11, NOW())
      RETURNING *
    `, [invoice_number || null, supplier_name, supplier_id || null, amount, issue_date || new Date(), due_date, type || 'purchase', description || null, category || null, notes || null, branchScope.branchId]);

    await client.query('COMMIT');

    res.status(201).json({
      success: true,
      data: result.rows[0],
      message: 'Cuenta por pagar creada exitosamente'
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error al crear cuenta:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

/**
 * POST /api/accounting/payable/:id/register-payment
 * Registra un pago para una cuenta por pagar
 */
router.post('/payable/:id/register-payment', authMiddleware, async (req, res) => {
  const client = await getClient();
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;
    const {
      payment_method,
      amount,
      reference_number,
      payment_date,
      cash_central_box_id,
      cashCentralBoxId,
      cash_central_scope,
      cashCentralScope,
      scope,
      branch_id: requestedBranchIdSnake,
      branchId: requestedBranchIdCamel,
      boxId
    } = req.body;

    const paymentAmount = Number(amount);
    if (!payment_method || !Number.isFinite(paymentAmount) || paymentAmount <= 0) {
      return res.status(400).json({ success: false, error: 'Monto y método de pago requeridos' });
    }
    if (Math.abs(paymentAmount * 100 - Math.round(paymentAmount * 100)) > 1e-8) {
      return res.status(400).json({
        success: false,
        error: 'El monto debe tener máximo dos decimales'
      });
    }
    const normalizedPaymentMethod = normalizePaymentMethod(payment_method);
    const requestedBoxId = cash_central_box_id ?? cashCentralBoxId ?? boxId ?? null;
    const requestedScope = cash_central_scope ?? cashCentralScope ?? scope ?? null;
    const requestedBranchId = requestedBranchIdSnake ?? requestedBranchIdCamel ?? null;
    const rawIdempotencyKey = req.get('Idempotency-Key') ||
      req.body?.idempotencyKey || null;
    if (rawIdempotencyKey != null &&
        !/^[A-Za-z0-9._:-]{1,100}$/.test(String(rawIdempotencyKey))) {
      return res.status(400).json({ success: false, error: 'Idempotency-Key inválida' });
    }
    const idempotencyKey = rawIdempotencyKey == null
      ? null
      : String(rawIdempotencyKey);

    await client.query('BEGIN');
    transactionStarted = true;

    if (idempotencyKey) {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${schema}:accounts-payable-payment:${idempotencyKey}`]
      );
      const priorResult = await client.query(`
        SELECT pp.id, pp.payable_id, pp.amount, pp.payment_method,
               pp.reference_number, pp.cash_central_box_id,
               pp.central_movement_id, pp.branch_id, cb.scope_type
        FROM "${schema}".accounts_payable_payments pp
        LEFT JOIN "${schema}".cash_central_boxes cb
          ON cb.id = pp.cash_central_box_id
        WHERE pp.idempotency_key = $1
        FOR UPDATE OF pp
      `, [idempotencyKey]);
      if (priorResult.rows.length) {
        const prior = priorResult.rows[0];
        const payloadMatches =
          Number(prior.payable_id) === Number(id) &&
          Math.round(Number(prior.amount) * 100) === Math.round(paymentAmount * 100) &&
          prior.payment_method === normalizedPaymentMethod &&
          (prior.reference_number || null) === (reference_number || null) &&
          (requestedBoxId == null || String(prior.cash_central_box_id) === String(requestedBoxId)) &&
          (requestedBranchId == null || Number(prior.branch_id) === Number(requestedBranchId)) &&
          (requestedScope == null || prior.scope_type === requestedScope);
        if (!payloadMatches) {
          await client.query('ROLLBACK');
          transactionStarted = false;
          return res.status(409).json({
            success: false,
            error: 'La clave de idempotencia ya fue usada con otro pago'
          });
        }
        const balanceResult = await client.query(
          `SELECT balance FROM "${schema}".accounts_payable WHERE id = $1`,
          [id]
        );
        await client.query('COMMIT');
        transactionStarted = false;
        return res.json({
          success: true,
          message: 'Pago ya registrado',
          data: {
            paymentId: prior.id,
            cashCentralBoxId: prior.cash_central_box_id,
            centralMovementId: prior.central_movement_id,
            branchId: prior.branch_id,
            pendingBalance: Number(balanceResult.rows[0]?.balance || 0),
            idempotent: true
          }
        });
      }
    }

    // Verificar la cuenta
    const payableResult = await client.query(`
      SELECT id, balance, status, branch_id
      FROM "${schema}".accounts_payable
      WHERE id = $1
      FOR UPDATE
    `, [id]);

    if (payableResult.rows.length === 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    }

    const payable = payableResult.rows[0];

    if (payable.status === 'paid') {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).json({ success: false, error: 'Esta cuenta ya ha sido pagada' });
    }

    if (paymentAmount > Number(payable.balance)) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).json({ success: false, error: 'El monto excede el saldo pendiente' });
    }

    const centralBox = await resolvePaymentBox({
      schemaName: schema,
      boxId: requestedBoxId,
      scope: requestedScope,
      branchId: requestedBranchId,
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
        paymentMethod: normalizedPaymentMethod,
        amount: paymentAmount,
        client
      });
    }

    // Registrar el pago
    const paymentResult = await client.query(`
      INSERT INTO "${schema}".accounts_payable_payments
        (payable_id, payment_date, amount, payment_method, reference_number,
         cash_central_box_id, central_movement_id, branch_id, idempotency_key)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING id
    `, [
      id,
      payment_date || new Date(),
      paymentAmount,
      normalizedPaymentMethod,
      reference_number || null,
      centralBox?.id || null,
      null,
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
        paymentMethod: normalizedPaymentMethod,
        amount: paymentAmount,
        movementType: 'purchase_payment',
        sourceType: 'accounts_payable_payment',
        sourceId: String(paymentId),
        userId: req.user?.userId || req.user?.id || null,
        referenceNumber: reference_number || null,
        notes: `Pago de cuenta por pagar ${id}`,
        idempotencyKey: `accounts_payable_payment:${paymentId}:${normalizedPaymentMethod}`
      }, client);
      centralMovementId = movement.movementId;
      await client.query(`
        UPDATE "${schema}".accounts_payable_payments
        SET cash_central_box_id = $1,
            central_movement_id = $2
        WHERE id = $3
      `, [centralBox.id, centralMovementId, paymentId]);
    }

    // Actualizar la cuenta
    const newPaidAmount = Number(payable.balance) - paymentAmount;
    const newStatus = newPaidAmount === 0 ? 'paid' : 'pending';
    const paidDate = newPaidAmount === 0 ? new Date() : null;

    await client.query(`
      UPDATE "${schema}".accounts_payable
      SET paid_amount = paid_amount + $1,
          balance = balance - $1,
          status = $2,
          paid_date = COALESCE($3, paid_date),
          updated_at = NOW()
      WHERE id = $4
    `, [paymentAmount, newStatus, paidDate, id]);

    await client.query('COMMIT');
    transactionStarted = false;

    res.json({
      success: true,
      message: 'Pago registrado exitosamente',
      data: {
        paymentId,
        cashCentralBoxId: centralBox?.id || null,
        centralMovementId,
        paymentMethod: normalizedPaymentMethod,
        branchId,
        pendingBalance: newPaidAmount,
        idempotent: false
      }
    });
  } catch (err) {
    if (transactionStarted) await client.query('ROLLBACK').catch(() => {});
    console.error('Error al registrar pago:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
});

/**
 * DELETE /api/accounting/payable/:id
 * Elimina una cuenta por pagar
 */
router.delete('/payable/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;

    const result = await query(`
      DELETE FROM "${schema}".accounts_payable WHERE id = $1 RETURNING id
    `, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    }

    res.json({ success: true, message: 'Cuenta eliminada exitosamente' });
  } catch (err) {
    console.error('Error al eliminar cuenta:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/accounting/payable/suppliers
 * Lista proveedores para autocompletar
 */
router.get('/payable/suppliers', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const branchScope = await getRequestedBranchScope(req, schema);
    const params = [];
    const branchCondition = appendPayableBranchCondition(branchScope, params);
    const result = await query(`
      SELECT DISTINCT supplier_name, supplier_id
      FROM "${schema}".accounts_payable p
      WHERE p.supplier_name IS NOT NULL
        ${branchCondition ? `AND ${branchCondition}` : ''}
      ORDER BY supplier_name ASC
      LIMIT 50
    `, params);

    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('Error al listar proveedores:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

export default router;