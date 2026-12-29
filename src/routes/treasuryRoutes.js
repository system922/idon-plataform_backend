import express from 'express';
import { query } from '../config/database.js';
import {
  confirmReconciliation,
  createReconciliation,
  getBalance,
  getBranchReconciliation,
  getBusinessConsolidated,
  getBusinessReconciliation,
  getMovements,
  normalizePaymentMethod,
  registerMovement,
  registerTransfer,
  updateReconciliation,
  voidMovement,
} from '../services/cashCentralService.js';
import { getFifoUtilityDashboard } from '../services/fifoUtilityDashboardService.js';
import {
  requireAnyFeatureAction,
  requireFeatureAction,
} from '../middleware/requireFeatureAction.js';
import { requireTreasuryScope } from '../middleware/requireTreasuryScope.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { resolveTenantContext } from '../utils/tenantHelper.js';
import { emitRealtimeOperation } from '../socket.js';

const router = express.Router();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const allowedMovementTypes = new Set([
  'manual',
  'manual_income',
  'manual_expense',
  'income',
  'expense',
  'withdrawal',
]);

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export async function schemaFor(req, getTenantContext = resolveTenantContext) {
  const context = await getTenantContext(req);
  const schema = quoteTenantSchema(context?.schemaName);
  if (!schema) throw httpError(403, 'Business context required');
  req.businessId = context.businessId;
  req.schemaName = context.schemaName;
  req.schema = context.schemaName;
  return schema;
}

function readUuid(value, label) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw httpError(400, `${label} inválido`);
  }
  return value;
}

function readDate(value, label) {
  if (value == null || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw httpError(400, `${label} inválida`);
  return date.toISOString();
}

function readDateOnly(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw httpError(400, `${label} debe tener formato YYYY-MM-DD`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw httpError(400, `${label} inválida`);
  }
  return value;
}

function readPagination(queryParams) {
  const limit = queryParams.limit == null ? 100 : Number(queryParams.limit);
  const offset = queryParams.offset == null ? 0 : Number(queryParams.offset);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
      !Number.isSafeInteger(offset) || offset < 0) {
    throw httpError(400, 'Paginación inválida');
  }
  return { limit, offset };
}

function readAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 ||
      Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-8) {
    throw httpError(400, 'El monto debe ser mayor que cero y tener máximo dos decimales');
  }
  return Math.round(amount * 100) / 100;
}

function readIdempotencyKey(req) {
  const key = req.get('Idempotency-Key') || req.body?.idempotencyKey || null;
  if (key != null && !/^[A-Za-z0-9._:-]{1,100}$/.test(String(key))) {
    throw httpError(400, 'Idempotency-Key inválida');
  }
  return key == null ? null : String(key);
}

export function parseManualMovementPayload(body, idempotencyKey = null) {
  const direction = body?.direction;
  const movementType = String(body?.movementType || '').trim().toLowerCase();
  if (!['in', 'out'].includes(direction)) {
    throw httpError(400, 'direction debe ser in u out');
  }
  if (!allowedMovementTypes.has(movementType)) {
    throw httpError(400, 'Tipo de movimiento manual no soportado');
  }
  if ((movementType === 'withdrawal' && direction !== 'out') ||
      (['income', 'manual_income'].includes(movementType) && direction !== 'in') ||
      (['expense', 'manual_expense'].includes(movementType) && direction !== 'out')) {
    throw httpError(400, 'La dirección no coincide con el tipo de movimiento');
  }
  const withdrawalSubtype = body?.withdrawalSubtype || null;
  if (movementType === 'withdrawal' &&
      !['owner_withdrawal', 'bank_deposit'].includes(withdrawalSubtype)) {
    throw httpError(400, 'withdrawalSubtype inválido o requerido para retiros');
  }
  if (movementType !== 'withdrawal' && withdrawalSubtype != null) {
    throw httpError(400, 'withdrawalSubtype solo aplica a retiros');
  }
  return {
    direction,
    movementType,
    paymentMethod: normalizePaymentMethod(body?.paymentMethod),
    amount: readAmount(body?.amount),
    withdrawalSubtype,
    idempotencyKey,
  };
}

