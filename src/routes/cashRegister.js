import express from 'express';
import { getClient, query } from '../config/database.js';
import env from '../config/env.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware, businessContextMiddleware } from '../middleware/auth.js';
import { loadCurrentRole, requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { ecuadorToday } from '../utils/dateHelper.js';
import { sendGenericEmail } from '../services/crmEmailService.js';
import FIFOService from '../services/fifoService.js';
import { changeProductStock } from '../services/inventoryStockService.js';
import { runInTransaction } from '../utils/transaction.js';
import { verifyCashDrawerAuthorization } from '../services/cashDrawerAuthorization.js';
import { cashContextMiddleware } from '../middleware/cashContext.js';
import {
  assertCashSessionMayOpen,
  consolidateCashSession,
  consolidateJourney,
  getOrCreateJourney,
  bindSessionToParticipant,
  markParticipantClosed,
} from '../services/cashJournalService.js';
import {
  acquireLock,
  hashIdentifier,
  releaseLock,
} from '../utils/rateLimit.js';
import {
  invalidateFinancialCaches,
  invalidateReports,
} from '../utils/financialCache.js';
import { emitRealtimeOperation } from '../socket.js';
import { recordSecurityEvent } from '../services/securityEventService.js';

// ===============================
// 🔥 HELPERS PRO
// ===============================
const n = (v) => {
  const num = Number(v);
  return isNaN(num) ? 0 : num;
};

const safe = (v) => (v == null || isNaN(v) ? 0 : v);

const router = express.Router();
const cashDrawerPaymentMethods = new Set(['cash', 'card', 'transfer']);

function cashDrawerError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function createCashDrawerAction(req, res) {
  const schema = await getSchemaName(req);
  if (!schema) return res.status(400).json({ error: 'Business context required' });

  const userId = req.user?.userId || req.user?.id;
  if (!userId) return res.status(401).json({ error: 'Authenticated user required' });

  const {
    action,
    payment_method,
    category_id,
    amount,
    description,
    session_id,
    authorization_token,
    authorization_movement_id,
  } = req.body || {};
  let grant = null;
  const supportedActions = new Set([
    'cierre_error',
    'egreso_compra',
    'ingreso_extra',
    'purchase_expense',
    'cancel_purchase',
  ]);
  if (!supportedActions.has(action)) {
    return res.status(400).json({ error: 'Motivo de apertura de cajón no válido' });
  }

  const requestedSessionId = session_id == null || session_id === ''
    ? null
    : String(session_id).toLowerCase();
  if (requestedSessionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestedSessionId)) {
    return res.status(400).json({ error: 'Identificador de sesión de caja no válido' });
  }

  const needsAmount = action === 'ingreso_extra' || action === 'purchase_expense';
  const numericAmount = Number(amount);
  if (needsAmount &&
      (!Number.isFinite(numericAmount) ||
       numericAmount < 0.01 ||
       numericAmount > 99999999.99)) {
    return res.status(400).json({ error: 'El monto debe ser mayor a cero' });
  }
  if (action === 'ingreso_extra' && !cashDrawerPaymentMethods.has(payment_method)) {
    return res.status(400).json({ error: 'Método de pago no válido' });
  }
  const categoryId = Number(category_id);
  if (action === 'purchase_expense' &&
      (!Number.isSafeInteger(categoryId) || categoryId <= 0)) {
    return res.status(400).json({ error: 'Selecciona una categoría de gasto' });
  }
  if (!['purchase_expense', 'cancel_purchase'].includes(action)) {
    try {
      grant = verifyCashDrawerAuthorization(authorization_token, {
        secret: env.jwt.secret,
        userId,
        businessId: req.businessId || req.user?.businessId,
      });
    } catch (error) {
      return res.status(error.status || 403).json({ error: error.message });
    }
  }
  if (['purchase_expense', 'cancel_purchase'].includes(action) &&
      (typeof authorization_movement_id !== 'string' ||
       !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(authorization_movement_id))) {
    return res.status(400).json({ error: 'No se encontró la autorización del retiro' });
  }

  const today = ecuadorToday();
  const note = typeof description === 'string'
    ? description.trim().slice(0, 500)
    : '';
  const result = await runInTransaction(async client => {
    const active = await client.query(
      `SELECT crs.id, crs.branch_id, crs.emission_point_id, crs.opened_by,
              b.name AS branch_name, ep.code AS emission_point_code
       FROM "${schema}".cash_register_sessions crs
       JOIN "${schema}".branches b ON b.id = crs.branch_id AND b.active = TRUE
       JOIN "${schema}".emission_points ep
         ON ep.id = crs.emission_point_id
        AND ep.branch_id = crs.branch_id
        AND ep.active = TRUE
       WHERE crs.opened_by = $1 AND crs.status = 'open'
       ORDER BY crs.opened_at DESC
       LIMIT 1
       FOR UPDATE OF crs`,
      [userId]
    );

    let session = active.rows[0] || null;
    if (!session && action === 'cierre_error') {
      const closed = await client.query(
        `SELECT crs.id, crs.branch_id, crs.emission_point_id, crs.opened_by,
                b.name AS branch_name, ep.code AS emission_point_code
         FROM "${schema}".cash_register_sessions crs
         JOIN "${schema}".branches b ON b.id = crs.branch_id AND b.active = TRUE
         JOIN "${schema}".emission_points ep
           ON ep.id = crs.emission_point_id
          AND ep.branch_id = crs.branch_id
          AND ep.active = TRUE
         WHERE crs.opened_by = $1
           AND crs.status = 'closed'
           AND (COALESCE(crs.closed_at, crs.opened_at)
                AT TIME ZONE 'America/Guayaquil')::date = $2::date
         ORDER BY crs.closed_at DESC NULLS LAST, crs.opened_at DESC
         LIMIT 1
         FOR SHARE OF crs`,
        [userId, today]
      );
      session = closed.rows[0] || null;
    }

    if (!session) {
      throw cashDrawerError(
        'No hay una sesión de caja disponible. Inicia o verifica la caja antes de continuar.',
        409
      );
    }
    if (requestedSessionId && requestedSessionId !== String(session.id).toLowerCase()) {
      throw cashDrawerError('La sesión de caja cambió. Actualiza la pantalla e intenta de nuevo.', 409);
    }
    if (action !== 'cierre_error' && !active.rows.length) {
      throw cashDrawerError('Se requiere una caja abierta para registrar ingresos o retiros.', 409);
    }
    if (['purchase_expense', 'cancel_purchase'].includes(action)) {
      const authorized = await client.query(
        `SELECT id
         FROM "${schema}".cash_drawer_movements
         WHERE id = $1
           AND cash_session_id = $2
           AND user_id = $3
           AND movement_type = 'withdrawal_pending'
         FOR UPDATE`,
        [authorization_movement_id, session.id, userId]
      );
      if (!authorized.rows.length) {
        throw cashDrawerError('El retiro ya fue registrado o no pertenece a esta caja.', 409);
      }
    } else {
      const usedAuthorization = await client.query(
        `SELECT id FROM "${schema}".cash_drawer_movements
         WHERE authorization_id = $1
         LIMIT 1`,
        [grant.jti]
      );
      if (usedAuthorization.rows.length) {
        throw cashDrawerError('Esta autorización ya fue utilizada. Vuelve a validar la clave.', 409);
      }
    }

    let movementType;
    let auditAction;
    let expenseId = null;
    let incomeId = null;
    if (action === 'cierre_error') {
      movementType = 'drawer_open';
      auditAction = 'caja_abierta';
    } else if (action === 'egreso_compra') {
      movementType = 'withdrawal_pending';
      auditAction = 'drawer_expense';
    } else if (action === 'ingreso_extra') {
      auditAction = 'income_extra';
      const income = await client.query(
        `INSERT INTO "${schema}".incomes_extras
           (date, amount, payment_method, description, user_id, user_name,
            cash_session_id, branch_id, emission_point_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          today,
          numericAmount,
          payment_method,
          note || null,
          userId,
          [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ') ||
            req.user?.email ||
            String(userId),
          session.id,
          session.branch_id,
          session.emission_point_id,
        ]
      );
      incomeId = income.rows[0].id;
      movementType = 'income_extra';
    } else if (action === 'purchase_expense') {
      auditAction = 'drawer_expense';
      const expense = await client.query(
        `INSERT INTO "${schema}".expenses
           (amount, description, reference, category_id, created_by, date,
            branch_id, cash_session_id, emission_point_id, payment_method,
            cash_central_box_id, central_movement_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'cash', NULL, NULL)
         RETURNING *`,
        [
          numericAmount,
          note || 'Retiro/egreso para compras',
          note || null,
          categoryId,
          userId,
          today,
          session.branch_id,
          session.id,
          session.emission_point_id,
        ]
      );
      expenseId = expense.rows[0].id;
      movementType = 'expense';
    } else if (action === 'cancel_purchase') {
      auditAction = 'drawer_cancel';
      movementType = 'withdrawal_cancelled';
    }

    const movement = ['purchase_expense', 'cancel_purchase'].includes(action)
      ? await client.query(
        `UPDATE "${schema}".cash_drawer_movements
         SET movement_type = $1, amount = $2, expense_id = $3,
             description = $4, payment_method = 'cash'
         WHERE id = $5
         RETURNING *`,
        [
          movementType,
          needsAmount ? numericAmount : 0,
          expenseId,
          note || (action === 'cancel_purchase'
            ? 'Retiro cancelado; no se registró gasto'
            : 'Retiro/egreso para compras'),
          authorization_movement_id,
        ]
      )
      : await client.query(
        `INSERT INTO "${schema}".cash_drawer_movements
           (cash_session_id, branch_id, emission_point_id, user_id, authorization_id, movement_type,
            amount, payment_method, expense_id, income_extra_id, description)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          session.id,
          session.branch_id,
          session.emission_point_id,
          userId,
          grant.jti,
          movementType,
          needsAmount ? numericAmount : 0,
          action === 'ingreso_extra' ? payment_method : null,
          expenseId,
          incomeId,
          note || action,
        ]
      );
    const movementRow = movement.rows[0];
    const audit = await client.query(
      `INSERT INTO "${schema}".audit_logs
         (user_id, branch_id, table_name, action, record_id, new_values, description)
       VALUES ($1, $2, 'cash_drawer', $3, $4, $5::jsonb, $6)
       RETURNING id`,
      [
        userId,
        session.branch_id,
        auditAction,
        movementRow.id,
        JSON.stringify({
          action,
          movement_id: movementRow.id,
          manager: grant?.managerName || null,
          cash_session_id: session.id,
          branch_id: session.branch_id,
          emission_point_id: session.emission_point_id,
          amount: needsAmount ? numericAmount : 0,
          payment_method: action === 'ingreso_extra' ? payment_method : null,
          description: note || null,
        }),
        note || `Movimiento de cajón: ${action}`,
      ]
    );
    await client.query(
      `UPDATE "${schema}".cash_drawer_movements SET audit_log_id = $1 WHERE id = $2`,
      [audit.rows[0].id, movementRow.id]
    );
    return {
      movement: movementRow,
      session_id: session.id,
      branch_id: session.branch_id,
      emission_point_id: session.emission_point_id,
      expense_id: expenseId,
      income_extra_id: incomeId,
    };
  });

  if (action === 'purchase_expense' || action === 'ingreso_extra') {
    const businessId = req.businessId || req.user?.businessId;
    try {
      await invalidateFinancialCaches(businessId, [today]);
    } catch (error) {
      console.error('[CashDrawer] Financial cache invalidation failed:', error.message);
    }
    emitRealtimeOperation({
      businessId,
      branchId: result.branch_id,
      emissionPointId: result.emission_point_id,
      operation: action === 'purchase_expense' ? 'expense' : 'income_extra',
      action: 'created',
      entities: [action === 'purchase_expense' ? 'expenses' : 'income_extra'],
      context: { sessionId: result.session_id },
    });
  }

  return res.status(201).json(result);
}

function handleCashDrawerActionRequest(req, res, next) {
  createCashDrawerAction(req, res).catch(error => {
    if (error.status) {
      return res.status(error.status).json({ error: error.message });
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Esta autorización ya fue utilizada.' });
    }
    console.error('[CashDrawer] Action failed:', error);
    return next(error);
  });
}

