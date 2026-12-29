import * as expenseService from '../services/expenseService.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { ecuadorToday } from '../utils/dateHelper.js';
import { query } from '../config/database.js';
import { emitToBusiness } from '../socket.js';
import { invalidateFinancialCaches } from '../utils/financialCache.js';
import { runInTransaction } from '../utils/transaction.js';
import { emitToBranch } from '../socket.js';
import crypto from 'node:crypto';
import {
  appendBranchCondition,
  resolveBranchScope
} from '../utils/branchScope.js';
import { hasBusinessWideSalesAccess } from '../utils/salesReadScope.js';
import {
  normalizePaymentMethod,
  registerExpense,
  resolveOptionalBox
} from '../services/cashCentralService.js';

export const assertExpenseCashDayIsOpen = async (client, schema, expense) => {
  if (expense.branch_id == null) return;

  const { rows } = await client.query(
    `SELECT EXISTS (
       SELECT 1
       FROM "${schema}".cash_register_closing closing
       LEFT JOIN "${schema}".cash_register_sessions session
         ON session.id = closing.session_id
       WHERE closing.closing_date = $1::date
         AND COALESCE(closing.branch_id, session.branch_id) = $2
     ) AS is_closed`,
    [expense.date, expense.branch_id]
  );
  if (rows[0]?.is_closed) {
    const error = new Error(
      'No se puede modificar este gasto porque la jornada de caja de ese día ya está cerrada'
    );
    error.status = 409;
    throw error;
  }
};