export function parseTransferMethods(body) {
  if (body?.methods !== undefined && !Array.isArray(body.methods)) {
    throw httpError(400, 'methods debe ser una lista de métodos de pago');
  }
  const methodsInput = Array.isArray(body?.methods)
    ? body.methods
    : [{ paymentMethod: body?.paymentMethod, amount: body?.amount }];
  if (!methodsInput.length || methodsInput.length > 4) {
    throw httpError(400, 'Debe ingresar entre uno y cuatro métodos de pago');
  }
  const seenMethods = new Set();
  const methods = methodsInput.map(item => {
    const paymentMethod = normalizePaymentMethod(item?.paymentMethod);
    if (seenMethods.has(paymentMethod)) {
      throw httpError(400, 'No se puede repetir un método de pago en la transferencia');
    }
    seenMethods.add(paymentMethod);
    return {
      paymentMethod,
      amount: readAmount(item?.amount),
    };
  });
  const totalCents = methods.reduce(
    (total, method) => total + Math.round(method.amount * 100),
    0
  );
  return { methods, amount: totalCents / 100 };
}

function asyncRoute(handler) {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (error) {
      if (error.status) {
        const body = { error: error.message };
        if (error.code === 'RECONCILIATION_CLOSED_ACTIVITY') {
          body.code = error.code;
          body.details = error.details;
        }
        return res.status(error.status).json(body);
      }
      if (error.code === '23505') {
        return res.status(409).json({ error: 'El recurso ya existe' });
      }
      if (error.code === '22P02' || error.code === '22023') {
        return res.status(400).json({ error: 'Parámetros inválidos' });
      }
      return next(error);
    }
  };
}

function scopedReconciliationAction(action, options = {}) {
  return (req, res, next) => {
    const scopeType = req.treasuryScope?.box?.scope_type ||
      req.treasuryScope?.scopeType;
    const feature = scopeType === 'business'
      ? 'treasury.reconcile_business'
      : 'treasury.reconcile_branch';
    return requireFeatureAction(feature, action, options)(req, res, next);
  };
}

function emitTreasuryEvent(req, operation, action, branchIds, context = {}) {
  return emitRealtimeOperation({
    businessId: req.businessId || req.user?.businessId,
    branchIds,
    operation,
    action,
    context,
  });
}

function requireExplicitPaymentScope(req, res, next) {
  if (!['business', 'branch'].includes(req.query.scope)) {
    return res.status(400).json({ error: 'Scope de caja inválido' });
  }
  next();
}

router.get(
  '/boxes',
  requireFeatureAction('treasury.boxes', 'read'),
  requireTreasuryScope({ scopeFromRequest: true }),
  asyncRoute(createBoxesHandler())
);

export function createBoxesHandler({
  getSchema = schemaFor,
  dbQuery = query,
} = {}) {
  return async (req, res) => {
    const schema = await getSchema(req);
    const requestedScope = req.query.scope || null;
    if (requestedScope && !['business', 'branch'].includes(requestedScope)) {
      throw httpError(400, 'Scope de caja inválido');
    }
    if (requestedScope === 'business' && req.treasuryScope.branchId != null) {
      throw httpError(400, 'Una caja BUSINESS no se filtra por sucursal');
    }
    const { rows } = await dbQuery(
      `SELECT box.id, box.branch_id, box.scope_type, box.code, box.name,
              box.is_active, box.opening_date, box.opening_balance,
              (box.opening_balance + COALESCE(movements.net, 0))::numeric AS current_balance,
              box.created_at, box.updated_at
       FROM ${schema}.cash_central_boxes AS box
       LEFT JOIN (
         SELECT box_id,
                SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END) AS net
         FROM ${schema}.cash_central_movements
         WHERE status = 'posted'
         GROUP BY box_id
       ) AS movements ON movements.box_id = box.id
       WHERE ($1::text IS NULL OR box.scope_type = $1)
         AND ($2::integer IS NULL OR box.branch_id = $2)
       ORDER BY box.scope_type, box.branch_id NULLS FIRST, box.code`,
      [
        requestedScope,
        requestedScope === 'business'
          ? null
          : req.treasuryScope.branchId,
      ]
    );
    res.json({ boxes: rows });
  };
}

router.get(
  '/payment-options',
  requireFeatureAction('treasury.boxes', 'read'),
  requireExplicitPaymentScope,
  requireTreasuryScope({ scopeFromRequest: true }),
  asyncRoute(createPaymentOptionsHandler())
);

router.get(
  '/balance',
  requireFeatureAction('treasury.boxes', 'read'),
  requireTreasuryScope(),
  asyncRoute(createBoxBalanceHandler())
);