function positiveCashContextId(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function cashAuditQueryId(value, label) {
  if (value == null || value === '') return null;
  const parsed = positiveCashContextId(value);
  if (!parsed) {
    const error = new Error(`${label} must be a positive integer`);
    error.status = 400;
    throw error;
  }
  return parsed;
}

function getCashAuditDateRange(queryParams) {
  const date = queryParams.date || null;
  const from = queryParams.from || queryParams.startDate || date;
  const to = queryParams.to || queryParams.endDate || date;
  const validDate = value => {
    if (!value) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value;
  };

  if (!validDate(from) || !validDate(to)) {
    const error = new Error('Dates must use YYYY-MM-DD format');
    error.status = 400;
    throw error;
  }
  if (from && to && from > to) {
    const error = new Error('The from date must not be after the to date');
    error.status = 400;
    throw error;
  }
  return { from, to };
}

function cashAuditStatus(queryParams) {
  const status = String(queryParams.status || 'all').trim().toLowerCase();
  if (!['open', 'closed', 'all'].includes(status)) {
    const error = new Error('status must be open, closed, or all');
    error.status = 400;
    throw error;
  }
  return status;
}

function appendCashAuditFilters(req, scope, conditions, params, {
  branchColumn,
  emissionPointColumn,
  dateColumn,
  userIdColumn,
  searchColumns,
  statusExpression,
  keepOpenOutsideDateRange = false,
}) {
  const requestedBranchId = cashAuditQueryId(req.query.branch_id, 'branch_id');
  const requestedEmissionPointId = cashAuditQueryId(
    req.query.emission_point_id,
    'emission_point_id'
  );
  const branchId = scope.businessWide
    ? requestedBranchId
    : scope.branchId;
  const emissionPointId = scope.businessWide
    ? requestedEmissionPointId
    : scope.emissionPointId ?? requestedEmissionPointId;

  if (branchId != null) {
    params.push(branchId);
    conditions.push(`${branchColumn} = $${params.length}`);
  }
  if (emissionPointId != null) {
    params.push(emissionPointId);
    conditions.push(`${emissionPointColumn} = $${params.length}`);
  }

  const { from, to } = getCashAuditDateRange(req.query);
  if (from) {
    params.push(from);
    const dateCondition = `${dateColumn} >= $${params.length}::date`;
    conditions.push(keepOpenOutsideDateRange
      ? `(crs.status = 'open' OR ${dateCondition})`
      : dateCondition);
  }
  if (to) {
    params.push(to);
    const dateCondition = `${dateColumn} <= $${params.length}::date`;
    conditions.push(keepOpenOutsideDateRange
      ? `(crs.status = 'open' OR ${dateCondition})`
      : dateCondition);
  }

  const userId = req.query.user_id || req.query.userId;
  if (userId) {
    params.push(String(userId));
    conditions.push(`${userIdColumn}::text = $${params.length}`);
  }

  const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (search) {
    if (search.length > 200) {
      const error = new Error('q cannot exceed 200 characters');
      error.status = 400;
      throw error;
    }
    params.push(`%${search}%`);
    const searchParam = `$${params.length}`;
    conditions.push(`(${searchColumns.map(column =>
      `${column} ILIKE ${searchParam}`
    ).join(' OR ')})`);
  }

  const status = cashAuditStatus(req.query);
  if (status !== 'all') {
    if (!statusExpression) {
      conditions.push(status === 'closed' ? 'TRUE' : 'FALSE');
    } else {
      params.push(status);
      conditions.push(`${statusExpression} = $${params.length}`);
    }
  }
}

async function resolveCashAuditScope(req, schema, {
  wholeBusiness = false,
  requireEmissionPoint = false,
  sessionId = null,
} = {}) {
  const role = await loadCurrentRole(req);
  if (!role) return { allowed: false, branchId: null, emissionPointId: null };

  const roleNames = [role.roleCode, role.roleName]
    .filter(Boolean)
    .map(value => String(value).trim().toLowerCase());
  const businessWide = role.isOwner === true ||
    roleNames.some(value => ['admin', 'administrator', 'administrador'].includes(value));

  const branchContextId = positiveCashContextId(
    req.branchId ?? req.user?.branchId
  );
  const userId = req.user?.userId || req.user?.id;
  const requestedSessionId = typeof sessionId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)
    ? sessionId
    : null;
  let session = null;
  if (userId && (!businessWide || requestedSessionId)) {
    const { rows } = await query(
      `SELECT crs.id, crs.journey_id, crs.branch_id, crs.emission_point_id, crs.opened_at,
              crs.closed_at, crs.opened_by, crs.opening_amount
       FROM "${schema}".cash_register_sessions crs
       JOIN "${schema}".branches b
         ON b.id = crs.branch_id AND b.active = TRUE
       JOIN "${schema}".emission_points ep
         ON ep.id = crs.emission_point_id
        AND ep.branch_id = crs.branch_id
        AND ep.active = TRUE
       WHERE ($3::boolean = TRUE OR crs.opened_by = $1)
           AND ($2::uuid IS NOT NULL OR crs.status = 'open')
          AND ($2::uuid IS NULL OR crs.id = $2)
       ORDER BY crs.opened_at DESC
       LIMIT 1`,
      [userId, requestedSessionId, businessWide]
    );
    session = rows[0] || null;
  }
  if (requestedSessionId && !session) {
    return { allowed: false, branchId: null, emissionPointId: null };
  }

  if (businessWide && !requestedSessionId) {
    return {
      allowed: true,
      branchId: wholeBusiness ? null : branchContextId,
      emissionPointId: null,
      businessWide: true,
    };
  }

  const branchId = positiveCashContextId(
    session?.branch_id ?? branchContextId
  );
  const emissionPointId = positiveCashContextId(
    session?.emission_point_id ?? req.emissionPointId ?? req.user?.emissionPointId
  );
  if (!branchId || (requireEmissionPoint && !emissionPointId)) {
    return { allowed: false, branchId: null, emissionPointId: null };
  }

  const validation = emissionPointId
    ? await query(
      `SELECT ep.id
       FROM "${schema}".emission_points ep
       JOIN "${schema}".branches b ON b.id = ep.branch_id
       WHERE ep.id = $1 AND ep.branch_id = $2
         AND ep.active = TRUE AND b.active = TRUE
       LIMIT 1`,
      [emissionPointId, branchId]
    )
    : await query(
      `SELECT id FROM "${schema}".branches WHERE id = $1 AND active = TRUE LIMIT 1`,
      [branchId]
    );
  if (!validation.rows.length) {
    return { allowed: false, branchId: null, emissionPointId: null };
  }

  return {
    allowed: true,
    branchId,
    emissionPointId,
    sessionId: session?.id ?? null,
    journeyId: session?.journey_id ?? null,
    sessionOpenedAt: session?.opened_at ?? null,
    sessionClosedAt: session?.closed_at ?? null,
    sessionUserId: session?.opened_by ?? null,
    sessionOpeningAmount: session?.opening_amount ?? null,
    businessWide: false
  };
}

router.get('/session/active', authMiddleware, businessContextMiddleware, async (req, res, next) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const userId = req.user?.userId || req.user?.id;
    if (!userId) return res.status(401).json({ error: 'Authenticated user required' });
    const today = ecuadorToday();

    const { rows } = await query(
      `SELECT crs.id AS session_id, crs.branch_id, crs.emission_point_id,
              crs.opened_at, crs.opening_amount,
              b.name AS branch_name,
              b.sri_establishment_code,
              ep.code AS emission_point_code,
              ep.description AS emission_point_description
       FROM "${schema}".cash_register_sessions crs
       JOIN "${schema}".branches b ON b.id = crs.branch_id
       JOIN "${schema}".emission_points ep
         ON ep.id = crs.emission_point_id
        AND ep.branch_id = crs.branch_id
       WHERE crs.opened_by = $1
         AND crs.status = 'open'
         AND b.active = TRUE
         AND ep.active = TRUE
       ORDER BY crs.opened_at DESC
       LIMIT 1`,
      [userId]
    );

    const activeSession = rows[0] || null;
    let closedToday = null;
    if (!activeSession) {
      const closed = await query(
        `SELECT crs.id AS session_id, crs.branch_id, crs.emission_point_id,
                crs.opened_at, crs.closed_at, crs.closing_amount,
                c.id AS closing_id, c.total_counted, c.total_system, c.diff_total,
                c.closing_date, c.remarks
         FROM "${schema}".cash_register_sessions crs
         LEFT JOIN "${schema}".cash_register_closing c
           ON c.session_id = crs.id
         WHERE crs.opened_by = $1
           AND crs.status = 'closed'
           AND (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date = $2::date
         ORDER BY crs.closed_at DESC
         LIMIT 1`,
        [userId, today]
      );
      closedToday = closed.rows[0] || null;
    }

    return res.json({
      success: true,
      data: activeSession,
      closed_today: closedToday,
      can_open: !activeSession
    });
  } catch (error) {
    return next(error);
  }
});