// Listar gastos con filtros avanzados (date_from, date_to, category_id)
export const getAllExpenses = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { date_from, date_to, category_id } = req.query;
    const requestedBranchId = req.query.branch_id ?? req.query.branchId;
    const requestedEmissionPointId =
      req.query.emission_point_id ?? req.query.emissionPointId;
    const hasEmissionPointFilter =
      requestedEmissionPointId != null &&
      requestedEmissionPointId !== '' &&
      requestedEmissionPointId !== 'all';
    const emissionPointId = hasEmissionPointFilter
      ? Number(requestedEmissionPointId)
      : null;
    if (hasEmissionPointFilter &&
        (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0)) {
      return res.status(400).json({ error: 'Filtro de punto de emisión inválido' });
    }

    const showUnassigned = requestedBranchId === 'unassigned';
    if (showUnassigned && !hasBusinessWideSalesAccess(req.user)) {
      return res.status(403).json({ error: 'No tienes acceso a gastos sin sucursal' });
    }
    if (showUnassigned && emissionPointId != null) {
      return res.status(400).json({
        error: 'No se puede filtrar por punto de emisión en gastos sin sucursal'
      });
    }

    const branchScope = showUnassigned
      ? null
      : await resolveBranchScope(schema, req.user, requestedBranchId);

    const authorizationColumns = await query(
      `SELECT
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1
             AND table_name = 'cash_drawer_movements'
             AND column_name = 'expense_id'
         ) AS has_movement_expense,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1
             AND table_name = 'audit_logs'
             AND column_name = 'record_id'
         ) AS has_audit_record,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1
             AND table_name = 'audit_logs'
             AND column_name = 'table_name'
         ) AS has_audit_table_name,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1
             AND table_name = 'audit_logs'
             AND column_name = 'new_values'
         ) AS has_audit_values,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1
             AND table_name = 'expenses'
             AND column_name = 'emission_point_id'
         ) AS has_expense_emission_point`,
      [schema]
    );
    const authorizationInfo = authorizationColumns.rows[0] || {};
    if (emissionPointId != null &&
        authorizationInfo.has_expense_emission_point !== true) {
      return res.status(409).json({
        error: 'El filtro de punto de emisión no está disponible en este negocio'
      });
    }

    if (emissionPointId != null) {
      const pointParams = [emissionPointId];
      const pointScopeCondition = appendBranchCondition('ep', branchScope, pointParams);
      const pointScope = pointScopeCondition ? ` AND ${pointScopeCondition}` : '';
      const accessiblePoint = await query(
        `SELECT ep.id
         FROM "${schema}".emission_points ep
         JOIN "${schema}".branches b ON b.id = ep.branch_id AND b.active = TRUE
         WHERE ep.id = $1 AND ep.active = TRUE${pointScope}
         LIMIT 1`,
        pointParams
      );
      if (!accessiblePoint.rows.length) {
        return res.status(403).json({
          error: 'No tienes acceso al punto de emisión seleccionado'
        });
      }
    }

    const hasAuthorizationDetails =
      authorizationInfo.has_movement_expense === true &&
      authorizationInfo.has_audit_record === true &&
      authorizationInfo.has_audit_table_name === true &&
      authorizationInfo.has_audit_values === true;
    const authorizationJoins = hasAuthorizationDetails
      ? `LEFT JOIN "${schema}".cash_drawer_movements cdm
           ON cdm.expense_id = e.id AND cdm.movement_type = 'expense'
         LEFT JOIN LATERAL (
           SELECT NULLIF(BTRIM(al.new_values->>'manager'), '') AS authorized_by,
                  al.created_at AS authorized_at
           FROM "${schema}".audit_logs al
           WHERE al.table_name = 'cash_drawer'
             AND al.record_id::text = cdm.id::text
             AND NULLIF(BTRIM(al.new_values->>'manager'), '') IS NOT NULL
           ORDER BY al.created_at DESC
           LIMIT 1
         ) expense_authorization ON TRUE`
      : '';
    const authorizationSelect = hasAuthorizationDetails
      ? `expense_authorization.authorized_by,
         expense_authorization.authorized_at`
      : `NULL::text AS authorized_by, NULL::timestamptz AS authorized_at`;
    
    let sql = `
      SELECT e.id, e.date, e.description, e.amount, e.reference, e.payment_method,
             e.cash_central_box_id,
             e.created_by, e.created_at, e.category_id, e.branch_id,
             b.name AS branch_name, b.code AS branch_code,
             c.name as category_name,
             EXISTS (
               SELECT 1
               FROM "${schema}".cash_register_closing closing
               LEFT JOIN "${schema}".cash_register_sessions session
                 ON session.id = closing.session_id
               WHERE closing.closing_date = e.date
                 AND COALESCE(closing.branch_id, session.branch_id) = e.branch_id
             ) AS cash_day_closed,
             COALESCE(
               NULLIF(BTRIM(CONCAT_WS(' ', creator.first_name, creator.last_name)), ''),
               NULLIF(creator.email, '')
             ) AS created_by_name,
             ${authorizationSelect}
      FROM "${schema}".expenses e
      LEFT JOIN "${schema}".expense_categories c ON e.category_id = c.id
      LEFT JOIN "${schema}".branches b ON b.id = e.branch_id
      LEFT JOIN "${schema}".users creator ON creator.id::text = e.created_by::text
      ${authorizationJoins}
      WHERE 1=1
    `;
    const params = [];
    let paramIndex = 1;

    if (showUnassigned) {
      sql += ' AND e.branch_id IS NULL';
    } else {
      const branchCondition = appendBranchCondition('e', branchScope, params);
      if (branchCondition) {
        sql += ` AND ${branchCondition}`;
        paramIndex = params.length + 1;
      }
    }

    if (date_from) {
      sql += ` AND e.date >= $${paramIndex++}`;
      params.push(date_from);
    }
    if (date_to) {
      sql += ` AND e.date <= $${paramIndex++}`;
      params.push(date_to);
    }
    if (category_id) {
      sql += ` AND e.category_id = $${paramIndex++}`;
      params.push(category_id);
    }
    if (emissionPointId != null) {
      sql += ` AND e.emission_point_id = $${paramIndex++}`;
      params.push(emissionPointId);
    }

    sql += ` ORDER BY e.date DESC, e.created_at DESC`;
    
    const result = await query(sql, params);
    
    // Devolver directamente el array de gastos (como espera el frontend)
    res.json(result.rows);
  } catch (e) {
    console.error('Error en getAllExpenses:', e);
    res.status(e.status || 500).json({ error: 'Error obteniendo gastos', detail: e.message });
  }
};