export function createBoxBalanceHandler({
  getSchema = schemaFor,
  getBalanceForBox = getBalance,
} = {}) {
  return async (req, res) => {
    await getSchema(req);
    const box = req.treasuryScope?.box;
    if (!box) throw httpError(400, 'boxId es requerido');
    const balance = await getBalanceForBox({
      schemaName: req.schemaName,
      boxId: box.id,
    });
    res.json(balance);
  };
}

export function createPaymentOptionsHandler({
  getSchema = schemaFor,
  dbQuery = query,
  getBalanceForBox = getBalance,
} = {}) {
  return async (req, res) => {
    const schema = await getSchema(req);
    const scope = req.query.scope || 'business';
    if (!['business', 'branch'].includes(scope)) {
      throw httpError(400, 'Scope de caja inválido');
    }
    const branchId = req.treasuryScope.branchId;
    if (scope === 'branch' && branchId == null) {
      throw httpError(400, 'Sucursal requerida para opciones de pago');
    }
    const { rows: boxes } = await dbQuery(
      `SELECT id, branch_id, scope_type, code, name, is_active,
              opening_balance
       FROM ${schema}.cash_central_boxes
       WHERE is_active = TRUE
         AND scope_type = $1
         AND ($2::integer IS NULL OR branch_id = $2)
       ORDER BY code`,
      [scope, scope === 'branch' ? branchId : null]
    );
    const boxesWithBalance = await Promise.all(boxes.map(async box => ({
      ...box,
      balance: await getBalanceForBox({
        schemaName: req.schemaName,
        boxId: box.id,
      })
    })));

    let emissionPoints = [];
    if (scope === 'branch') {
      const { rows } = await dbQuery(
        `SELECT ep.id, ep.code, ep.description, ep.is_default, ep.active,
                NOT EXISTS (
                  SELECT 1
                  FROM ${schema}.cash_register_sessions crs
                  WHERE crs.emission_point_id = ep.id
                    AND crs.status = 'open'
                    AND crs.opened_by <> $2
                ) AS available
         FROM ${schema}.emission_points ep
         WHERE ep.branch_id = $1
           AND ep.active = TRUE
         ORDER BY ep.is_default DESC, ep.id`,
        [branchId, req.user?.userId || req.user?.id || null]
      );
      emissionPoints = rows;
    }

    res.json({ boxes: boxesWithBalance, emissionPoints });
  };
}

router.post(
  '/boxes',
  requireFeatureAction('treasury.boxes', 'create'),
  requireTreasuryScope({ scopeFromRequest: true }),
  asyncRoute(async (req, res) => {
    const schema = await schemaFor(req);
    const scope = req.body?.scope || req.body?.scopeType;
    const branchId = req.treasuryScope.branchId;
    const code = String(req.body?.code || '').trim();
    const name = String(req.body?.name || '').trim();
    const openingBalance = Number(req.body?.openingBalance ?? 0);
    if (!['business', 'branch'].includes(scope)) {
      throw httpError(400, 'Scope debe ser business o branch');
    }
    if (!code || code.length > 30 || !name || name.length > 150) {
      throw httpError(400, 'Código (máximo 30) y nombre (máximo 150) son requeridos');
    }
    if (scope === 'branch' && branchId == null) {
      throw httpError(400, 'Sucursal requerida para una caja branch');
    }
    if (scope === 'business' && req.body?.branchId != null) {
      throw httpError(400, 'Una caja business no puede tener sucursal');
    }
    if (!Number.isFinite(openingBalance) || openingBalance < 0 ||
        Math.abs(openingBalance * 100 - Math.round(openingBalance * 100)) > 1e-8) {
      throw httpError(400, 'Saldo inicial inválido');
    }
    if (scope === 'branch') {
      const { rows } = await query(
        `SELECT id FROM ${schema}.branches WHERE id = $1 AND active = TRUE LIMIT 1`,
        [branchId]
      );
      if (!rows.length) throw httpError(404, 'Sucursal no encontrada o inactiva');
    }
    const { rows } = await query(
      `INSERT INTO ${schema}.cash_central_boxes (
         branch_id, scope_type, code, name, is_active, opening_date,
         opening_balance, created_by
       ) VALUES ($1,$2,$3,$4,TRUE,$5,$6,$7)
       RETURNING id, branch_id, scope_type, code, name, is_active,
                 opening_date, opening_balance, created_at, updated_at`,
      [
        scope === 'business' ? null : branchId,
        scope,
        code,
        name,
        req.body?.openingDate || null,
        openingBalance,
        req.user?.userId || req.user?.id || null,
      ]
    );
    const box = rows[0];
    emitTreasuryEvent(
      req,
      'treasury_box',
      'created',
      box.branch_id == null ? [] : [Number(box.branch_id)],
      { boxId: box.id }
    );
    res.status(201).json({ box });
  })
);