// ===============================
// GET /api/pos/cash-register/full-closing?date=YYYY-MM-DD
// ===============================
router.get('/full-closing', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const date = req.query.date || ecuadorToday();
    const userId = req.user?.id || req.user?.userId;
    const scope = await resolveCashAuditScope(req, schema, {
      sessionId: req.query.session_id,
      requireEmissionPoint: true,
    });
    if (!scope.allowed) return res.status(404).json({});

    if (!userId) {
      return res.status(400).json({ error: 'User ID required' });
    }
    const closingUserId = scope.sessionUserId || userId;

    const result = await query(
      `
      SELECT
        id,
        closing_user_id,
        closing_date,
        closing_time,
        cash_counted,
        cash_system,
        diff_cash,
        transfer_counted,
        transfer_system,
        diff_transfer,
        card_counted,
        card_system,
        diff_card,
        orders_counted,
        orders_system,
        diff_orders,
        extras,
        expenses_total,
        total_counted,
        total_system,
        diff_total,
        net_system,
        net_counted,
        diff_net,
        remarks,
        journey_id,
        branch_id,
        emission_point_id,
        created_at
      FROM "${schema}".cash_register_closing c
      WHERE closing_date = $1
        AND closing_user_id = $2
        AND ($3::integer IS NULL OR branch_id = $3)
        AND ($4::integer IS NULL OR emission_point_id = $4)
        AND (
          $5::uuid IS NULL
          OR c.session_id = $5
          OR (
            c.session_id IS NULL
            AND EXISTS (
            SELECT 1
            FROM "${schema}".cash_register_journal_participants jp
            WHERE jp.closing_id = c.id
              AND jp.session_id = $5
            )
          )
        )
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [date, closingUserId, scope.branchId, scope.emissionPointId, scope.sessionId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({});
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error en full-closing:', err);
    res.status(500).json({ error: err.message });
  }
});

// ===============================
// 📊 SUMMARY
// ===============================
router.get(
  '/summary',
  authMiddleware,
  businessContextMiddleware,
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    const scope = await resolveCashAuditScope(req, schema, {
      sessionId: req.query.session_id
    });
    if (!scope.allowed) return res.json({ metodos: [], gastos: [] });
    const directRelationColumns = await query(
      `SELECT
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'session_id'
         ) AS has_order_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_payments' AND column_name = 'session_id'
         ) AS has_payment_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'receivable_payments' AND column_name = 'session_id'
         ) AS has_receivable_payment_session`,
      [schema]
    );
    const hasDirectOrderSession =
      directRelationColumns.rows[0]?.has_order_session === true;
    const hasDirectPaymentSession =
      directRelationColumns.rows[0]?.has_payment_session === true;
    const hasDirectReceivablePaymentSession =
      directRelationColumns.rows[0]?.has_receivable_payment_session === true;

    const date = req.query.date || ecuadorToday();
    const TZ = 'America/Guayaquil';
    const paymentConditions = [
      "p.status = 'completed'",
      "o.status <> 'draft'",
    ];
    const paymentParams = [];
    if (!scope.sessionOpenedAt) {
      paymentConditions.unshift(`DATE(p.paid_at AT TIME ZONE '${TZ}') = $1`);
      paymentParams.push(date);
    }
    if (scope.branchId != null) {
      paymentParams.push(scope.branchId);
      paymentConditions.push(`o.branch_id = $${paymentParams.length}`);
    }
    if (scope.emissionPointId != null) {
      paymentParams.push(scope.emissionPointId);
      paymentConditions.push(`o.emission_point_id = $${paymentParams.length}`);
    }
    if (scope.sessionOpenedAt) {
      paymentParams.push(scope.sessionOpenedAt);
      paymentConditions.push(`(p.paid_at AT TIME ZONE '${TZ}') >= ($${paymentParams.length} AT TIME ZONE '${TZ}')`);
    }
    if (scope.sessionClosedAt) {
      paymentParams.push(scope.sessionClosedAt);
      paymentConditions.push(`(p.paid_at AT TIME ZONE '${TZ}') <= ($${paymentParams.length} AT TIME ZONE '${TZ}')`);
    }
    if (scope.sessionId && hasDirectPaymentSession) {
      paymentParams.push(scope.sessionId);
      paymentConditions.push(`p.session_id = $${paymentParams.length}`);
    } else if (scope.sessionId && hasDirectOrderSession) {
      paymentParams.push(scope.sessionId);
      paymentConditions.push(`o.session_id = $${paymentParams.length}`);
    } else if (scope.sessionId && scope.journeyId) {
      paymentParams.push(scope.journeyId);
      paymentConditions.push(`o.journey_id = $${paymentParams.length}`);
    } else if (scope.sessionOpenedAt) {
      // La relación directa no existe; el rango opened_at..closed_at ya define la sesión.
    }

    const ventasRes = await query(
      `
      SELECT
        CASE
          WHEN LOWER(COALESCE(p.payment_method, '')) IN ('cash','efectivo','') THEN 'cash'
          WHEN LOWER(p.payment_method) IN ('transfer','transferencia','banco','banca','transferencia bancaria','transferencia electronica') THEN 'transfer'
          WHEN LOWER(p.payment_method) IN ('card','tarjeta','credit','debit','credito','debito','tarjeta de credito','tarjeta de debito') THEN 'card'
          ELSE LOWER(p.payment_method)
        END AS payment_method,
        COALESCE(SUM(p.amount), 0)::FLOAT AS total_cobrado,
        COUNT(DISTINCT p.id)::INT AS cantidad_pagos,
        COUNT(DISTINCT p.order_id)::INT AS ordenes_afectadas
      FROM "${schema}".pos_payments p
      JOIN "${schema}".pos_orders o ON o.id = p.order_id
      WHERE ${paymentConditions.join(' AND ')}
      GROUP BY 
        CASE
          WHEN LOWER(COALESCE(p.payment_method, '')) IN ('cash','efectivo','') THEN 'cash'
          WHEN LOWER(p.payment_method) IN ('transfer','transferencia','banco','banca','transferencia bancaria','transferencia electronica') THEN 'transfer'
          WHEN LOWER(p.payment_method) IN ('card','tarjeta','credit','debit','credito','debito','tarjeta de credito','tarjeta de debito') THEN 'card'
          ELSE LOWER(p.payment_method)
        END
      ORDER BY payment_method
      `,
      paymentParams
    );

    const receivableConditions = [];
    const receivableParams = [];
    if (!scope.sessionOpenedAt) {
      receivableConditions.push(`DATE(rp.paid_at AT TIME ZONE '${TZ}') = $1`);
      receivableParams.push(date);
    }
    if (scope.branchId != null) {
      receivableParams.push(scope.branchId);
      receivableConditions.push(`ar.branch_id = $${receivableParams.length}`);
    }
    if (scope.emissionPointId != null) {
      receivableParams.push(scope.emissionPointId);
      receivableConditions.push(`ar.emission_point_id = $${receivableParams.length}`);
    }
    if (scope.sessionOpenedAt) {
      receivableParams.push(scope.sessionOpenedAt);
      receivableConditions.push(`rp.paid_at >= $${receivableParams.length}`);
    }
    if (scope.sessionClosedAt) {
      receivableParams.push(scope.sessionClosedAt);
      receivableConditions.push(`rp.paid_at <= $${receivableParams.length}`);
    }
    if (scope.sessionId && hasDirectReceivablePaymentSession) {
      receivableParams.push(scope.sessionId);
      receivableConditions.push(`rp.session_id = $${receivableParams.length}`);
    } else if (scope.sessionOpenedAt) {
      // Relación histórica: el rango de la sesión ya fue agregado arriba.
    }

    const receivableRes = await query(
      `
      SELECT
        CASE
          WHEN LOWER(COALESCE(rp.payment_method, '')) IN ('cash','efectivo','') THEN 'cash'
          WHEN LOWER(rp.payment_method) IN ('transfer','transferencia','banco','banca','transferencia bancaria','transferencia electronica') THEN 'transfer'
          WHEN LOWER(rp.payment_method) IN ('card','tarjeta','credit','debit','credito','debito','tarjeta de credito','tarjeta de debito') THEN 'card'
          ELSE LOWER(rp.payment_method)
        END AS payment_method,
        COALESCE(SUM(rp.amount), 0)::FLOAT AS total_cobrado,
        COUNT(DISTINCT rp.id)::INT AS cantidad_pagos,
        COUNT(DISTINCT rp.receivable_id)::INT AS cuentas_afectadas
      FROM "${schema}".receivable_payments rp
      JOIN "${schema}".accounts_receivable ar ON ar.id = rp.receivable_id
      LEFT JOIN "${schema}".pos_orders ro ON ro.id = ar.source_id
      WHERE ${receivableConditions.join(' AND ')}
      GROUP BY
        CASE
          WHEN LOWER(COALESCE(rp.payment_method, '')) IN ('cash','efectivo','') THEN 'cash'
          WHEN LOWER(rp.payment_method) IN ('transfer','transferencia','banco','banca','transferencia bancaria','transferencia electronica') THEN 'transfer'
          WHEN LOWER(rp.payment_method) IN ('card','tarjeta','credit','debit','credito','debito','tarjeta de credito','tarjeta de debito') THEN 'card'
          ELSE LOWER(rp.payment_method)
        END
      `,
      receivableParams
    );
    let gastosRes = { rows: [] };
    if (scope.sessionId) {
      gastosRes = await query(
        `SELECT COALESCE(ec.name, e.description, 'Gasto') AS concepto,
                e.description, e.amount AS monto
         FROM "${schema}".expenses e
         LEFT JOIN "${schema}".expense_categories ec ON ec.id = e.category_id
         WHERE e.cash_session_id = $1
         ORDER BY e.created_at`,
        [scope.sessionId]
      );
    } else if (scope.businessWide) {
      gastosRes = await query(
        `SELECT COALESCE(ec.name, e.description, 'Gasto') AS concepto,
                e.description, e.amount AS monto
         FROM "${schema}".expenses e
         LEFT JOIN "${schema}".expense_categories ec ON ec.id = e.category_id
         WHERE e.date = $1
         ORDER BY e.created_at`,
        [date]
      );
    }

    const standardMethods = ['cash', 'transfer', 'card'];
    const metodos = [];
    
    for (const method of standardMethods) {
      const sale = ventasRes.rows.find(r => r.payment_method === method);
      const receivable = receivableRes.rows.find(r => r.payment_method === method);
      metodos.push({
        payment_method: method,
        total_cobrado: Number(sale?.total_cobrado || 0) + Number(receivable?.total_cobrado || 0),
        cantidad_pagos: Number(sale?.cantidad_pagos || 0) + Number(receivable?.cantidad_pagos || 0),
        ordenes_afectadas: Number(sale?.ordenes_afectadas || 0),
        cuentas_afectadas: Number(receivable?.cuentas_afectadas || 0),
      });
    }
    
    for (const row of ventasRes.rows) {
      if (!standardMethods.includes(row.payment_method)) {
        metodos.push(row);
      }
    }
    for (const row of receivableRes.rows) {
      if (!standardMethods.includes(row.payment_method)) {
        const existing = metodos.find(method => method.payment_method === row.payment_method);
        if (existing) {
          existing.total_cobrado = Number(existing.total_cobrado || 0) + Number(row.total_cobrado || 0);
          existing.cantidad_pagos = Number(existing.cantidad_pagos || 0) + Number(row.cantidad_pagos || 0);
          existing.cuentas_afectadas = Number(existing.cuentas_afectadas || 0) + Number(row.cuentas_afectadas || 0);
        } else {
          metodos.push(row);
        }
      }
    }

    const orderConditions = [];
    const orderParams = [];
    if (!scope.sessionOpenedAt) {
      orderConditions.push(`DATE(o.created_at AT TIME ZONE '${TZ}') = $1`);
      orderParams.push(date);
    }
    if (scope.branchId != null) {
      orderParams.push(scope.branchId);
      orderConditions.push(`o.branch_id = $${orderParams.length}`);
    }
    if (scope.emissionPointId != null) {
      orderParams.push(scope.emissionPointId);
      orderConditions.push(`o.emission_point_id = $${orderParams.length}`);
    }
    if (scope.sessionOpenedAt) {
      orderParams.push(scope.sessionOpenedAt);
      orderConditions.push(`(o.created_at AT TIME ZONE '${TZ}') >= ($${orderParams.length} AT TIME ZONE '${TZ}')`);
    }
    if (scope.sessionClosedAt) {
      orderParams.push(scope.sessionClosedAt);
      orderConditions.push(`(o.created_at AT TIME ZONE '${TZ}') <= ($${orderParams.length} AT TIME ZONE '${TZ}')`);
    }
    if (scope.sessionId && hasDirectOrderSession) {
      orderParams.push(scope.sessionId);
      orderConditions.push(`o.session_id = $${orderParams.length}`);
    } else if (scope.sessionId && scope.journeyId) {
      orderParams.push(scope.journeyId);
      orderConditions.push(`o.journey_id = $${orderParams.length}`);
    } else if (scope.sessionOpenedAt) {
      // Relación histórica: el rango de la sesión ya fue agregado arriba.
    }

    const ordersRes = await query(
      `
      SELECT
        COUNT(*)::INT AS total_ordenes,
        COALESCE(SUM(o.total), 0)::FLOAT AS total_ventas,
        COALESCE(SUM(CASE WHEN o.status = 'paid' THEN o.total ELSE 0 END), 0)::FLOAT AS total_pagadas,
        COALESCE(SUM(CASE WHEN o.status = 'draft' THEN o.total ELSE 0 END), 0)::FLOAT AS total_credito
      FROM "${schema}".pos_orders o
      WHERE ${orderConditions.join(' AND ')}
      `,
      orderParams
    );
    const invoiceConditions = [];
    const invoiceParams = [];
    if (!scope.sessionOpenedAt) {
      invoiceConditions.push(`DATE(ei.created_at AT TIME ZONE '${TZ}') = $1`);
      invoiceParams.push(date);
    }
    if (scope.branchId != null) {
      invoiceParams.push(scope.branchId);
      invoiceConditions.push(`ei.branch_id = $${invoiceParams.length}`);
    }
    if (scope.emissionPointId != null) {
      invoiceParams.push(scope.emissionPointId);
      invoiceConditions.push(`ei.emission_point_id = $${invoiceParams.length}`);
    }
    if (scope.sessionOpenedAt) {
      invoiceParams.push(scope.sessionOpenedAt);
      invoiceConditions.push(`(ei.created_at AT TIME ZONE '${TZ}') >= ($${invoiceParams.length} AT TIME ZONE '${TZ}')`);
    }
    if (scope.sessionClosedAt) {
      invoiceParams.push(scope.sessionClosedAt);
      invoiceConditions.push(`(ei.created_at AT TIME ZONE '${TZ}') <= ($${invoiceParams.length} AT TIME ZONE '${TZ}')`);
    }
    if (scope.sessionId && hasDirectOrderSession) {
      invoiceParams.push(scope.sessionId);
      invoiceConditions.push(`invoice_order.session_id = $${invoiceParams.length}`);
    } else if (scope.sessionId && scope.journeyId) {
      invoiceParams.push(scope.journeyId);
      invoiceConditions.push(`invoice_order.journey_id = $${invoiceParams.length}`);
    } else if (scope.sessionOpenedAt) {
      // Relación histórica: el rango de la sesión ya fue agregado arriba.
    }
    const invoicesRes = await query(
      `
      SELECT
        COUNT(*)::INT AS total_facturas,
        COALESCE(SUM(ei.total), 0)::FLOAT AS total_facturado
      FROM "${schema}".einvoices ei
      LEFT JOIN "${schema}".pos_orders invoice_order ON invoice_order.id = ei.order_id
      WHERE ${invoiceConditions.join(' AND ')}
      `,
      invoiceParams
    );

    const result = {
      metodos: metodos,
      gastos: gastosRes.rows || [],
      total_orders: Math.max(
        Number(ordersRes.rows[0]?.total_ordenes || 0),
        Number(invoicesRes.rows[0]?.total_facturas || 0)
      ),
      total_sales: Math.max(
        Number(ordersRes.rows[0]?.total_ventas || 0),
        Number(invoicesRes.rows[0]?.total_facturado || 0)
      ),
      total_paid_orders: ordersRes.rows[0]?.total_pagadas || 0,
      total_credit_orders: ordersRes.rows[0]?.total_credito || 0,
      total_invoices: invoicesRes.rows[0]?.total_facturas || 0,
      total_invoiced: invoicesRes.rows[0]?.total_facturado || 0,
      receivable_payments: receivableRes.rows,
      session_id: scope.sessionId || null,
      session_opened_at: scope.sessionOpenedAt || null
    };

    res.json(result);

  } catch (err) {
    console.error('Cash-register summary error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ===============================
// 📦 POST /closing - CIERRE COMPLETO CON INVENTARIO (FIFO + ACTUALIZACIÓN DE STOCK)
// ===============================
router.post('/closing', authMiddleware, businessContextMiddleware, cashContextMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  let lock;
  let lockKey;
  let centralPost = null;

  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    const branchId = Number(req.cashSession?.branch_id || req.user?.branchId);
    const emissionPointId = Number(
      req.cashSession?.emission_point_id || req.user?.emissionPointId
    );
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      return res.status(403).json({ error: 'Branch context required to close cash register' });
    }
    if (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0) {
      return res.status(403).json({ error: 'Emission point context required to close cash register' });
    }
    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;

    const lockedCashSession = await client.query(
      `SELECT id
       FROM "${schema}".cash_register_sessions
       WHERE id = $1 AND status = 'open'
       FOR UPDATE`,
      [req.cashSessionId]
    );
    if (!lockedCashSession.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({ error: 'La sesión de caja ya no está abierta.' });
    }

    const activeBranch = await client.query(
      `SELECT id FROM "${schema}".branches WHERE id = $1 AND active = TRUE`,
      [branchId]
    );
    if (!activeBranch.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(403).json({ error: 'Authenticated branch is not active in this business' });
    }

    const pendingWithdrawal = await client.query(
      `SELECT id
       FROM "${schema}".cash_drawer_movements
       WHERE cash_session_id = $1
         AND movement_type = 'withdrawal_pending'
       LIMIT 1
       FOR UPDATE`,
      [req.cashSessionId]
    );
    if (pendingWithdrawal.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({
        error: 'Completa o cancela el retiro pendiente antes de cerrar la caja.',
      });
    }

    let {
      efectivoFisico,
      transferenciaFisico,
      tarjetaFisico,
      propinaFisico,
      date,
      remarks,
      cashDenominationCount,
      coinsDenominationCount,
      cash_system,
      transfer_system,
      card_system,
      total_system,
      orders_system,
      expenses_total,
      total_extras,
      apertura_total,
      total_esperado,
      process_inventory = true
    } = req.body;

    const closingDate = req.cashSession?.opened_at
      ? new Date(req.cashSession.opened_at).toLocaleDateString('en-CA', {
        timeZone: 'America/Guayaquil'
      })
      : date || ecuadorToday();
    const userId = req.user?.userId || req.user?.id;
    const sessionUserId = req.cashSession?.opened_by || userId;
    const TZ = 'America/Guayaquil';
    const openedAt = req.cashSession?.opened_at
      ? new Date(req.cashSession.opened_at)
      : null;
    const sessionClosingAt = new Date();
    const journeyDate = openedAt && !Number.isNaN(openedAt.getTime())
      ? openedAt.toLocaleDateString('en-CA', { timeZone: TZ })
      : closingDate;

    if (req.cashSessionId && req.body?.session_id &&
        String(req.body.session_id).toLowerCase() !== String(req.cashSessionId).toLowerCase()) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({ error: 'La sesión indicada no coincide con la caja abierta.' });
    }

    if (req.cashSessionId) {
      const sessionOpenedAt = req.cashSession?.opened_at;
      const relationColumns = await client.query(
        `SELECT
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'session_id'
           ) AS has_order_session,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = 'pos_payments' AND column_name = 'session_id'
           ) AS has_payment_session,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = 'receivable_payments' AND column_name = 'session_id'
           ) AS has_receivable_payment_session`,
        [schema]
      );
      const hasPaymentSession =
        relationColumns.rows[0]?.has_payment_session === true;
      const hasOrderSession =
        relationColumns.rows[0]?.has_order_session === true;
      const hasReceivablePaymentSession =
        relationColumns.rows[0]?.has_receivable_payment_session === true;
      const initialPayments = await client.query(
        `SELECT COALESCE(SUM(p.amount), 0) AS total,
                COALESCE(SUM(p.amount) FILTER (
                  WHERE LOWER(p.payment_method) IN ('cash','efectivo')
                ), 0) AS cash,
                COALESCE(SUM(p.amount) FILTER (
                  WHERE LOWER(p.payment_method) IN ('card','tarjeta')
                ), 0) AS card,
                COALESCE(SUM(p.amount) FILTER (
                  WHERE LOWER(p.payment_method) NOT IN (
                    'cash','efectivo','card','tarjeta','credit','credito','credit_voucher'
                  )
                ), 0) AS transfer
         FROM "${schema}".pos_payments p
         JOIN "${schema}".pos_orders o ON o.id = p.order_id
         WHERE p.status = 'completed'
           AND o.status <> 'draft'
           AND o.branch_id = $1
           AND o.emission_point_id = $2
           AND p.paid_at >= $3
           AND p.paid_at <= $5
           ${hasPaymentSession ? 'AND p.session_id = $4' : ''}
           ${(!hasPaymentSession && hasOrderSession) ? 'AND o.session_id = $4' : ''}`,
        [branchId, emissionPointId, sessionOpenedAt,
         (hasPaymentSession || hasOrderSession) ? req.cashSessionId : null,
         sessionClosingAt]
      );
      const receivablePayments = await client.query(
        `SELECT COALESCE(SUM(rp.amount), 0) AS total,
                COALESCE(SUM(rp.amount) FILTER (
                  WHERE LOWER(rp.payment_method) IN ('cash','efectivo')
                ), 0) AS cash,
                COALESCE(SUM(rp.amount) FILTER (
                  WHERE LOWER(rp.payment_method) IN ('card','tarjeta')
                ), 0) AS card,
                COALESCE(SUM(rp.amount) FILTER (
                  WHERE LOWER(rp.payment_method) NOT IN ('cash','efectivo','card','tarjeta','credit','credito')
                ), 0) AS transfer
         FROM "${schema}".receivable_payments rp
         JOIN "${schema}".accounts_receivable ar ON ar.id = rp.receivable_id
         WHERE ar.branch_id = $1
           AND ar.emission_point_id = $2
           AND rp.paid_at >= $3
           AND rp.paid_at <= $5
           ${hasReceivablePaymentSession ? 'AND rp.session_id = $4' : ''}`,
        [branchId, emissionPointId, sessionOpenedAt,
         hasReceivablePaymentSession ? req.cashSessionId : null,
         sessionClosingAt]
      );
      const opening = await client.query(
        `SELECT COALESCE(total_efectivo,0) AS cash,
                COALESCE(monto_banca,0) AS bank
         FROM "${schema}".cash_register_openings
         WHERE session_id = $3
           AND date = $1 AND user_id = $2
         ORDER BY created_at DESC LIMIT 1`,
          [journeyDate, sessionUserId, req.cashSessionId]
      );
      const sessionExpenses = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM "${schema}".expenses
         WHERE cash_session_id = $1`,
        [req.cashSessionId]
      );
      const sessionExtras = await client.query(
        `SELECT LOWER(payment_method) AS payment_method,
                COALESCE(SUM(amount), 0) AS total
         FROM "${schema}".incomes_extras
         WHERE cash_session_id = $1
           AND LOWER(payment_method) IN ('cash', 'card', 'transfer')
         GROUP BY LOWER(payment_method)`,
        [req.cashSessionId]
      );
      const orders = await client.query(
        `SELECT COUNT(*)::int AS count
         FROM "${schema}".pos_orders
         WHERE branch_id = $1 AND emission_point_id = $2
           AND created_at >= $3
           AND created_at <= $5
           ${hasOrderSession ? 'AND session_id = $4' : ''}`,
        [branchId, emissionPointId, sessionOpenedAt,
         hasOrderSession ? req.cashSessionId : null,
         sessionClosingAt]
      );
      const initial = initialPayments.rows[0];
      const receivable = receivablePayments.rows[0];
      const openingRow = opening.rows[0] || { cash: 0, bank: 0 };
      const cash = Number(initial?.cash || 0) + Number(receivable?.cash || 0);
      const transfer = Number(initial?.transfer || 0) + Number(receivable?.transfer || 0);
      const card = Number(initial?.card || 0) + Number(receivable?.card || 0);
      const extrasByMethod = Object.fromEntries(
        sessionExtras.rows.map(row => [row.payment_method, Number(row.total || 0)])
      );
      const apertura = Number(openingRow.cash || 0) + Number(openingRow.bank || 0);
      expenses_total = Number(sessionExpenses.rows[0]?.total || 0);
      total_extras = Object.values(extrasByMethod).reduce((sum, value) => sum + value, 0);
      cash_system = Number(openingRow.cash || 0) + cash +
        Number(extrasByMethod.cash || 0) - expenses_total;
      transfer_system = Number(openingRow.bank || 0) + transfer +
        Number(extrasByMethod.transfer || 0);
      card_system = card + Number(extrasByMethod.card || 0);
      orders_system = Number(orders.rows[0]?.count || 0);
      total_system = cash_system + transfer_system + card_system;
      apertura_total = apertura;
      total_esperado = total_system;
    }

    if (!userId) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).json({ error: 'User ID required' });
    }

    lockKey = `lock:tenant:${req.businessId}:cash-close:${req.cashSessionId}`;
    lock = await acquireLock(lockKey, 120);
    if (!lock.acquired) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({
        error: 'El cierre de caja está en curso',
      });
    }

    console.log('📦 INICIANDO CIERRE:', { closingDate, userId, schema });

    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [schema, closingDate]
    );

    const existingClose = await client.query(
      `SELECT * FROM "${schema}".cash_register_closing
       WHERE session_id = $1
       LIMIT 1
       FOR UPDATE`,
      [req.cashSessionId]
    );

    if (existingClose.rows.length > 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({ 
        error: 'Ya existe un cierre para esta sesión de caja',
        closing_id: existingClose.rows[0].id,
        existingClose: existingClose.rows[0]
      });
    }

    const journey = await getOrCreateJourney(client, {
      schemaName: schema,
      branchId,
      journeyDate,
      emissionPointId,
      userId: sessionUserId
    });

    // 📊 FUNCIONES HELPER
    const n = (v) => {
      const num = Number(v);
      return isNaN(num) ? 0 : num;
    };

    const safe = (v) => (v == null || isNaN(v) ? 0 : v);

    // 📊 CALCULAR DIFERENCIAS
    const cashSystem = n(cash_system || 0);
    const transferSystem = n(transfer_system || 0);
    const cardSystem = n(card_system || 0);
    const totalSystem = n(total_system || 0);
    const ordersSystem = n(orders_system || 0);
    const expensesTotal = n(expenses_total || 0);

    const cashCounted = n(efectivoFisico || 0);
    const transferCounted = n(transferenciaFisico || 0);
    const cardCounted = n(tarjetaFisico || 0);
    const tipCounted = n(propinaFisico || 0);

    const diffCash = cashCounted - cashSystem;
    const diffTransfer = transferCounted - transferSystem;
    const diffCard = cardCounted - cardSystem;
    const diffOrders = 0 - ordersSystem;

    const totalCounted = cashCounted + transferCounted + cardCounted;
    const diffTotal = totalCounted - totalSystem;

    const netSystem = totalSystem;
    const netCounted = totalCounted;
    const diffNet = netCounted - netSystem;

    // 💾 INSERT - CIERRE DE CAJA
    const closingResult = await client.query(
      `
      INSERT INTO "${schema}".cash_register_closing (
        closing_user_id,
        closing_date,
        closing_time,
        cash_counted,
        cash_system,
        diff_cash,
        transfer_counted,
        transfer_system,
        diff_transfer,
        card_counted,
        card_system,
        diff_card,
        orders_counted,
        orders_system,
        diff_orders,
        extras,
        expenses_total,
        total_counted,
        total_system,
        diff_total,
        net_system,
        net_counted,
        diff_net,
        remarks,
        journey_id,
        session_id,
        branch_id,
        emission_point_id,
        created_at
      )
      VALUES (
        $1, $2, NOW(),
        $3, $4, $5,
        $6, $7, $8,
        $9, $10, $11,
        $12, $13, $14,
        $15, $16,
        $17, $18, $19,
        $20, $21, $22,
        $23,
        $24, $25, $26, $27, NOW()
      )
      RETURNING *
      `,
      [
        userId,
        closingDate,
        safe(cashCounted),
        safe(cashSystem),
        safe(diffCash),
        safe(transferCounted),
        safe(transferSystem),
        safe(diffTransfer),
        safe(cardCounted),
        safe(cardSystem),
        safe(diffCard),
        safe(0),
        safe(ordersSystem),
        safe(diffOrders),
        JSON.stringify({
          cash_denomination: cashDenominationCount || {},
          coins_denomination: coinsDenominationCount || {},
          propina: tipCounted
        }),
        safe(expensesTotal),
        safe(totalCounted),
        safe(totalSystem),
        safe(diffTotal),
        safe(netSystem),
        safe(netCounted),
        safe(diffNet),
        remarks || null,
        journey.id,
        req.cashSessionId,
        branchId,
        emissionPointId
      ]
    );

    const closingData = closingResult.rows[0];
    console.log('✅ CIERRE GUARDADO - ID:', closingData.id);
    console.log('📅 FECHA CIERRE:', closingDate);

    // --- DUAL-WRITE: Cerrar sesión de caja (con SAVEPOINT) ---
    if (branchId && emissionPointId) {
      const updateSession = await client.query(
        `UPDATE "${schema}".cash_register_sessions
         SET status = 'closed',
             closed_at = NOW(),
             closing_amount = $1,
             closing_note = $2
         WHERE status = 'open'
           AND id = $3
           AND emission_point_id = $4
           AND opened_by = $5`,
        [parseFloat(totalCounted.toFixed(2)), remarks || null,
          req.cashSessionId, emissionPointId, sessionUserId]
      );
      if (updateSession.rowCount !== 1) {
        throw new Error('No se pudo cerrar la sesión de caja abierta');
      }
    }

    let inventoryMovements = [];
    let inventoryMovementCount = 0;
    let inventoryProcessed = false;
    let sourceType = 'none';

    const sessionId = req.cashSessionId ||
      (await client.query(
        `SELECT id FROM "${schema}".cash_register_sessions
         WHERE branch_id = $1 AND emission_point_id = $2
           AND opened_by = $3 AND status = 'open'
         ORDER BY opened_at DESC LIMIT 1`,
        [branchId, emissionPointId, sessionUserId]
      ).then(result => result.rows[0]?.id));

    if (diffTotal !== 0) {
      const configuredVarianceThreshold = Number(process.env.CASH_VARIANCE_CRITICAL_THRESHOLD);
      const criticalThresholdConfigured =
        Number.isFinite(configuredVarianceThreshold) && configuredVarianceThreshold > 0;
      const severity = criticalThresholdConfigured &&
        Math.abs(diffTotal) > configuredVarianceThreshold
        ? 'CRITICAL'
        : 'WARNING';
      await recordSecurityEvent({
        client,
        req,
        eventType: 'CASH_CLOSE_VARIANCE',
        subtype: 'CASH_VARIANCE',
        severity,
        businessId: req.businessId,
        schemaName: schema,
        module: 'pos',
        feature: 'pos.cash_register',
        action: 'close',
        idempotencyKey: `cash-close-variance:${sessionId || closingData.id}`,
        details: {
          sessionId: sessionId || null,
          closingId: closingData.id,
          branchId,
          emissionPointId,
          expected: totalSystem,
          counted: totalCounted,
          diff: diffTotal,
          actorId: userId,
          occurredAt: new Date().toISOString(),
        },
        notification: {
          title: 'Diferencia en cierre de caja',
          message: `Se detectó una diferencia de ${diffTotal} en el cierre de caja.`,
          actionUrl: '/pos/pos.cash_register',
          requiredPermissionGroups: [['pos.cash_register']],
        },
      });
    }

    await markParticipantClosed(client, {
      schemaName: schema,
      journeyId: journey.id,
      emissionPointId,
      sessionId,
      closingId: closingData.id,
      snapshot: {
        closing_id: closingData.id,
        total_counted: closingData.total_counted,
        closed_at: closingData.created_at
      }
    });

    if (process_inventory !== false) {
      const consolidation = await consolidateCashSession(client, {
        schemaName: schema,
        sessionId,
        branchId,
        journeyDate
      });
      centralPost = consolidation.centralPost || null;
      inventoryProcessed = true;
      inventoryMovementCount = Number(consolidation.snapshot?.movements_created) || 0;
      inventoryMovements = inventoryMovementCount
        ? [{ count: inventoryMovementCount }]
        : [];
      sourceType = consolidation.idempotent ? 'idempotent' : 'cash_session';
    } else {
      sourceType = 'not_processed';
    }

    await client.query(
      `INSERT INTO "${schema}".audit_logs
        (user_id, branch_id, table_name, action, new_values, description)
       VALUES ($1, $2, 'cash_drawer', 'c_caja', $3, $4)`,
      [
        req.user?.userId || req.user?.id,
        branchId,
        JSON.stringify({
          date: closingDate,
          total_system: closingData.total_system,
          total_counted: closingData.total_counted,
          diff_total: closingData.diff_total,
          orders_system: closingData.orders_system,
          cash_counted: closingData.cash_counted,
          transfer_counted: closingData.transfer_counted,
          card_counted: closingData.card_counted,
          tip_counted: tipCounted,
          remarks: remarks || ''
        }),
        'Cierre de caja completado'
      ]
    );

    await client.query('COMMIT');
    transactionStarted = false;
    await invalidateFinancialCaches(req.businessId, [closingDate]);
    emitRealtimeOperation({
      businessId: req.businessId || req.user?.businessId,
      branchId,
      emissionPointId,
      operation: 'close',
      action: 'consolidated',
      context: { journeyId: journey.id, closingId: closingData.id }
    });
    if (Number(centralPost?.postedCount) > 0) {
      emitRealtimeOperation({
        businessId: req.businessId || req.user?.businessId,
        branchId,
        operation: 'cash_journey_central_posted',
        action: centralPost.status,
        context: {
          journeyId: journey.id,
          closingId: closingData.id,
          boxId: centralPost.boxId,
          movementIds: centralPost.movementIds,
        },
      });
    }

    // 📤 RESPUESTA
    res.status(201).json({
      success: true,
      closing: closingData,
      centralPost,
      inventory: {
        processed: inventoryProcessed,
        movements_created: inventoryMovementCount,
        movements: inventoryMovements,
        source: sourceType
      }
    });

  } catch (err) {
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('❌ ERROR ROLLBACK CLOSING:', rollbackError);
      }
    }
    console.error("❌ ERROR CLOSING:", err);
    res.status(500).json({
      success: false,
      error: err.message
    });
  } finally {
    if (client) client.release();
    if (lock?.acquired && lock.redisAvailable && lockKey) {
      await releaseLock(lockKey, lock.ownerId);
    }
  }
});