export const getExpenseFilterOptions = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const requestedBranchId = req.query.branch_id ?? req.query.branchId;
    if (requestedBranchId === 'unassigned') {
      if (!hasBusinessWideSalesAccess(req.user)) {
        return res.status(403).json({ error: 'No tienes acceso a gastos sin sucursal' });
      }
      return res.json({ emissionPoints: [] });
    }

    const branchScope = await resolveBranchScope(schema, req.user, requestedBranchId);
    const emissionPointColumn = await query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = $1
           AND table_name = 'expenses'
           AND column_name = 'emission_point_id'
       ) AS available`,
      [schema]
    );
    if (emissionPointColumn.rows[0]?.available !== true) {
      return res.status(409).json({
        error: 'El filtro de punto de emisión requiere actualizar el esquema del negocio'
      });
    }

    const params = [];
    const conditions = ['b.active = TRUE', 'ep.active = TRUE'];
    const branchCondition = appendBranchCondition('ep', branchScope, params);
    if (branchCondition) conditions.push(branchCondition);

    const { rows } = await query(
      `SELECT ep.id, ep.branch_id, ep.code, ep.description AS name
       FROM "${schema}".emission_points ep
       JOIN "${schema}".branches b ON b.id = ep.branch_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY b.name, ep.code`,
      params
    );
    return res.json({ emissionPoints: rows });
  } catch (error) {
    console.error('Error obteniendo opciones de filtro de gastos:', error);
    return res.status(error.status || 500).json({
      error: 'Error obteniendo puntos de emisión',
      detail: error.message
    });
  }
};

// Obtener gastos por fecha específica (mantenido por compatibilidad)
export const getExpensesByDate = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { date } = req.params;
    const expenses = await expenseService.getExpensesByDate(schema, date);
    res.json({ expenses });
  } catch (e) {
    res.status(500).json({ error: 'Error obteniendo gastos por fecha', detail: e.message });
  }
};

// ─── Resumen de gastos para el dashboard (solo total y conteo por fecha) ───
export const getExpensesSummaryForDashboard = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { date } = req.query;
    if (!date) return res.status(400).json({ error: 'Fecha requerida' });

    const result = await query(
      `SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
       FROM "${schema}".expenses
       WHERE date = $1`,
      [date]
    );

    res.json({
      total: parseFloat(result.rows[0].total),
      count: parseInt(result.rows[0].count, 10)
    });
  } catch (e) {
    console.error('Error en getExpensesSummaryForDashboard:', e);
    res.status(500).json({ error: 'Error obteniendo resumen de gastos', detail: e.message });
  }
};

// Crear gasto/egreso
export const createExpense = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const {
      amount,
      description,
      reference,
      category_id,
      date,
      branch_id,
      payment_method
    } = req.body;

    const numericAmount = Number(amount);
    if (amount == null || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: 'El campo amount es requerido y debe ser numérico' });
    }
    if (Math.abs(numericAmount * 100 - Math.round(numericAmount * 100)) > 1e-8) {
      return res.status(400).json({ error: 'El monto debe tener máximo dos decimales' });
    }
    if (!payment_method) {
      return res.status(400).json({ error: 'El método de pago es requerido' });
    }
    const paymentMethod = normalizePaymentMethod(payment_method);

    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      branch_id ?? req.user?.branchId
    );
    if (branchScope.branchId == null) {
      return res.status(400).json({ error: 'Selecciona la sucursal del gasto' });
    }

    const targetDate = date || ecuadorToday();
    const userId = req.user?.userId || req.user?.id || null;

    const result = await runInTransaction(async client => {
      const inserted = await client.query(
        `INSERT INTO "${schema}".expenses
           (amount, description, reference, category_id, created_by, date, branch_id, payment_method)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [numericAmount, description || null, reference || null, category_id || null,
          userId, targetDate, branchScope.branchId, paymentMethod]
      );
      const expense = inserted.rows[0];
      const box = await resolveOptionalBox({
        schemaName: schema,
        scope: 'branch',
        branchId: branchScope.branchId,
        client
      });
      let centralMovementId = null;
      if (box) {
        const movement = await registerExpense({
          schemaName: schema,
          boxId: box.id,
          branchId: branchScope.branchId,
          paymentMethod,
          amount: numericAmount,
          movementType: 'expense',
          sourceType: 'expense',
          sourceId: String(expense.id),
          expenseId: expense.id,
          userId,
          referenceNumber: reference || null,
          notes: description || null,
          idempotencyKey: `expense:${expense.id}:${paymentMethod}`
        }, client);
        centralMovementId = movement.movementId;
      }
      const updated = await client.query(
        `UPDATE "${schema}".expenses
         SET cash_central_box_id = $1,
             central_movement_id = $2
         WHERE id = $3
         RETURNING *`,
        [box?.id || null, centralMovementId, expense.id]
      );
      return updated.rows[0];
    });

    await invalidateFinancialCaches(req.businessId, [targetDate]);
    const branchId = Number(result.branch_id);
    const businessId = req.businessId || req.user?.businessId;
    const eventId = crypto.randomUUID();
    emitToBusiness(businessId, 'data_changed', {
      eventId, entity: 'expenses', action: 'created', expenseId: result.id
    });
    if (businessId && Number.isSafeInteger(branchId) && branchId > 0) {
      emitToBranch(businessId, branchId, 'data_changed', {
        eventId,
        entity: 'expenses',
        action: 'created',
        expenseId: result.id
      });
    }
    res.status(201).json(result);
  } catch (e) {
    console.error('Error creando gasto:', e);
    res.status(e.status || 500).json({ error: 'Error creando gasto', detail: e.message });
  }
};