router.patch(
  '/boxes/:boxId',
  requireFeatureAction('treasury.boxes', 'update'),
  requireTreasuryScope({ boxIdParam: 'boxId' }),
  asyncRoute(async (req, res) => {
    const schema = await schemaFor(req);
    const boxId = readUuid(req.params.boxId, 'Caja');
    const updates = [];
    const values = [];
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name || name.length > 150) throw httpError(400, 'Nombre inválido');
      values.push(name);
      updates.push(`name = $${values.length}`);
    }
    if (req.body?.isActive !== undefined) {
      if (typeof req.body.isActive !== 'boolean') {
        throw httpError(400, 'isActive debe ser booleano');
      }
      values.push(req.body.isActive);
      updates.push(`is_active = $${values.length}`);
    }
    if (!updates.length) throw httpError(400, 'No hay campos de caja para actualizar');
    updates.push('updated_at = NOW()');
    values.push(boxId);
    const { rows } = await query(
      `UPDATE ${schema}.cash_central_boxes
       SET ${updates.join(', ')}
       WHERE id = $${values.length}
       RETURNING id, branch_id, scope_type, code, name, is_active,
                 opening_date, opening_balance, created_at, updated_at`,
      values
    );
    if (!rows.length) throw httpError(404, 'Caja central no encontrada');
    const box = rows[0];
    emitTreasuryEvent(
      req,
      'treasury_box',
      'updated',
      box.branch_id == null ? [] : [Number(box.branch_id)],
      { boxId: box.id }
    );
    res.json({ box });
  })
);

router.post(
  '/movements',
  requireFeatureAction('treasury.movements', 'create'),
  requireTreasuryScope(),
  asyncRoute(async (req, res) => {
    const box = req.treasuryScope.box;
    if (!box) throw httpError(400, 'boxId es requerido');
    const movement = parseManualMovementPayload(
      req.body,
      readIdempotencyKey(req)
    );
    const result = await registerMovement({
      schemaName: req.schemaName,
      boxId: box.id,
      branchId: box.branch_id == null ? null : Number(box.branch_id),
      direction: movement.direction,
      paymentMethod: movement.paymentMethod,
      amount: movement.amount,
      movementType: movement.movementType,
      withdrawalSubtype: movement.withdrawalSubtype,
      sourceType: 'treasury_manual',
      referenceNumber: req.body?.referenceNumber || null,
      userId: req.user?.userId || req.user?.id || null,
      notes: req.body?.notes || null,
      idempotencyKey: movement.idempotencyKey,
    });
    if (!result.idempotent) {
      emitTreasuryEvent(
        req,
        'treasury_movement_posted',
        'posted',
        box.branch_id == null ? [] : [Number(box.branch_id)],
        { movementId: result.movementId, boxId: result.boxId }
      );
    }
    res.status(result.idempotent ? 200 : 201).json(result);
  })
);

router.get(
  '/movements',
  requireFeatureAction('treasury.movements', 'read'),
  requireTreasuryScope(),
  asyncRoute(async (req, res) => {
    const { limit, offset } = readPagination(req.query);
    const from = readDate(req.query.from, 'Fecha desde');
    const to = readDate(req.query.to, 'Fecha hasta');
    const box = req.treasuryScope.box;
    const branchId = box
      ? (box.branch_id == null ? null : Number(box.branch_id))
      : req.treasuryScope.branchId;
    const result = await getMovements({
      schemaName: req.schemaName,
      boxId: box?.id || null,
      branchId,
      method: req.query.method || null,
      type: req.query.type || null,
      from,
      to,
      limit,
      offset,
    });
    res.json(result);
  })
);