// ===============================
// 🔍 GET /debug-inventory
// ===============================
router.get('/debug-inventory', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const date = req.query.date || ecuadorToday();
    const TZ = 'America/Guayaquil';

    const results = {};

    // 1. Verificar órdenes paid del día
    const ordersPaid = await query(
      `
      SELECT 
        id,
        order_number,
        status,
        customer_name,
        total,
        created_at
      FROM "${schema}".pos_orders
      WHERE DATE(created_at AT TIME ZONE '${TZ}') = $1
        AND status = 'paid'
      `,
      [date]
    );
    results.orders_paid = ordersPaid.rows;
    results.orders_paid_count = ordersPaid.rows.length;

    // 2. Verificar facturas del día (todas)
    const invoices = await query(
      `
      SELECT 
        id,
        invoice_number,
        order_id,
        status,
        emission_date
      FROM "${schema}".einvoices
      WHERE DATE(emission_date AT TIME ZONE '${TZ}') = $1
      `,
      [date]
    );
    results.invoices = invoices.rows;
    results.invoices_count = invoices.rows.length;

    // 3. Verificar order_ids de facturas
    const orderIdsFromInvoices = invoices.rows.map(row => row.order_id).filter(Boolean);
    results.order_ids_from_invoices = orderIdsFromInvoices;
    results.order_ids_from_invoices_count = orderIdsFromInvoices.length;

    // 4. Verificar items de órdenes paid
    if (ordersPaid.rows.length > 0) {
      const orderIds = ordersPaid.rows.map(row => row.id);
      const items = await query(
        `
        SELECT 
          oi.order_id,
          oi.product_id,
          oi.product_name,
          oi.quantity,
          oi.unit_price,
          oi.line_total,
          o.order_number
        FROM "${schema}".pos_order_items oi
        INNER JOIN "${schema}".pos_orders o ON o.id = oi.order_id
        WHERE oi.order_id = ANY($1::uuid[])
        `,
        [orderIds]
      );
      results.items_from_orders = items.rows;
      results.items_from_orders_count = items.rows.length;
    }

    // 5. Verificar items de facturas
    if (orderIdsFromInvoices.length > 0) {
      const items = await query(
        `
        SELECT 
          oi.order_id,
          oi.product_id,
          oi.product_name,
          oi.quantity,
          oi.unit_price,
          oi.line_total,
          o.order_number
        FROM "${schema}".pos_order_items oi
        INNER JOIN "${schema}".pos_orders o ON o.id = oi.order_id
        WHERE oi.order_id = ANY($1::uuid[])
        `,
        [orderIdsFromInvoices]
      );
      results.items_from_invoices = items.rows;
      results.items_from_invoices_count = items.rows.length;
    }

    // 6. Verificar movimientos de inventario existentes
    const movements = await query(
      `
      SELECT 
        im.*,
        p.name as product_name
      FROM "${schema}".inventory_movements im
      LEFT JOIN "${schema}".products p ON p.id = im.product_id
      WHERE DATE(im.created_at AT TIME ZONE '${TZ}') = $1
      `,
      [date]
    );
    results.movements = movements.rows;
    results.movements_count = movements.rows.length;

    // 7. Verificar productos con stock
    const products = await query(
      `
      SELECT 
        id,
        name,
        unit_cost,
        stock,
        selling_price
      FROM "${schema}".products
      WHERE is_active = true
      ORDER BY name
      LIMIT 20
      `
    );
    results.products = products.rows;

    res.json({
      success: true,
      date: date,
      summary: {
        orders_paid: results.orders_paid_count,
        invoices: results.invoices_count,
        order_ids_from_invoices: results.order_ids_from_invoices_count,
        items_from_orders: results.items_from_orders_count || 0,
        items_from_invoices: results.items_from_invoices_count || 0,
        movements: results.movements_count
      },
      results: results
    });

  } catch (err) {
    console.error("❌ ERROR DEBUG:", err);
    res.status(500).json({ error: err.message });
  }
});