// Actualizar gasto
export const updateExpense = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { id } = req.params;
    const { amount, description, reference, category_id, date, branch_id } = req.body;
    const result = await runInTransaction(async client => {
      const previous = await client.query(
        `SELECT date, branch_id FROM "${schema}".expenses WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!previous.rows.length) return { notFound: true };
      if (previous.rows[0].branch_id == null) {
        if (!hasBusinessWideSalesAccess(req.user)) {
          const error = new Error('No tienes acceso a gastos sin sucursal');
          error.status = 403;
          throw error;
        }
      } else {
        await resolveBranchScope(
          schema,
          req.user,
          previous.rows[0].branch_id,
          (text, params) => client.query(text, params)
        );
      }
      await assertExpenseCashDayIsOpen(client, schema, previous.rows[0]);
      const branchScope = await resolveBranchScope(
        schema,
        req.user,
        branch_id ?? previous.rows[0].branch_id,
        (text, params) => client.query(text, params)
      );
      if (branchScope.branchId == null) {
        const error = new Error('Selecciona la sucursal del gasto');
        error.status = 400;
        throw error;
      }
      const updated = await client.query(
        `UPDATE "${schema}".expenses
         SET amount = $1, description = $2, reference = $3, category_id = $4,
             date = $5, branch_id = $6, updated_at = NOW()
         WHERE id = $7
         RETURNING *`,
        [Number(amount), description || null, reference || null, category_id || null,
          date, branchScope.branchId, id]
      );
      return {
        expense: updated.rows[0],
        previousDate: previous.rows[0].date,
        previousBranchId: previous.rows[0].branch_id
      };
    });
    if (result.notFound) return res.status(404).json({ error: 'Gasto no encontrado' });
    await invalidateFinancialCaches(req.businessId, [
      result.previousDate,
      date,
    ]);
    const businessId = req.businessId || req.user?.businessId;
    const eventId = crypto.randomUUID();
    const branchIds = [...new Set([result.previousBranchId, result.expense.branch_id]
      .map(Number)
      .filter(branchId => Number.isSafeInteger(branchId) && branchId > 0))];
    if (businessId && branchIds.length) {
      branchIds.forEach(branchId =>
        emitToBranch(businessId, branchId, 'data_changed', {
          eventId, entity: 'expenses', action: 'updated', expenseId: id
        })
      );
    }
    emitToBusiness(businessId, 'data_changed', {
      eventId, entity: 'expenses', action: 'updated', expenseId: id
    });
    res.json(result.expense);
  } catch (e) {
    res.status(e.status || 500).json({ error: 'Error actualizando gasto', detail: e.message });
  }
};

// Eliminar gasto
export const deleteExpense = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { id } = req.params;
    const result = await runInTransaction(async client => {
      const previous = await client.query(
        `SELECT id, date, branch_id FROM "${schema}".expenses WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!previous.rows.length) return { notFound: true };
      if (previous.rows[0].branch_id == null) {
        if (!hasBusinessWideSalesAccess(req.user)) {
          const error = new Error('No tienes acceso a gastos sin sucursal');
          error.status = 403;
          throw error;
        }
      } else {
        await resolveBranchScope(
          schema,
          req.user,
          previous.rows[0].branch_id,
          (text, params) => client.query(text, params)
        );
      }
      await assertExpenseCashDayIsOpen(client, schema, previous.rows[0]);
      const deleted = await client.query(
        `DELETE FROM "${schema}".expenses WHERE id = $1 RETURNING id, date, branch_id`,
        [id]
      );
      if (!deleted.rows.length) return { notFound: true };
      return {
        expenseDate: deleted.rows[0].date,
        branchId: deleted.rows[0].branch_id
      };
    });
    if (result.notFound) return res.status(404).json({ error: 'Gasto no encontrado' });
    await invalidateFinancialCaches(req.businessId, [result.expenseDate]);
    const branchId = Number(result.branchId);
    const businessId = req.businessId || req.user?.businessId;
    const eventId = crypto.randomUUID();
    emitToBusiness(businessId, 'data_changed', {
      eventId, entity: 'expenses', action: 'deleted', expenseId: id
    });
    if (businessId && Number.isSafeInteger(branchId) && branchId > 0) {
      emitToBranch(businessId, branchId, 'data_changed', { eventId, entity: 'expenses', action: 'deleted', expenseId: id });
    }
    res.json({ success: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: 'Error eliminando gasto', detail: e.message });
  }
};

// Total de compras por día (mantenido)
export const getPurchasesTotalByDay = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const date = req.query.date || ecuadorToday();
    const totalInfo = await expenseService.getPurchasesTotalByDay(schema, date);
    res.json({
      date,
      total: parseFloat(totalInfo.total),
      count: parseInt(totalInfo.count, 10)
    });
  } catch (e) {
    res.status(500).json({ error: 'Error obteniendo total de compras', detail: e.message });
  }
};