router.post(
  '/movements/:movementId/void',
  requireFeatureAction('treasury.movements', 'update'),
  requireTreasuryScope({ movementIdParam: 'movementId' }),
  asyncRoute(async (req, res) => {
    const movementId = readUuid(req.params.movementId, 'Movimiento');
    const result = await voidMovement({
      schemaName: req.schemaName,
      movementId,
      userId: req.user?.userId || req.user?.id || null,
      notes: req.body?.notes || null,
    });
    emitTreasuryEvent(
      req,
      'treasury_movement',
      'voided',
      req.treasuryScope.branchId == null ? [] : [req.treasuryScope.branchId],
      { movementId }
    );
    res.json(result);
  })
);

router.post(
  '/transfers',
  requireFeatureAction('treasury.movements', 'create'),
  requireTreasuryScope({ businessWideOnly: true }),
  asyncRoute(async (req, res) => {
    const sourceBoxId = readUuid(req.body?.sourceBoxId, 'Caja origen');
    const destinationBoxId = readUuid(req.body?.destinationBoxId, 'Caja destino');
    if (sourceBoxId === destinationBoxId) {
      throw httpError(400, 'Las cajas origen y destino deben ser diferentes');
    }
    const transfer = parseTransferMethods(req.body);
    const idempotencyKey = readIdempotencyKey(req);
    const branchId = req.body?.branchId == null
      ? null
      : Number(req.body.branchId);
    if (branchId != null && (!Number.isSafeInteger(branchId) || branchId <= 0)) {
      throw httpError(400, 'Sucursal inválida');
    }
    const result = await registerTransfer({
      schemaName: req.schemaName,
      sourceBoxId,
      destinationBoxId,
      branchId,
      methods: transfer.methods,
      amount: transfer.amount,
      userId: req.user?.userId || req.user?.id || null,
      idempotencyKey,
    });
    const schema = await schemaFor(req);
    const movementIds = result.movementIds?.length
      ? result.movementIds
      : [result.sourceMovementId, result.destinationMovementId].filter(Boolean);
    const branches = await query(
      `SELECT DISTINCT branch_id
       FROM ${schema}.cash_central_movements
       WHERE id = ANY($1::uuid[]) AND branch_id IS NOT NULL`,
      [movementIds]
    );
    const branchIds = branches.rows.map(row => Number(row.branch_id));
    if (!result.idempotent) {
      emitTreasuryEvent(req, 'treasury_transfer_completed', 'completed', branchIds, {
        transferId: result.transferId,
        sourceMovementId: result.sourceMovementId,
        destinationMovementId: result.destinationMovementId,
        sourceMovementIds: result.sourceMovementIds || [result.sourceMovementId],
        destinationMovementIds: result.destinationMovementIds || [result.destinationMovementId],
      });
    }
    res.status(result.idempotent ? 200 : 201).json(result);
  })
);

router.get(
  '/transfers',
  requireFeatureAction('treasury.movements', 'read'),
  requireTreasuryScope({
    cashierForbidden: true,
    unscopedBusinessRead: true,
  }),
  asyncRoute(createTransfersListHandler())
);

export function createTransfersListHandler({
  getSchema = schemaFor,
  dbQuery = query,
} = {}) {
  return async (req, res) => {
    const schema = await getSchema(req);
    const { limit, offset } = readPagination(req.query);
    const from = readDate(req.query.from, 'Fecha desde');
    const to = readDate(req.query.to, 'Fecha hasta');
    const boxId = req.treasuryScope.box?.id || null;
    const branchId = req.treasuryScope.box
      ? (req.treasuryScope.box.branch_id == null
        ? null
        : Number(req.treasuryScope.box.branch_id))
      : req.treasuryScope.branchId;
    const { rows } = await dbQuery(
      `SELECT t.*,
              COALESCE(
                (
                  SELECT jsonb_agg(
                    jsonb_build_object(
                      'payment_method', movement.payment_method,
                      'amount', movement.amount
                    )
                    ORDER BY CASE movement.payment_method
                      WHEN 'cash' THEN 0
                      WHEN 'card' THEN 1
                      WHEN 'transfer' THEN 2
                      ELSE 3
                    END
                  )
                  FROM ${schema}.cash_central_movements movement
                  WHERE movement.transfer_id = t.id
                    AND movement.direction = 'out'
                    AND movement.status = 'posted'
                ),
                jsonb_build_array(
                  jsonb_build_object(
                    'payment_method', t.payment_method,
                    'amount', t.amount
                  )
                )
              ) AS methods
       FROM ${schema}.cash_central_transfers t
       WHERE ($1::timestamptz IS NULL OR t.created_at >= $1::timestamptz)
         AND ($2::timestamptz IS NULL OR t.created_at <= $2::timestamptz)
         AND ($3::uuid IS NULL OR t.source_box_id = $3 OR t.destination_box_id = $3)
         AND ($4::integer IS NULL OR t.source_branch_id = $4 OR t.destination_branch_id = $4)
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT $5 OFFSET $6`,
      [from, to, boxId, branchId, limit, offset]
    );
    res.json({ transfers: rows, limit, offset });
  };
}