// ===============================
// 🔁 POST /consolidate-journey
// ===============================
router.post('/consolidate-journey', authMiddleware, businessContextMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const branchId = Number(req.user?.branchId);
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      return res.status(403).json({ error: 'Branch context required' });
    }
    const date = req.body?.date || ecuadorToday();
    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const result = await client.query(
      `SELECT *
       FROM "${schema}".cash_register_journals
       WHERE branch_id = $1 AND journey_date = $2
       FOR UPDATE`,
      [branchId, date]
    );
    if (!result.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ error: 'No existe una jornada para esta fecha y sucursal' });
    }
    const consolidation = await consolidateJourney(client, {
      schemaName: schema,
      journey: result.rows[0],
      branchId,
      journeyDate: date,
      retry: true
    });
    if (consolidation.failed) {
      throw new Error(consolidation.error || 'La consolidación de inventario falló');
    }
    await client.query('COMMIT');
    transactionStarted = false;
    emitRealtimeOperation({
      businessId: req.businessId || req.user?.businessId,
      branchId,
      emissionPointId: req.user?.emissionPointId || null,
      operation: 'close',
      action: consolidation.failed ? 'failed' : 'consolidated',
      context: { journeyId: result.rows[0].id }
    });
    if (Number(consolidation.centralPost?.postedCount) > 0) {
      emitRealtimeOperation({
        businessId: req.businessId || req.user?.businessId,
        branchId,
        operation: 'cash_journey_central_posted',
        action: consolidation.centralPost.status,
        context: {
          journeyId: result.rows[0].id,
          boxId: consolidation.centralPost.boxId,
          movementIds: consolidation.centralPost.movementIds,
        },
      });
    }
    return res.status(consolidation.failed ? 409 : 200).json({
      success: !consolidation.failed,
      idempotent: consolidation.idempotent === true,
      snapshot: consolidation.snapshot || null,
      centralPost: consolidation.centralPost || null,
      error: consolidation.error || null
    });
  } catch (error) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(() => {});
    }
    return res.status(error.status || 500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

// 📦 POST /process-inventory
// ===============================
router.post('/process-inventory', authMiddleware, businessContextMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;

  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    return res.status(409).json({
      success: false,
      error: 'El inventario ya no se procesa por cierre individual; se consolida al cerrar la última caja del roster'
    });
    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;

    const abort = async (status, body) => {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(status).json(body);
    };

    const { date, force = false, closing_id = null } = req.body;
    const closingDate = date || ecuadorToday();
    const TZ = 'America/Guayaquil';

    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [schema, closingDate]
    );

    let closingId = closing_id;
    if (!closingId) {
      const closingRes = await client.query(
        `
        SELECT id FROM "${schema}".cash_register_closing
        WHERE closing_date = $1
        ORDER BY created_at DESC
        LIMIT 1
        `,
        [closingDate]
      );
      
      if (closingRes.rows.length === 0) {
        return abort(404, {
          error: 'No se encontró un cierre para esta fecha'
        });
      }
      closingId = closingRes.rows[0].id;
    }

    const processedOrders = await client.query(
      `
      SELECT COUNT(DISTINCT o.id)::int AS count
      FROM "${schema}".einvoices ei
      INNER JOIN "${schema}".pos_orders o ON o.id = ei.order_id
      WHERE DATE(ei.emission_date AT TIME ZONE '${TZ}') = $1
        AND o.inventory_processed_at IS NOT NULL
      `,
      [closingDate]
    );

    if (processedOrders.rows[0].count > 0) {
      return abort(409, {
        error: 'Una o más órdenes de esta fecha ya tienen el inventario procesado',
        processed_orders: processedOrders.rows[0].count
      });
    }

    const movementsCheck = await client.query(
      `
      SELECT COUNT(*) as count 
      FROM "${schema}".inventory_movements 
      WHERE reference_id = $1
      AND type = 'venta'
      `,
      [closingId]
    );

    if (parseInt(movementsCheck.rows[0].count) > 0) {
      return abort(409, {
        error: 'El cierre tiene movimientos históricos sin bodega y no puede reprocesarse automáticamente',
        count: parseInt(movementsCheck.rows[0].count)
      });
    }

    const branchId = Number(req.user?.branchId);
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      return abort(403, { error: 'Una sucursal válida es requerida para procesar ventas' });
    }
    const warehouseResult = await client.query(
      `SELECT id
       FROM "${schema}".warehouses
       WHERE type = 'SUCURSAL'
         AND branch_id = $1
         AND active = TRUE
       FOR SHARE`,
      [branchId]
    );
    if (warehouseResult.rows.length !== 1) {
      return abort(409, {
        error: 'La sucursal debe tener exactamente una bodega SUCURSAL activa para procesar estas ventas'
      });
    }
    const saleWarehouseId = warehouseResult.rows[0].id;

    const invoicesResult = await client.query(
      `
      SELECT 
        ei.id AS invoice_id,
        ei.invoice_number,
        o.id AS order_id,
        o.branch_id,
        oi.product_id,
        oi.quantity,
        oi.product_name,
        oi.unit_price,
        oi.line_total
      FROM "${schema}".einvoices ei
      INNER JOIN "${schema}".pos_orders o ON o.id = ei.order_id
      INNER JOIN "${schema}".pos_order_items oi ON oi.order_id = o.id
      WHERE 
        DATE(ei.emission_date AT TIME ZONE '${TZ}') = $1
        AND o.status IN ('paid', 'completed')
        AND o.inventory_processed_at IS NULL
        AND o.branch_id = $2
      `,
      [closingDate, branchId]
    );

    if (invoicesResult.rows.length === 0) {
      return abort(404, {
        message: 'No hay facturas para procesar en esta fecha'
      });
    }

    const productMovements = new Map();

    invoicesResult.rows.forEach(row => {
      const productId = row.product_id;
      const quantity = Number(row.quantity) || 0;
      const invoiceNumber = row.invoice_number || 'S/N';
      const key = `${row.order_id}:${productId}`;

      if (productMovements.has(key)) {
        const existing = productMovements.get(key);
        existing.total_quantity += quantity;
        existing.invoices.push(invoiceNumber);
      } else {
        productMovements.set(key, {
          order_id: row.order_id,
          product_id: productId,
          product_name: row.product_name || 'Producto',
          total_quantity: quantity,
          unit_price: parseFloat(row.unit_price) || 0,
          invoices: [invoiceNumber]
        });
      }
    });

    const movements = [];
    const productsUpdated = [];

    const fifoService = new FIFOService(schema, client);
    for (const data of productMovements.values()) {
      const productId = data.product_id;
      const quantityToSell = Number(data.total_quantity);
      if (!Number.isFinite(quantityToSell) || quantityToSell <= 0) {
        throw new Error(`Cantidad inválida para el producto ${productId}`);
      }
      const invoiceNumbers = data.invoices.join(', #');
      const notes = `Factura #${invoiceNumbers}`;
      const stock = await changeProductStock(client, {
        schema,
        productId,
        warehouseId: saleWarehouseId,
        delta: -quantityToSell,
        updateAggregateCost: false
      });
      const fifoResult = await fifoService.registerSale(
        productId,
        data.order_id,
        quantityToSell,
        saleWarehouseId
      );
      movements.push(fifoResult.movement);

      productsUpdated.push({
        product_id: productId,
        product_name: stock.name || data.product_name,
        quantity_sold: quantityToSell,
        previous_stock: stock.previousTotal,
        new_stock: stock.total,
        unit_cost: fifoResult.averageCost
      });
    }

    const orderIds = [...new Set(invoicesResult.rows.map(row => row.order_id))];
    const markedOrders = await client.query(
      `UPDATE "${schema}".pos_orders
       SET inventory_processed_at = NOW()
       WHERE id = ANY($1::uuid[]) AND inventory_processed_at IS NULL`,
      [orderIds]
    );
    if (markedOrders.rowCount !== orderIds.length) {
      throw new Error('No se pudieron marcar todas las órdenes con inventario procesado');
    }

    const totalInvoices = new Set(invoicesResult.rows.map(r => r.invoice_id)).size;
    const totalProducts = new Set([...productMovements.values()].map(item => item.product_id)).size;
    const totalUnits = Array.from(productMovements.values()).reduce((sum, d) => sum + d.total_quantity, 0);

    await client.query('COMMIT');
    transactionStarted = false;
    await invalidateReports(req.businessId);
    res.status(201).json({
      success: true,
      message: 'Movimientos de inventario procesados exitosamente',
      summary: {
        date: closingDate,
        closing_id: closingId,
        total_invoices: totalInvoices,
        total_products: totalProducts,
        total_units_sold: totalUnits,
        movements_created: movements.length
      },
      movements: movements,
      products_updated: productsUpdated
    });

  } catch (err) {
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('❌ ERROR ROLLBACK INVENTORY:', rollbackError);
      }
    }
    console.error("❌ ERROR PROCESSING INVENTORY:", err);
    res.status(err.status || 500).json({
      success: false,
      error: err.message,
      details: 'Error al procesar movimientos de inventario'
    });
  } finally {
    if (client) client.release();
  }
});

// ===============================
// 📊 GET /inventory-movements
// ===============================
router.get('/inventory-movements', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const date = req.query.date || ecuadorToday();
    const TZ = 'America/Guayaquil';

    const result = await query(
      `
      SELECT 
        im.id,
        im.product_id,
        p.name AS product_name,
        p.code AS product_code,
        p.unit_cost AS current_cost,
        im.type,
        im.quantity,
        im.unit_cost AS movement_cost,
        im.notes,
        im.applied,
        im.reference_id,
        im.created_at,
        (im.quantity * im.unit_cost) AS total_cost,
        CASE 
          WHEN im.quantity < 0 THEN 'SALIDA'
          WHEN im.quantity > 0 THEN 'ENTRADA'
          ELSE 'SIN MOVIMIENTO'
        END AS movement_type
      FROM "${schema}".inventory_movements im
      LEFT JOIN "${schema}".products p ON p.id = im.product_id
      WHERE DATE(im.created_at AT TIME ZONE '${TZ}') = $1
        AND im.type IN ('sale', 'venta')
      ORDER BY im.created_at DESC
      `,
      [date]
    );

    const totalProducts = result.rows.length;
    const totalUnits = result.rows.reduce((sum, row) => sum + Math.abs(row.quantity || 0), 0);
    const totalCost = result.rows.reduce((sum, row) => sum + Math.abs(row.total_cost || 0), 0);

    res.json({
      success: true,
      date: date,
      movements: result.rows,
      summary: {
        total_products: totalProducts,
        total_units_sold: totalUnits,
        total_cost: parseFloat(totalCost.toFixed(2))
      }
    });

  } catch (err) {
    console.error("❌ ERROR GETTING INVENTORY MOVEMENTS:", err);
    res.status(500).json({ error: err.message });
  }
});

// ===============================
// 🔍 GET /check-inventory-movements
// ===============================
router.get('/check-inventory-movements', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const date = req.query.date || ecuadorToday();
    const TZ = 'America/Guayaquil';

    const result = await query(
      `
      SELECT 
        COUNT(*) as total_movements,
        COUNT(DISTINCT product_id) as products_affected,
        SUM(ABS(quantity)) as total_units,
        SUM(ABS(quantity * unit_cost)) as total_cost,
        array_agg(DISTINCT product_id) as product_ids,
        array_agg(DISTINCT reference_id) as closing_ids
      FROM "${schema}".inventory_movements
      WHERE DATE(created_at AT TIME ZONE '${TZ}') = $1
        AND type IN ('sale', 'venta')
      `,
      [date]
    );

    const data = result.rows[0];
    res.json({
      success: true,
      date: date,
      has_movements: parseInt(data.total_movements || 0) > 0,
      total_movements: parseInt(data.total_movements || 0),
      products_affected: parseInt(data.products_affected || 0),
      total_units: parseInt(data.total_units || 0),
      total_cost: parseFloat(data.total_cost || 0).toFixed(2),
      product_ids: data.product_ids || [],
      closing_ids: data.closing_ids || []
    });

  } catch (err) {
    console.error("❌ ERROR CHECKING INVENTORY MOVEMENTS:", err);
    res.status(500).json({ error: err.message });
  }
});