router.get(
  '/reconciliations',
  requireAnyFeatureAction(
    ['treasury.reconcile_branch', 'treasury.reconcile_business'],
    'read',
    { administratorBypass: true }
  ),
  requireTreasuryScope(),
  scopedReconciliationAction('read', { administratorBypass: true }),
  asyncRoute(async (req, res) => {
    const schema = await schemaFor(req);
    const { limit, offset } = readPagination(req.query);
    const from = readDate(req.query.from, 'Fecha desde');
    const to = readDate(req.query.to, 'Fecha hasta');
    const { rows } = await query(
      `SELECT r.*,
              COALESCE(
                json_agg(json_build_object(
                  'payment_method', m.payment_method,
                  'opening_amount', m.opening_amount,
                  'expected_amount', m.expected_amount,
                  'counted_amount', m.counted_amount,
                  'difference', m.difference
                )) FILTER (WHERE m.id IS NOT NULL),
                '[]'::json
              ) AS methods,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', a.id,
                  'changed_by', a.changed_by,
                  'changed_by_label', a.changed_by_label,
                  'changed_at', a.changed_at,
                  'reason', a.reason,
                  'previous_values', a.previous_values,
                  'new_values', a.new_values,
                  'closed_activity', a.closed_activity
                ) ORDER BY a.changed_at DESC)
                FROM ${schema}.cash_central_reconciliation_adjustments a
                WHERE a.reconciliation_id = r.id
              ), '[]'::json) AS adjustments
       FROM ${schema}.cash_central_reconciliations r
       LEFT JOIN ${schema}.cash_central_reconciliation_methods m
         ON m.reconciliation_id = r.id
       WHERE ($1::uuid IS NULL OR r.box_id = $1)
         AND ($2::integer IS NULL OR r.branch_id = $2)
         AND ($3::timestamptz IS NULL OR r.period_to >= $3::timestamptz)
         AND ($4::timestamptz IS NULL OR r.period_from <= $4::timestamptz)
       GROUP BY r.id
       ORDER BY r.period_from DESC, r.created_at DESC
       LIMIT $5 OFFSET $6`,
      [
        req.treasuryScope.box?.id || null,
        req.treasuryScope.box
          ? (req.treasuryScope.box.branch_id == null
            ? null
            : Number(req.treasuryScope.box.branch_id))
          : req.treasuryScope.branchId,
        from,
        to,
        limit,
        offset,
      ]
    );
    res.json({ reconciliations: rows, limit, offset });
  })
);

router.post(
  '/reconciliations',
  requireAnyFeatureAction(
    ['treasury.reconcile_branch', 'treasury.reconcile_business'],
    'create'
  ),
  requireTreasuryScope(),
  scopedReconciliationAction('create'),
  asyncRoute(async (req, res) => {
    const box = req.treasuryScope.box;
    if (!box) throw httpError(400, 'boxId es requerido');
    const result = await createReconciliation({
      schemaName: req.schemaName,
      boxId: box.id,
      branchId: box.branch_id == null ? null : Number(box.branch_id),
      scopeType: req.body?.scopeType,
      periodFrom: readDate(req.body?.periodFrom, 'Fecha desde'),
      periodTo: readDate(req.body?.periodTo, 'Fecha hasta'),
      countedByMethod: req.body?.countedByMethod,
      userId: req.user?.userId || req.user?.id || null,
      notes: req.body?.notes || null,
    });
    res.status(201).json(result);
  })
);

router.put(
  '/reconciliations/:id',
  requireAnyFeatureAction(
    ['treasury.reconcile_branch', 'treasury.reconcile_business'],
    'update'
  ),
  requireTreasuryScope({ reconciliationIdParam: 'id' }),
  scopedReconciliationAction('update'),
  asyncRoute(async (req, res) => {
    const userId = req.user?.userId || req.user?.id || null;
    const userName = [
      req.user?.firstName || req.user?.first_name,
      req.user?.lastName || req.user?.last_name,
    ].filter(Boolean).join(' ').trim();
    const result = await updateReconciliation({
      schemaName: req.schemaName,
      reconciliationId: readUuid(req.params.id, 'Conciliación'),
      periodFrom: readDate(req.body?.periodFrom, 'Fecha desde'),
      periodTo: readDate(req.body?.periodTo, 'Fecha hasta'),
      countedByMethod: req.body?.countedByMethod,
      notes: req.body?.notes || null,
      reason: req.body?.reason,
      userId,
      userLabel: userName || req.user?.email || (userId ? String(userId) : null),
      confirmClosedImpact: req.body?.confirmClosedImpact === true,
    });
    emitTreasuryEvent(
      req,
      'treasury_reconciliation_updated',
      result.status === 'adjusted' ? 'adjusted' : 'updated',
      req.treasuryScope.branchId == null ? [] : [req.treasuryScope.branchId],
      { reconciliationId: result.reconciliationId, adjustmentId: result.adjustmentId }
    );
    res.json(result);
  })
);

router.post(
  '/reconciliations/:id/confirm',
  requireAnyFeatureAction(
    ['treasury.reconcile_branch', 'treasury.reconcile_business'],
    'update'
  ),
  requireTreasuryScope({ reconciliationIdParam: 'id' }),
  scopedReconciliationAction('update'),
  asyncRoute(async (req, res) => {
    const reconciliationId = readUuid(req.params.id, 'Conciliación');
    const result = await confirmReconciliation({
      schemaName: req.schemaName,
      reconciliationId,
      userId: req.user?.userId || req.user?.id || null,
    });
    if (!result.idempotent) {
      emitTreasuryEvent(
        req,
        'treasury_reconciliation_confirmed',
        'confirmed',
        req.treasuryScope.branchId == null ? [] : [req.treasuryScope.branchId],
        { reconciliationId }
      );
    }
    res.json(result);
  })
);

router.get(
  '/reconciliation/branch/:branchId',
  requireFeatureAction('treasury.reconcile_branch', 'read'),
  requireTreasuryScope(),
  asyncRoute(async (req, res) => {
    const branchId = Number(req.params.branchId);
    const result = await getBranchReconciliation({
      schemaName: req.schemaName,
      branchId,
      from: readDate(req.query.from, 'Fecha desde'),
      to: readDate(req.query.to, 'Fecha hasta'),
    });
    res.json(result);
  })
);

router.get(
  '/reconciliation/business',
  requireFeatureAction('treasury.reconcile_business', 'read', {
    administratorBypass: true,
  }),
  requireTreasuryScope({ businessScopeOnly: true }),
  asyncRoute(async (req, res) => {
    const result = await getBusinessReconciliation({
      schemaName: req.schemaName,
      from: readDate(req.query.from, 'Fecha desde'),
      to: readDate(req.query.to, 'Fecha hasta'),
    });
    res.json(result);
  })
);

router.get(
  '/reconciliation/business/consolidated',
  requireFeatureAction('treasury.reconcile_business', 'read', {
    administratorBypass: true,
  }),
  requireTreasuryScope({ cashierForbidden: true }),
  asyncRoute(async (req, res) => {
    const result = await getBusinessConsolidated({
      schemaName: req.schemaName,
      from: readDateOnly(req.query.from, 'Fecha desde'),
      to: readDateOnly(req.query.to, 'Fecha hasta'),
      branchId: req.treasuryScope?.branchId ?? null,
      method: req.query.method || null,
    });
    res.json(result);
  })
);

router.get(
  '/reconciliation/business/fifo-dashboard',
  requireFeatureAction('treasury.reconcile_business', 'read', {
    administratorBypass: true,
  }),
  requireTreasuryScope({ cashierForbidden: true }),
  asyncRoute(async (req, res) => {
    const rawProductId = req.query.productId ?? req.query.product_id;
    const result = await getFifoUtilityDashboard({
      schemaName: req.schemaName,
      from: readDateOnly(req.query.from, 'Fecha desde'),
      to: readDateOnly(req.query.to, 'Fecha hasta'),
      branchId: req.treasuryScope?.branchId ?? null,
      productId: rawProductId == null || rawProductId === ''
        ? null
        : readUuid(String(rawProductId), 'Producto'),
    });
    res.json(result);
  })
);

export default router;