// ===============================
// 🔄 POST /revert-inventory
// ===============================
router.post('/revert-inventory', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { closing_id, date, confirm = false } = req.body;
    const TZ = 'America/Guayaquil';

    if (!closing_id && !date) {
      return res.status(400).json({ 
        error: 'Se requiere closing_id o date para revertir' 
      });
    }

    let movementsQuery;
    let params;
    let identifier;

    if (closing_id) {
      movementsQuery = `
        SELECT im.*
        FROM "${schema}".inventory_movements im
        WHERE im.type IN ('sale', 'venta')
          AND (
            im.reference_id = $1::text
            OR (
              im.reference_type = 'cash_journey'
              AND im.reference_id = (
                SELECT journey_id::text
                FROM "${schema}".cash_register_closing
                WHERE id = $1::integer
              )
            )
            OR (
              im.reference_type = 'pos_order'
              AND im.reference_id IN (
                SELECT o.id::text
                FROM "${schema}".pos_orders o
                JOIN "${schema}".cash_register_closing c
                  ON c.journey_id = o.journey_id
                WHERE c.id = $1::integer
              )
            )
          )
      `;
      params = [closing_id];
      identifier = `cierre ${closing_id}`;
    } else if (date) {
      movementsQuery = `
        SELECT * FROM "${schema}".inventory_movements
        WHERE DATE(created_at AT TIME ZONE '${TZ}') = $1
        AND type IN ('sale', 'venta')
      `;
      params = [date];
      identifier = `fecha ${date}`;
    }

    const movements = await query(movementsQuery, params);

    if (movements.rows.length === 0) {
      return res.status(404).json({ 
        message: `No se encontraron movimientos para ${identifier}` 
      });
    }

    if (!confirm) {
      const summary = {
        total_movements: movements.rows.length,
        products: [],
        total_units: 0
      };

      const productMap = new Map();
      movements.rows.forEach(m => {
        const pid = m.product_id;
        if (!productMap.has(pid)) {
          productMap.set(pid, {
            product_id: pid,
            quantity: 0
          });
        }
        productMap.get(pid).quantity += Math.abs(m.quantity);
        summary.total_units += Math.abs(m.quantity);
      });

      summary.products = Array.from(productMap.values());

      return res.json({
        confirm_required: true,
        message: `Se encontraron ${movements.rows.length} movimientos para revertir`,
        summary: summary,
        movements: movements.rows
      });
    }

    return res.status(409).json({
      error: 'Los movimientos de venta requieren una reversión transaccional con bodega y trazabilidad FIFO; esta reversión histórica no está habilitada'
    });

  } catch (err) {
    console.error("❌ ERROR REVERTING INVENTORY:", err);
    res.status(500).json({ error: err.message });
  }
});

// ===============================
// 💵 INGRESOS EXTRAS
// ===============================
router.get('/income-extra', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const date = req.query.date || ecuadorToday();
    const scope = await resolveCashAuditScope(req, schema, {
      sessionId: req.query.session_id
    });
    if (!scope.allowed) return res.status(404).json([]);
    const conditions = ['date = $1'];
    const params = [date];
    if (scope.sessionId) {
      params.push(scope.sessionId);
      conditions.push(`cash_session_id = $${params.length}`);
    } else if (scope.sessionUserId) {
      params.push(scope.sessionUserId);
      conditions.push(`user_id = $${params.length}`);
    } else if (!scope.businessWide && (req.user?.userId || req.user?.id)) {
      params.push(String(req.user.userId || req.user.id));
      conditions.push(`user_id = $${params.length}`);
    }
    const result = await query(
      `SELECT * FROM "${schema}".incomes_extras WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC`,
      params
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/drawer-action', authMiddleware, businessContextMiddleware, handleCashDrawerActionRequest);

router.post('/income-extra', authMiddleware, businessContextMiddleware, (req, res, next) => {
  req.body = {
    ...req.body,
    payment_method: req.body?.payment_method || 'cash',
    action: 'ingreso_extra',
  };
  handleCashDrawerActionRequest(req, res, next);
});

// ===============================
// 📧 POST /send-close-email
// ===============================
router.post('/send-close-email', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const { pdfBase64, closingDate, totalVentas, totalContado, diferencia } = req.body;
    const businessId = req.user?.businessId;

    const bizRes = await query(`
      SELECT bo.email, b.name AS business_name
      FROM public.businesses b
      JOIN public.business_users bu ON bu.business_id = b.id AND bu.is_owner = TRUE
      JOIN public.business_owners bo ON bo.user_id = bu.user_id
      WHERE b.id = $1
      LIMIT 1
    `, [businessId]);

    if (!bizRes.rows.length || !bizRes.rows[0].email) {
      return res.json({ ok: false, message: 'Sin email de propietario configurado' });
    }

    const { email, business_name } = bizRes.rows[0];
    const fmtAmt = (a) => `$${parseFloat(a || 0).toFixed(2)}`;
    const fecha = closingDate || ecuadorToday();
    const hora = new Date().toLocaleTimeString('es-EC', { hour: '2-digit', minute: '2-digit' });

    const diffNum = parseFloat(diferencia || 0);
    const diffColor = diffNum > 0 ? '#059669' : diffNum < 0 ? '#ef4444' : '#64748b';
    const diffLabel = diffNum === 0 ? 'Cuadrado' : diffNum > 0 ? `Sobrante ${fmtAmt(Math.abs(diffNum))}` : `Faltante ${fmtAmt(Math.abs(diffNum))}`;

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1e293b">
        <div style="background:#ff8c42;padding:24px 28px;border-radius:10px 10px 0 0">
          <h2 style="color:#fff;margin:0;font-size:20px">${business_name}</h2>
          <p style="color:#fff3e0;margin:4px 0 0;font-size:13px">Reporte de Cierre de Caja</p>
        </div>
        <div style="background:#f8fafc;padding:24px 28px;border:1px solid #e2e8f0;border-top:none;border-radius:0 0 10px 10px">
          <p style="margin:0 0 20px;color:#475569;font-size:14px">
            Se adjunta el reporte de cierre de caja del día <strong>${fecha}</strong> generado a las <strong>${hora}</strong>.
          </p>
          <table style="width:100%;font-size:13px;border-collapse:collapse">
            <tr>
              <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Fecha</td>
              <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:700">${fecha}</td>
            </tr>
            <tr>
              <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Total Ventas</td>
              <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;font-weight:700;color:#059669">${fmtAmt(totalVentas)}</td>
            </tr>
            <tr>
              <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;color:#64748b">Total Contado</td>
              <td style="padding:7px 10px;background:#fff;border:1px solid #e2e8f0;font-weight:700">${fmtAmt(totalContado)}</td>
            </tr>
            <tr>
              <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;color:#64748b">Diferencia</td>
              <td style="padding:7px 10px;background:#f8fafc;border:1px solid #e2e8f0;font-weight:700;color:${diffColor}">${diffLabel}</td>
            </tr>
          </table>
          <p style="margin:20px 0 0;font-size:11px;color:#cbd5e1;text-align:center">
            Idon Plataforma — cierre de caja automático.
          </p>
        </div>
      </div>`;

    const attachments = pdfBase64
      ? [{ filename: `cierre-caja-${fecha}.pdf`, content: pdfBase64 }]
      : [];

    await sendGenericEmail({
      to: email,
      subject: `Cierre de Caja ${fecha} — ${business_name}`,
      html,
      businessName: business_name,
      attachments,
    });

    res.json({ ok: true, sentTo: email });
  } catch (err) {
    console.error('[SendCloseEmail]', err.message);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ===============================
// GET /opening
// ===============================
router.get('/opening', authMiddleware, businessContextMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const date = req.query.date || ecuadorToday();
    const scope = await resolveCashAuditScope(req, schema, {
      sessionId: req.query.session_id,
    });
    if (!scope.allowed) return res.status(404).json({});
    const userId = scope.sessionUserId || req.user?.id || req.user?.userId;
    if (!userId) {
      return res.status(400).json({ error: 'Usuario autenticado requerido' });
    }

    const result = await query(
      `SELECT *
       FROM "${schema}".cash_register_openings
       WHERE date = $1
         AND user_id = $2
         AND ($3::integer IS NULL OR branch_id = $3)
         AND ($4::integer IS NULL OR emission_point_id = $4)
         AND ($5::uuid IS NULL OR session_id = $5)
       ORDER BY created_at DESC
       LIMIT 1`,
      [date, userId, scope.branchId, scope.emissionPointId, scope.sessionId]
    );

    if (result.rows.length === 0) {
      if (scope.sessionOpenedAt) {
        return res.json({
          date,
          user_id: userId,
          branch_id: scope.branchId,
          emission_point_id: scope.emissionPointId,
          total_efectivo: Number(scope.sessionOpeningAmount || 0),
          monto_banca: 0,
          total_inicial: Number(scope.sessionOpeningAmount || 0),
          observaciones: 'Apertura recuperada desde la sesión de caja',
          opened_from_session: true
        });
      }
      return res.status(404).json({});
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ===============================
// POST /opening - CORREGIDO
// ===============================
router.post('/opening', authMiddleware, businessContextMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const userId   = req.user?.userId;
    const branchId = Number(req.user?.branchId);
    if (!userId) return res.status(401).json({ error: 'Authenticated user required' });
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      return res.status(403).json({ error: 'Branch context required to open cash register' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;

    const branch = await client.query(
      `SELECT id FROM "${schema}".branches WHERE id = $1 AND active = TRUE`,
      [branchId]
    );
    if (!branch.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(403).json({ error: 'Authenticated branch is not active in this business' });
    }

    const date     = req.body.date || ecuadorToday();
    const emissionPointId = Number(req.user?.emissionPointId);
    if (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(403).json({ error: 'Emission point context required to open cash register' });
    }
    const emissionPoint = await client.query(
      `SELECT ep.id
       FROM "${schema}".emission_points ep
       JOIN "${schema}".branches b ON b.id = ep.branch_id
       WHERE ep.id = $1 AND ep.branch_id = $2
         AND ep.active = TRUE AND b.active = TRUE
       LIMIT 1`,
      [emissionPointId, branchId]
    );
    if (!emissionPoint.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(403).json({ error: 'Emission point is inactive or belongs to another branch' });
    }

    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [schema, `cash-point:${branchId}:${emissionPointId}`]
    );

    const journey = await getOrCreateJourney(client, {
      schemaName: schema,
      branchId,
      journeyDate: date,
      emissionPointId,
      userId
    });
    await assertCashSessionMayOpen(client, {
      schemaName: schema,
      journeyId: journey.id,
      branchId,
      emissionPointId
    });

    const {
      moneda_001 = 0, moneda_005 = 0, moneda_010 = 0,
      moneda_025 = 0, moneda_050 = 0, moneda_100 = 0,
      billete_1  = 0, billete_5  = 0, billete_10  = 0,
      billete_20 = 0, billete_50 = 0, billete_100 = 0,
      monto_banca = 0, observaciones = null,
    } = req.body;

    const totalEfectivo =
      Number(moneda_001) * 0.01 + Number(moneda_005) * 0.05 + Number(moneda_010) * 0.10 +
      Number(moneda_025) * 0.25 + Number(moneda_050) * 0.50 + Number(moneda_100) * 1.00 +
      Number(billete_1)  * 1    + Number(billete_5)  * 5    + Number(billete_10)  * 10   +
      Number(billete_20) * 20   + Number(billete_50) * 50   + Number(billete_100) * 100;

    const totalInicial = totalEfectivo + Number(monto_banca);

    // SOLO campos que existen en la tabla (SIN user_name)
    const result = await client.query(
      `INSERT INTO "${schema}".cash_register_openings (
        user_id, date,
        moneda_001, moneda_005, moneda_010, moneda_025, moneda_050, moneda_100,
        billete_1,  billete_5,  billete_10, billete_20, billete_50, billete_100,
        total_efectivo, monto_banca, total_inicial, observaciones,
        journey_id, branch_id, emission_point_id
      ) VALUES (
        $1,  $2,
        $3,  $4,  $5,  $6,  $7,  $8,
        $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18,
        $19, $20, $21
      ) RETURNING *`,
      [
        userId, date,
        Number(moneda_001), Number(moneda_005), Number(moneda_010),
        Number(moneda_025), Number(moneda_050), Number(moneda_100),
        Number(billete_1),  Number(billete_5),  Number(billete_10),
        Number(billete_20), Number(billete_50), Number(billete_100),
        parseFloat(totalEfectivo.toFixed(2)),
        Number(monto_banca),
        parseFloat(totalInicial.toFixed(2)),
        observaciones,
        journey.id,
        branchId,
        emissionPointId
      ]
    );

    // --- Nueva sesión de caja vinculada a la jornada ---
    let session = null;
    if (branchId && emissionPointId) {
      const sessionResult = await client.query(
        `INSERT INTO "${schema}".cash_register_sessions
         (journey_id, branch_id, emission_point_id, opened_by, status, opening_amount, opening_note)
         VALUES ($1, $2, $3, $4, 'open', $5, $6)
         RETURNING id, journey_id, branch_id, emission_point_id, opened_by, opened_at`,
        [journey.id, branchId, emissionPointId, userId, parseFloat(totalInicial.toFixed(2)), observaciones]
      );
      session = sessionResult.rows[0];
      if (!session) {
        throw new Error('No se pudo crear la sesión de caja');
      }
      await client.query(
        `UPDATE "${schema}".cash_register_openings
         SET session_id = $1
         WHERE id = $2`,
        [session.id, result.rows[0].id]
      );
      await bindSessionToParticipant(client, {
        schemaName: schema,
        journeyId: journey.id,
        emissionPointId,
        sessionId: session.id,
        openedBy: userId
      });
    }

    await client.query(
      `INSERT INTO "${schema}".audit_logs
        (user_id, branch_id, table_name, action, new_values, description)
       VALUES ($1, $2, 'cash_drawer', 'apertura_caja', $3, $4)`,
      [
        userId,
        branchId,
        JSON.stringify({
          efectivo_inicial: parseFloat(totalEfectivo.toFixed(2)),
          banca_inicial: Number(monto_banca),
          total_inicial: parseFloat(totalInicial.toFixed(2)),
          denominaciones: {
            moneda_001: Number(moneda_001),
            moneda_005: Number(moneda_005),
            moneda_010: Number(moneda_010),
            moneda_025: Number(moneda_025),
            moneda_050: Number(moneda_050),
            moneda_100: Number(moneda_100),
            billete_1: Number(billete_1),
            billete_5: Number(billete_5),
            billete_10: Number(billete_10),
            billete_20: Number(billete_20),
            billete_50: Number(billete_50),
            billete_100: Number(billete_100)
          },
          observaciones: observaciones || null,
          fecha_apertura: date
        }),
        'Apertura de caja completada'
      ]
    );

    await client.query('COMMIT');
    transactionStarted = false;
    res.status(201).json({ ...result.rows[0], session_id: session?.id || null });
  } catch (err) {
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        console.error('❌ ERROR ROLLBACK OPENING:', rollbackErr);
      }
    }
    console.error('❌ Error en POST /opening:', err);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    client?.release();
  }
});

// ================================
// GET /audit/filters - SUCURSALES Y CAJAS DISPONIBLES PARA AUDITORÍA
// ================================
router.get(
  '/audit/filters',
  authMiddleware,
  businessContextMiddleware,
  requireFeatureAction('pos.cash_register', 'read'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const scope = await resolveCashAuditScope(req, schema, {
        wholeBusiness: true,
        sessionId: req.query.session_id,
      });
      if (!scope.allowed) return res.json({ branches: [], emissionPoints: [] });

      const params = [];
      const conditions = ['b.active = TRUE'];
      if (scope.branchId != null) {
        params.push(scope.branchId);
        conditions.push(`b.id = $${params.length}`);
      }
      if (scope.emissionPointId != null) {
        params.push(scope.emissionPointId);
        conditions.push(`ep.id = $${params.length}`);
      }

      const { rows } = await query(
        `SELECT b.id AS branch_id, b.code AS branch_code, b.name AS branch_name,
                ep.id AS emission_point_id, ep.code AS emission_point_code,
                ep.description AS emission_point_name
         FROM "${schema}".branches b
         LEFT JOIN "${schema}".emission_points ep
           ON ep.branch_id = b.id AND ep.active = TRUE
         WHERE ${conditions.join(' AND ')}
         ORDER BY b.name, ep.code`,
        params
      );
      const branches = new Map();
      const emissionPoints = [];
      for (const row of rows) {
        if (!branches.has(row.branch_id)) {
          branches.set(row.branch_id, {
            id: row.branch_id,
            code: row.branch_code,
            name: row.branch_name,
          });
        }
        if (row.emission_point_id != null) {
          emissionPoints.push({
            id: row.emission_point_id,
            branch_id: row.branch_id,
            code: row.emission_point_code,
            name: row.emission_point_name,
          });
        }
      }
      return res.json({
        branches: [...branches.values()],
        emissionPoints,
      });
    } catch (error) {
      console.error('Error en audit/filters:', error);
      return res.status(error.status || 500).json({ error: error.message });
    }
  }
);

// ================================
// GET /audit/openings - TODAS LAS APERTURAS CON DATOS DEL USUARIO
// ================================
router.get(
  '/audit/openings',
  authMiddleware,
  businessContextMiddleware,
  requireFeatureAction('pos.cash_register', 'read'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    const scope = await resolveCashAuditScope(req, schema, {
      wholeBusiness: true,
      sessionId: req.query.session_id,
    });
    if (!scope.allowed) return res.json([]);

    const conditions = [];
    const params = [];
    const openingStatusExpression = `COALESCE(
      audit_session.status,
      CASE WHEN EXISTS (
        SELECT 1
        FROM "${schema}".cash_register_closing status_closing
        WHERE (
          o.journey_id IS NOT NULL
          AND status_closing.journey_id = o.journey_id
          AND status_closing.emission_point_id = o.emission_point_id
        ) OR (
          status_closing.branch_id = o.branch_id
          AND status_closing.emission_point_id = o.emission_point_id
          AND status_closing.closing_date = o.date
        )
      ) THEN 'closed' ELSE 'open' END
    )`;
    appendCashAuditFilters(req, scope, conditions, params, {
      branchColumn: 'o.branch_id',
      emissionPointColumn: 'o.emission_point_id',
      dateColumn: 'o.date',
      userIdColumn: 'o.user_id',
      searchColumns: [
        `COALESCE(u_public.first_name || ' ' || u_public.last_name, '')`,
        `COALESCE(u_public.email, '')`,
        `COALESCE(u_schema.first_name || ' ' || u_schema.last_name, '')`,
        `COALESCE(u_schema.email, '')`,
        'o.user_id::text',
        'b.name',
        'ep.code',
        'ep.description',
      ],
      statusExpression: openingStatusExpression,
    });
    if (scope.sessionId) {
      params.push(scope.sessionId);
      conditions.push(`audit_session.id = $${params.length}`);
    }

    const result = await query(
      `
      SELECT 
        o.id,
        o.user_id,
        audit_session.id AS session_id,
        COALESCE(
          u_public.first_name || ' ' || u_public.last_name,
          u_public.email,
          u_schema.first_name || ' ' || u_schema.last_name,
          u_schema.email,
          o.user_id::text
        ) AS user_name,
        COALESCE(
          u_public.email,
          u_schema.email
        ) AS user_email,
        o.date,
        COALESCE(audit_session.journey_id, o.journey_id) AS journey_id,
        COALESCE(audit_session.journey_status, journey.status) AS journey_status,
        journey.journey_date,
        o.branch_id,
        b.code AS branch_code,
        b.name AS branch_name,
        o.emission_point_id,
        ep.code AS emission_point_code,
        ep.description AS emission_point_name,
        ep.description AS emission_point_description,
        COALESCE(
          audit_session.opened_at,
          o.created_at AT TIME ZONE 'America/Guayaquil'
        ) AS opened_at,
        audit_session.closed_at,
        COALESCE(audit_session.opening_amount, o.total_inicial) AS opening_amount,
        ${openingStatusExpression} AS status,
        o.total_efectivo,
        o.monto_banca,
        o.total_inicial,
        o.observaciones,
        o.created_at,
        o.moneda_001,
        o.moneda_005,
        o.moneda_010,
        o.moneda_025,
        o.moneda_050,
        o.moneda_100,
        o.billete_1,
        o.billete_5,
        o.billete_10,
        o.billete_20,
        o.billete_50,
        o.billete_100
      FROM "${schema}".cash_register_openings o
      LEFT JOIN public.users u_public ON u_public.id::text = o.user_id::text
      LEFT JOIN "${schema}".users u_schema ON u_schema.id::text = o.user_id::text
      LEFT JOIN "${schema}".branches b ON b.id = o.branch_id
      LEFT JOIN "${schema}".emission_points ep
        ON ep.id = o.emission_point_id AND ep.branch_id = o.branch_id
      LEFT JOIN LATERAL (
        SELECT crs.id, crs.journey_id, crs.status, crs.opened_at, crs.closed_at,
               crs.opening_amount, j.status AS journey_status
        FROM "${schema}".cash_register_sessions crs
        LEFT JOIN "${schema}".cash_register_journals j ON j.id = crs.journey_id
        WHERE crs.id = o.session_id
           OR (
             o.session_id IS NULL
             AND crs.branch_id = o.branch_id
          AND crs.emission_point_id = o.emission_point_id
          AND (
            (o.journey_id IS NOT NULL AND crs.journey_id = o.journey_id)
            OR (
              crs.opened_by = o.user_id
              AND (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date = o.date
            )
          )
           )
        ORDER BY CASE
                   WHEN crs.id = o.session_id THEN 0
                   WHEN o.journey_id IS NOT NULL AND crs.journey_id = o.journey_id THEN 1
                   ELSE 2
                 END,
                 crs.opened_at DESC
        LIMIT 1
      ) audit_session ON TRUE
      LEFT JOIN "${schema}".cash_register_journals journey
        ON journey.id = COALESCE(audit_session.journey_id, o.journey_id)
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY o.created_at DESC
      `,
      params
    );
    return res.json(result.rows);
    
  } catch (err) {
    console.error('❌ Error en audit/openings:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ================================
// GET /audit/closings - TODOS LOS CIERRES CON DATOS DEL USUARIO
// ================================
router.get(
  '/audit/closings',
  authMiddleware,
  businessContextMiddleware,
  requireFeatureAction('pos.cash_register', 'read'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    const scope = await resolveCashAuditScope(req, schema, {
      wholeBusiness: true,
      sessionId: req.query.session_id,
    });
    if (!scope.allowed) return res.json([]);

    const conditions = [];
    const params = [];
    appendCashAuditFilters(req, scope, conditions, params, {
      branchColumn: 'c.branch_id',
      emissionPointColumn: 'c.emission_point_id',
      dateColumn: 'c.closing_date',
      userIdColumn: 'c.closing_user_id',
      searchColumns: [
        `COALESCE(u_public.first_name || ' ' || u_public.last_name, '')`,
        `COALESCE(u_public.email, '')`,
        `COALESCE(u_schema.first_name || ' ' || u_schema.last_name, '')`,
        `COALESCE(u_schema.email, '')`,
        'COALESCE(c.closing_user_id::text, c.closing_user_id_legacy)',
        'b.name',
        'ep.code',
        'ep.description',
      ],
      statusExpression: "'closed'",
    });
    if (scope.sessionId) {
      params.push(scope.sessionId);
      conditions.push(`audit_session.id = $${params.length}`);
    }

    const result = await query(
      `
      SELECT 
        c.id,
        COALESCE(c.closing_user_id::text, c.closing_user_id_legacy) AS closing_user_id,
        audit_session.id AS session_id,
        COALESCE(
          u_public.first_name || ' ' || u_public.last_name,
          u_public.email,
          u_schema.first_name || ' ' || u_schema.last_name,
          u_schema.email,
          c.closing_user_id::text,
          c.closing_user_id_legacy
        ) AS closing_user_name,
        COALESCE(
          u_public.email,
          u_schema.email
        ) AS closing_user_email,
        COALESCE(
          u_public.first_name || ' ' || u_public.last_name,
          u_public.email,
          u_schema.first_name || ' ' || u_schema.last_name,
          u_schema.email,
          c.closing_user_id::text,
          c.closing_user_id_legacy
        ) AS user_name,
        COALESCE(u_public.email, u_schema.email) AS user_email,
        c.closing_date,
        COALESCE(audit_session.journey_id, c.journey_id) AS journey_id,
        COALESCE(audit_session.journey_status, journey.status) AS journey_status,
        journey.journey_date,
        c.branch_id,
        b.code AS branch_code,
        b.name AS branch_name,
        c.emission_point_id,
        ep.code AS emission_point_code,
        ep.description AS emission_point_name,
        ep.description AS emission_point_description,
        audit_session.opened_at,
        COALESCE(
          audit_session.closed_at,
          (c.closing_date + c.closing_time) AT TIME ZONE 'America/Guayaquil'
        ) AS closed_at,
        audit_session.opening_amount,
        'closed'::text AS status,
        c.closing_time,
        c.cash_counted,
        c.cash_system,
        c.diff_cash,
        c.transfer_counted,
        c.transfer_system,
        c.diff_transfer,
        c.card_counted,
        c.card_system,
        c.diff_card,
        c.orders_counted,
        c.orders_system,
        c.diff_orders,
        c.extras,
        c.expenses_total,
        c.total_counted,
        c.total_system,
        c.diff_total,
        c.net_system,
        c.net_counted,
        c.diff_net,
        c.remarks,
        c.created_at
      FROM "${schema}".cash_register_closing c
      LEFT JOIN public.users u_public ON u_public.id::text = c.closing_user_id::text
      LEFT JOIN "${schema}".users u_schema ON u_schema.id::text = c.closing_user_id::text
      LEFT JOIN "${schema}".branches b ON b.id = c.branch_id
      LEFT JOIN "${schema}".emission_points ep
        ON ep.id = c.emission_point_id AND ep.branch_id = c.branch_id
      LEFT JOIN "${schema}".cash_register_journal_participants jp
        ON jp.closing_id = c.id
       AND jp.emission_point_id = c.emission_point_id
      LEFT JOIN LATERAL (
        SELECT crs.id, crs.journey_id, crs.opened_at, crs.closed_at,
               crs.opening_amount, j.status AS journey_status
        FROM "${schema}".cash_register_sessions crs
        LEFT JOIN "${schema}".cash_register_journals j
          ON j.id = COALESCE(crs.journey_id, c.journey_id)
        WHERE (
            c.session_id IS NOT NULL
            AND crs.id = c.session_id
          )
          OR (
            c.session_id IS NULL
            AND crs.branch_id = c.branch_id
          AND crs.emission_point_id = c.emission_point_id
          AND (
            (jp.session_id IS NOT NULL AND crs.id = jp.session_id)
            OR (
              jp.session_id IS NULL
              AND (
                (c.journey_id IS NOT NULL AND crs.journey_id = c.journey_id)
                OR (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date = c.closing_date
              )
              AND crs.opened_at <=
                (c.closing_date + c.closing_time) AT TIME ZONE 'America/Guayaquil'
            )
          )
          )
        ORDER BY CASE
                     WHEN crs.id = c.session_id THEN 0
                     WHEN crs.id = jp.session_id THEN 1
                     ELSE 2
                   END,
                 crs.opened_at DESC
        LIMIT 1
      ) audit_session ON TRUE
      LEFT JOIN "${schema}".cash_register_journals journey
        ON journey.id = COALESCE(audit_session.journey_id, c.journey_id)
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY c.created_at DESC
      `,
      params
    );
    return res.json(result.rows);
    
  } catch (err) {
    console.error('❌ Error en audit/closings:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ================================
// GET /audit/sessions - JORNADAS Y SESIONES POR SUCURSAL/CAJA
// ================================
router.get(
  '/audit/sessions',
  authMiddleware,
  businessContextMiddleware,
  requireFeatureAction('pos.cash_register', 'read'),
  async (req, res) => {
    try {
      const schema = await getSchemaName(req);
      if (!schema) return res.status(400).json({ error: 'Business context required' });
      const scope = await resolveCashAuditScope(req, schema, {
        wholeBusiness: true,
        sessionId: req.query.session_id,
      });
      if (!scope.allowed) return res.json([]);

      const conditions = [];
      const params = [];
      appendCashAuditFilters(req, scope, conditions, params, {
        branchColumn: 'crs.branch_id',
        emissionPointColumn: 'crs.emission_point_id',
        dateColumn: `(crs.opened_at AT TIME ZONE 'America/Guayaquil')::date`,
        userIdColumn: 'crs.opened_by',
        searchColumns: [
          `COALESCE(u_public.first_name || ' ' || u_public.last_name, '')`,
          `COALESCE(u_public.email, '')`,
          `COALESCE(u_schema.first_name || ' ' || u_schema.last_name, '')`,
          `COALESCE(u_schema.email, '')`,
          'crs.opened_by::text',
          'b.name',
          'ep.code',
          'ep.description',
        ],
        statusExpression: 'crs.status',
        keepOpenOutsideDateRange: true,
      });
      if (scope.sessionId) {
        params.push(scope.sessionId);
        conditions.push(`crs.id = $${params.length}`);
      }

      const { rows } = await query(
        `SELECT
           crs.id AS session_id,
           crs.journey_id,
           crs.branch_id,
           b.code AS branch_code,
           b.name AS branch_name,
           crs.emission_point_id,
           ep.code AS emission_point_code,
           ep.description AS emission_point_name,
           ep.description AS emission_point_description,
           crs.opened_by,
           COALESCE(
             u_public.first_name || ' ' || u_public.last_name,
             u_public.email,
             u_schema.first_name || ' ' || u_schema.last_name,
             u_schema.email,
             crs.opened_by::text
           ) AS opened_by_name,
           COALESCE(u_public.email, u_schema.email) AS opened_by_email,
           COALESCE(
             u_public.first_name || ' ' || u_public.last_name,
             u_public.email,
             u_schema.first_name || ' ' || u_schema.last_name,
             u_schema.email,
             crs.opened_by::text
           ) AS user_name,
           COALESCE(u_public.email, u_schema.email) AS user_email,
           crs.status,
           crs.opened_at,
           crs.closed_at,
           crs.opening_amount,
           crs.closing_amount,
           j.journey_date,
           j.status AS journey_status,
           j.status AS consolidation_status,
           COALESCE(roster.roster_total, 0)::int AS roster_total,
           COALESCE(roster.roster_open, 0)::int AS roster_open,
           COALESCE(roster.roster_closed, 0)::int AS roster_closed,
           jp.status AS participant_status,
           opening.id AS opening_id,
           opening.date AS opening_date,
           opening.total_inicial AS opening_total,
           closing.id AS closing_id,
           closing.closing_date,
           closing.closing_time,
           closing.total_counted,
           closing.total_system,
           closing.diff_total
         FROM "${schema}".cash_register_sessions crs
         LEFT JOIN "${schema}".branches b ON b.id = crs.branch_id
         LEFT JOIN "${schema}".emission_points ep
           ON ep.id = crs.emission_point_id AND ep.branch_id = crs.branch_id
         LEFT JOIN "${schema}".cash_register_journals j ON j.id = crs.journey_id
         LEFT JOIN "${schema}".cash_register_journal_participants jp
           ON jp.journal_id = crs.journey_id
          AND jp.emission_point_id = crs.emission_point_id
         LEFT JOIN public.users u_public ON u_public.id = crs.opened_by
         LEFT JOIN "${schema}".users u_schema ON u_schema.id = crs.opened_by
         LEFT JOIN LATERAL (
           SELECT
             COUNT(DISTINCT participant.emission_point_id)::int AS roster_total,
             (COUNT(DISTINCT participant.emission_point_id)
               FILTER (WHERE roster_session.status = 'open'))::int AS roster_open,
             (COUNT(DISTINCT participant.emission_point_id) FILTER (
               WHERE participant.status = 'closed'
                  OR roster_session.status = 'closed'
             ))::int AS roster_closed
           FROM "${schema}".cash_register_journal_participants participant
           LEFT JOIN LATERAL (
             SELECT rs.status
             FROM "${schema}".cash_register_sessions rs
             WHERE rs.journey_id = participant.journal_id
               AND rs.emission_point_id = participant.emission_point_id
             ORDER BY rs.opened_at DESC
             LIMIT 1
           ) roster_session ON TRUE
           WHERE participant.journal_id = crs.journey_id
         ) roster ON TRUE
         LEFT JOIN LATERAL (
           SELECT o.id, o.date, o.total_inicial
           FROM "${schema}".cash_register_openings o
           WHERE o.session_id = crs.id
              OR (
                o.session_id IS NULL
                AND (
                  (
                    crs.journey_id IS NOT NULL
                    AND o.journey_id = crs.journey_id
                    AND o.emission_point_id = crs.emission_point_id
                  ) OR (
                    o.branch_id = crs.branch_id
                    AND o.emission_point_id = crs.emission_point_id
                    AND o.user_id = crs.opened_by
                    AND o.date = (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date
                  )
                )
           )
           ORDER BY CASE WHEN o.session_id = crs.id THEN 0
                         WHEN o.user_id = crs.opened_by THEN 1 ELSE 2 END,
                    o.created_at DESC
           LIMIT 1
         ) opening ON TRUE
         LEFT JOIN LATERAL (
           SELECT c.id, c.closing_date, c.closing_time,
                  c.total_counted, c.total_system, c.diff_total
           FROM "${schema}".cash_register_closing c
           WHERE c.session_id = crs.id
              OR (
                c.session_id IS NULL
                AND (
                  (
                    crs.journey_id IS NOT NULL
                    AND c.journey_id = crs.journey_id
                    AND c.emission_point_id = crs.emission_point_id
                  ) OR (
                    c.branch_id = crs.branch_id
                    AND c.emission_point_id = crs.emission_point_id
                    AND c.closing_date = (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date
                  )
                )
           )
           ORDER BY CASE WHEN c.session_id = crs.id THEN 0
                         WHEN c.id = jp.closing_id THEN 1 ELSE 2 END,
                    c.created_at DESC
           LIMIT 1
         ) closing ON TRUE
         ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
         ORDER BY crs.opened_at DESC
         LIMIT 1000`,
        params
      );
      return res.json(rows);
    } catch (error) {
      console.error('Error en audit/sessions:', error);
      return res.status(error.status || 500).json({ error: error.message });
    }
  }
);

// ================================
// GET /audit/summary - RESUMEN DE APERTURAS Y CIERRES POR USUARIO
// ================================
router.get(
  '/audit/summary',
  authMiddleware,
  businessContextMiddleware,
  requireFeatureAction('pos.cash_register', 'read'),
  async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    const scope = await resolveCashAuditScope(req, schema);
    if (!scope.allowed) {
      return res.json({
        date: req.query.date || ecuadorToday(),
        user: { id: req.user?.userId || req.user?.id, opening: null, closing: null, has_opening: false, has_closing: false },
        summary: { total_openings: 0, total_closings: 0, openings: [], closings: [] },
      });
    }

    const { date, userId } = req.query;
    const targetDate = date || ecuadorToday();
    const targetUserId = scope.businessWide && userId
      ? userId
      : req.user?.userId || req.user?.id;
    
    if (!targetUserId) {
      return res.status(400).json({ error: 'User ID required' });
    }

    const openingConditions = ['o.date = $1', 'o.user_id = $2'];
    const openingParams = [targetDate, targetUserId];
    if (scope.branchId != null) {
      openingParams.push(scope.branchId);
      openingConditions.push(`o.branch_id = $${openingParams.length}`);
    }
    if (scope.emissionPointId != null) {
      openingParams.push(scope.emissionPointId);
      openingConditions.push(`o.emission_point_id = $${openingParams.length}`);
    }
    const closingConditions = ['c.closing_date = $1', 'c.closing_user_id = $2'];
    const closingParams = [targetDate, targetUserId];
    if (scope.branchId != null) {
      closingParams.push(scope.branchId);
      closingConditions.push(`c.branch_id = $${closingParams.length}`);
    }
    if (scope.emissionPointId != null) {
      closingParams.push(scope.emissionPointId);
      closingConditions.push(`c.emission_point_id = $${closingParams.length}`);
    }
    const allOpeningConditions = ['o.date = $1'];
    const allOpeningParams = [targetDate];
    if (scope.branchId != null) {
      allOpeningParams.push(scope.branchId);
      allOpeningConditions.push(`o.branch_id = $${allOpeningParams.length}`);
    }
    if (scope.emissionPointId != null) {
      allOpeningParams.push(scope.emissionPointId);
      allOpeningConditions.push(`o.emission_point_id = $${allOpeningParams.length}`);
    }
    const allClosingConditions = ['c.closing_date = $1'];
    const allClosingParams = [targetDate];
    if (scope.branchId != null) {
      allClosingParams.push(scope.branchId);
      allClosingConditions.push(`c.branch_id = $${allClosingParams.length}`);
    }
    if (scope.emissionPointId != null) {
      allClosingParams.push(scope.emissionPointId);
      allClosingConditions.push(`c.emission_point_id = $${allClosingParams.length}`);
    }
    
    // Obtener apertura del día para el usuario específico
    const openingResult = await query(
      `
      SELECT 
        o.id,
        o.user_id,
        COALESCE(
          u_public.first_name || ' ' || u_public.last_name,
          u_public.email,
          u_schema.first_name || ' ' || u_schema.last_name,
          u_schema.email,
          o.user_id::text
        ) AS user_name,
        COALESCE(
          u_public.email,
          u_schema.email
        ) AS user_email,
        o.date,
        o.total_efectivo,
        o.monto_banca,
        o.total_inicial,
        o.observaciones,
        o.created_at,
        o.moneda_001,
        o.moneda_005,
        o.moneda_010,
        o.moneda_025,
        o.moneda_050,
        o.moneda_100,
        o.billete_1,
        o.billete_5,
        o.billete_10,
        o.billete_20,
        o.billete_50,
        o.billete_100
      FROM "${schema}".cash_register_openings o
      LEFT JOIN public.users u_public ON u_public.id::text = o.user_id::text
      LEFT JOIN "${schema}".users u_schema ON u_schema.id::text = o.user_id::text
      WHERE ${openingConditions.join(' AND ')}
      ORDER BY o.created_at DESC 
      LIMIT 1
      `,
      openingParams
    );
    
    // Obtener cierre del día para el usuario específico
    const closingResult = await query(
      `
      SELECT 
        c.id,
        COALESCE(c.closing_user_id::text, c.closing_user_id_legacy) AS closing_user_id,
        COALESCE(
          u_public.first_name || ' ' || u_public.last_name,
          u_public.email,
          u_schema.first_name || ' ' || u_schema.last_name,
          u_schema.email,
          c.closing_user_id::text,
          c.closing_user_id_legacy
        ) AS closing_user_name,
        COALESCE(
          u_public.email,
          u_schema.email
        ) AS closing_user_email,
        c.closing_date,
        c.closing_time,
        c.cash_counted,
        c.cash_system,
        c.diff_cash,
        c.transfer_counted,
        c.transfer_system,
        c.diff_transfer,
        c.card_counted,
        c.card_system,
        c.diff_card,
        c.orders_counted,
        c.orders_system,
        c.diff_orders,
        c.extras,
        c.expenses_total,
        c.total_counted,
        c.total_system,
        c.diff_total,
        c.net_system,
        c.net_counted,
        c.diff_net,
        c.remarks,
        c.created_at
      FROM "${schema}".cash_register_closing c
      LEFT JOIN public.users u_public ON u_public.id::text = c.closing_user_id::text
      LEFT JOIN "${schema}".users u_schema ON u_schema.id::text = c.closing_user_id::text
      WHERE ${closingConditions.join(' AND ')}
      ORDER BY c.created_at DESC 
      LIMIT 1
      `,
      closingParams
    );
    
    // Obtener todas las aperturas del día (para mostrar quiénes abrieron)
    const allOpeningsResult = await query(
      `
      SELECT 
        o.id,
        o.user_id,
        COALESCE(
          u_public.first_name || ' ' || u_public.last_name,
          u_public.email,
          u_schema.first_name || ' ' || u_schema.last_name,
          u_schema.email,
          o.user_id::text
        ) AS user_name,
        COALESCE(
          u_public.email,
          u_schema.email
        ) AS user_email,
        o.date,
        o.total_inicial,
        o.created_at
      FROM "${schema}".cash_register_openings o
      LEFT JOIN public.users u_public ON u_public.id::text = o.user_id::text
      LEFT JOIN "${schema}".users u_schema ON u_schema.id::text = o.user_id::text
      WHERE ${allOpeningConditions.join(' AND ')}
      ORDER BY o.created_at DESC
      `,
      allOpeningParams
    );
    
    // Obtener todos los cierres del día (para mostrar quiénes cerraron)
    const allClosingsResult = await query(
      `
      SELECT 
        c.id,
        COALESCE(c.closing_user_id::text, c.closing_user_id_legacy) AS closing_user_id,
        COALESCE(
          u_public.first_name || ' ' || u_public.last_name,
          u_public.email,
          u_schema.first_name || ' ' || u_schema.last_name,
          u_schema.email,
          c.closing_user_id::text,
          c.closing_user_id_legacy
        ) AS closing_user_name,
        COALESCE(
          u_public.email,
          u_schema.email
        ) AS closing_user_email,
        c.closing_date,
        c.total_counted,
        c.total_system,
        c.diff_total,
        c.created_at
      FROM "${schema}".cash_register_closing c
      LEFT JOIN public.users u_public ON u_public.id::text = c.closing_user_id::text
      LEFT JOIN "${schema}".users u_schema ON u_schema.id::text = c.closing_user_id::text
      WHERE ${allClosingConditions.join(' AND ')}
      ORDER BY c.created_at DESC
      `,
      allClosingParams
    );
    
    res.json({
      date: targetDate,
      user: {
        id: targetUserId,
        opening: openingResult.rows[0] || null,
        closing: closingResult.rows[0] || null,
        has_opening: openingResult.rows.length > 0,
        has_closing: closingResult.rows.length > 0
      },
      summary: {
        total_openings: allOpeningsResult.rows.length,
        total_closings: allClosingsResult.rows.length,
        openings: allOpeningsResult.rows,
        closings: allClosingsResult.rows
      }
    });
    
  } catch (err) {
    console.error('❌ Error en audit/summary:', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;