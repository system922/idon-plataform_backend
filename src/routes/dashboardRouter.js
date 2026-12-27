import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { getReceivableDashboardMetrics } from '../services/receivableDashboardMetrics.js';
import { getDashboardCashSession } from '../services/dashboardCashSession.js';
import { hasBusinessWideSalesAccess } from '../utils/salesReadScope.js';
import {
  getCache,
  getCacheVersion,
  setCache,
} from '../utils/cacheHelper.js';
import { dashboardVersionKey } from '../utils/financialCache.js';
import { parseDashboardDateRange } from '../utils/dashboardDateRange.js';

const router = express.Router();
const DASHBOARD_CACHE_TTL_SECONDS = 60;
const isOwnerIdentity = user => user?.isOwner === true ||
  [user?.roleCode, user?.role, user?.userType]
    .some(role => typeof role === 'string' && role.toLowerCase() === 'owner');

router.get('/owner-summary', async (req, res, next) => {
  try {
    if (!isOwnerIdentity(req.user)) {
      return res.status(403).json({ ok: false, error: 'Owner access required' });
    }
    if (
      req.headers['x-owner-context'] !== 'true' ||
      !req.businessId
    ) {
      return res.status(403).json({ ok: false, error: 'Owner business context required' });
    }

    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ ok: false, error: 'Business context required' });

    const dateRange = parseDashboardDateRange(req.query.from, req.query.to);
    if (!dateRange) {
      return res.status(400).json({
        ok: false,
        error: 'Selecciona un período válido de hasta 366 días',
      });
    }

    const requestedBranchId = req.query.branchId;
    let branchId = null;
    if (requestedBranchId !== undefined && requestedBranchId !== '') {
      if (
        typeof requestedBranchId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,64}$/.test(requestedBranchId)
      ) {
        return res.status(400).json({ ok: false, error: 'Sucursal inválida' });
      }

      const branchResult = await query(
        `SELECT id
         FROM "${schema}".branches
         WHERE id = $1 AND active = TRUE
         LIMIT 1`,
        [requestedBranchId]
      );
      if (!branchResult.rows.length) {
        return res.status(404).json({ ok: false, error: 'La sucursal no pertenece a este negocio' });
      }
      branchId = branchResult.rows[0].id;
    }

    const branchCondition = branchId === null ? '' : ' AND branch_id = $3';
    const params = branchId === null
      ? [dateRange.from, dateRange.to]
      : [dateRange.from, dateRange.to, branchId];
    const receivableTableResult = await query(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'accounts_receivable'
       ) AS exists`,
      [schema]
    );

    const salesSql = receivableTableResult.rows[0]?.exists
      ? `
        WITH sales AS (
          SELECT
            (o.created_at AT TIME ZONE 'America/Guayaquil')::date AS sale_day,
            o.total AS amount
          FROM "${schema}".pos_orders o
          WHERE o.status = 'paid'
            AND (o.created_at AT TIME ZONE 'America/Guayaquil')::date
              BETWEEN $1::date AND $2::date
            ${branchId === null ? '' : 'AND o.branch_id = $3'}
            AND NOT EXISTS (
              SELECT 1
              FROM "${schema}".accounts_receivable ar
              WHERE ar.order_number = o.order_number
            )
          UNION ALL
          SELECT
            (ar.created_at AT TIME ZONE 'America/Guayaquil')::date AS sale_day,
            ar.amount
          FROM "${schema}".accounts_receivable ar
          WHERE (ar.created_at AT TIME ZONE 'America/Guayaquil')::date
              BETWEEN $1::date AND $2::date
            ${branchId === null ? '' : 'AND ar.branch_id = $3'}
        )
        SELECT to_char(sale_day, 'YYYY-MM-DD') AS day,
               COALESCE(SUM(amount), 0)::float AS total,
               COUNT(*)::int AS count
        FROM sales
        GROUP BY sale_day
        ORDER BY sale_day
      `
      : `
        SELECT to_char((created_at AT TIME ZONE 'America/Guayaquil')::date, 'YYYY-MM-DD') AS day,
               COALESCE(SUM(total), 0)::float AS total,
               COUNT(*)::int AS count
        FROM "${schema}".pos_orders
        WHERE status = 'paid'
          AND (created_at AT TIME ZONE 'America/Guayaquil')::date
            BETWEEN $1::date AND $2::date
          ${branchCondition}
        GROUP BY (created_at AT TIME ZONE 'America/Guayaquil')::date
        ORDER BY (created_at AT TIME ZONE 'America/Guayaquil')::date
      `;

    const expensesSql = `
      SELECT to_char(date::date, 'YYYY-MM-DD') AS day,
             COALESCE(SUM(amount), 0)::float AS total,
             COUNT(*)::int AS count
      FROM "${schema}".expenses
      WHERE date::date BETWEEN $1::date AND $2::date
        ${branchCondition}
      GROUP BY date::date
      ORDER BY date::date
    `;

    const [salesResult, expensesResult] = await Promise.all([
      query(salesSql, params),
      query(expensesSql, params),
    ]);

    const salesByDay = salesResult.rows.map(row => ({
      day: row.day,
      total: Number(row.total) || 0,
      count: Number(row.count) || 0,
    }));
    const expensesByDay = expensesResult.rows.map(row => ({
      day: row.day,
      total: Number(row.total) || 0,
      count: Number(row.count) || 0,
    }));

    return res.json({
      ok: true,
      data: {
        businessId: req.businessId,
        branchId,
        from: dateRange.from,
        to: dateRange.to,
        sales: {
          total: salesByDay.reduce((total, row) => total + row.total, 0),
          count: salesByDay.reduce((total, row) => total + row.count, 0),
          byDay: salesByDay,
        },
        expenses: {
          total: expensesByDay.reduce((total, row) => total + row.total, 0),
          count: expensesByDay.reduce((total, row) => total + row.count, 0),
          byDay: expensesByDay,
        },
      },
    });
  } catch (error) {
    return next(error);
  }
});

// ─── Función para obtener fecha de Ecuador en formato YYYY-MM-DD ──────────
function getEcuadorDate() {
  const now = new Date();
  // Ecuador está en UTC-5 todo el año
  const ecuadorDate = new Date(now.getTime() - (5 * 60 * 60 * 1000));
  
  const year = ecuadorDate.getUTCFullYear();
  const month = String(ecuadorDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ecuadorDate.getUTCDate()).padStart(2, '0');
  
  return `${year}-${month}-${day}`;
}

/**
 * GET /api/dashboard/debug
 * Diagnóstico: muestra los últimos 10 registros de pos_orders y sus status/fechas.
 */
router.get('/debug', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const today = getEcuadorDate();
    
    // También obtenemos la fecha actual en diferentes formatos para depuración
    const now = new Date();
    const ecuadorNow = new Date(now.getTime() - (5 * 60 * 60 * 1000));

    const rawRows = await query(`
      SELECT 
        id, 
        status, 
        total, 
        created_at,
        created_at::date AS cast_date,
        DATE(created_at AT TIME ZONE 'America/Guayaquil') AS tz_date,
        created_at AT TIME ZONE 'America/Guayaquil' AS local_ts
      FROM "${schema}".pos_orders
      ORDER BY created_at DESC
      LIMIT 10
    `);

    // Órdenes pagadas hoy (usando la función de Ecuador)
    const paidToday = await query(`
      SELECT 
        COUNT(*)::INT AS cnt, 
        COALESCE(SUM(total), 0)::FLOAT AS total
      FROM "${schema}".pos_orders
      WHERE status = 'paid'
        AND DATE(created_at AT TIME ZONE 'America/Guayaquil') = $1
    `, [today]);

    // Todas las órdenes de hoy (sin importar status)
    const allToday = await query(`
      SELECT 
        COUNT(*)::INT AS cnt,
        status,
        DATE(created_at AT TIME ZONE 'America/Guayaquil') AS fecha_local
      FROM "${schema}".pos_orders
      WHERE DATE(created_at AT TIME ZONE 'America/Guayaquil') = $1
      GROUP BY status, fecha_local
    `, [today]);

    // Órdenes de los últimos 7 días
    const last7Days = await query(`
      SELECT 
        DATE(created_at AT TIME ZONE 'America/Guayaquil') AS fecha,
        status,
        COUNT(*) AS total
      FROM "${schema}".pos_orders
      WHERE created_at >= (NOW() - INTERVAL '7 days')
      GROUP BY fecha, status
      ORDER BY fecha DESC
    `, []);

    res.json({
      debug_info: {
        server_utc_now: now.toISOString(),
        ecuador_now: ecuadorNow.toISOString(),
        today_ecuador: today,
        today_formatted: new Date(ecuadorNow).toLocaleString('es-EC', { timeZone: 'America/Guayaquil' })
      },
      paid_today: paidToday.rows[0] || { cnt: 0, total: 0 },
      all_orders_today: allToday.rows,
      orders_last_7_days: last7Days.rows,
      last_10_orders: rawRows.rows,
    });
  } catch (err) {
    console.error('Error en /debug:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * GET /api/dashboard/stats
 * Estadísticas del día para el DashboardPage principal.
 */
router.get('/stats', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const today = getEcuadorDate();
    const businessId = req.businessId;
    const userId = req.user?.userId || req.user?.id;
    const businessWide = hasBusinessWideSalesAccess(req.user);
    const cashSession = businessWide
      ? null
      : await getDashboardCashSession(schema, userId, today);
    const noSessionScope = !cashSession && !businessWide;
    let branchId = null;
    let emissionPointId = null;
    let dateFrom = null;
    let dateTo = null;
    let period = 'day';
    let filterOptions = null;

    if (businessWide) {
      period = typeof req.query.period === 'string' ? req.query.period : 'day';
      if (!['all', 'day', 'week', 'month', 'quarter', 'year', 'custom'].includes(period)) {
        return res.status(400).json({ ok: false, error: 'Período inválido' });
      }

      const requestedFrom = req.query.date_from || (period === 'day' ? today : null);
      const requestedTo = req.query.date_to || (period === 'day' ? today : null);
      if (period === 'custom' && (!requestedFrom || !requestedTo)) {
        return res.status(400).json({
          ok: false,
          error: 'El período personalizado requiere fecha inicial y final',
        });
      }
      if (period === 'all') {
        dateFrom = null;
        dateTo = null;
      } else {
        const range = parseDashboardDateRange(requestedFrom, requestedTo);
        if (!range) {
          return res.status(400).json({
            ok: false,
            error: 'Selecciona un período válido de hasta 366 días',
          });
        }
        dateFrom = range.from;
        dateTo = range.to;
      }

      const parseFilterId = (value, label) => {
        if (value === undefined || value === '') return null;
        const id = Number(value);
        if (
          typeof value !== 'string' ||
          !/^\d{1,18}$/.test(value) ||
          !Number.isSafeInteger(id) ||
          id <= 0
        ) {
          throw new Error(`${label} inválida`);
        }
        return id;
      };
      try {
        branchId = parseFilterId(req.query.branch_id, 'Sucursal');
        emissionPointId = parseFilterId(req.query.emission_point_id, 'Punto de emisión');
      } catch (error) {
        return res.status(400).json({ ok: false, error: error.message });
      }

      const { rows: branches } = await query(
        `SELECT id, code, name
         FROM "${schema}".branches
         WHERE active = TRUE
         ORDER BY name, id`
      );
      if (branchId != null && !branches.some(branch => Number(branch.id) === branchId)) {
        return res.status(404).json({ ok: false, error: 'Sucursal no encontrada o inactiva' });
      }

      const pointParams = [];
      const pointConditions = ['ep.active = TRUE', 'b.active = TRUE'];
      if (branchId != null) {
        pointParams.push(branchId);
        pointConditions.push(`ep.branch_id = $${pointParams.length}`);
      }
      const { rows: emissionPoints } = await query(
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
          ok: false,
          error: 'Punto de emisión no encontrado para la sucursal seleccionada',
        });
      }
      filterOptions = {
        sucursales: branches,
        puntos_emision: emissionPoints,
        aplicados: {
          sucursal_id: branchId,
          punto_emision_id: emissionPointId,
          periodo: period,
          fecha_desde: dateFrom,
          fecha_hasta: dateTo,
        },
      };
    }

    const filterKey = businessWide
      ? `filters:${period}:${branchId || 'all'}:${emissionPointId || 'all'}:${dateFrom || 'all'}:${dateTo || 'all'}`
      : '';
    const scopeKey = businessWide
      ? `business:${filterKey}`
      : cashSession
        ? `session:${cashSession.id}`
        : `user:${userId || 'unknown'}:no-session`;
    const versionKey = businessId ? dashboardVersionKey(businessId, today) : null;
    const version = versionKey ? await getCacheVersion(versionKey) : null;
    const cacheKey = businessId
      ? `tenant:${businessId}:dashboard:stats:date:${today}:${scopeKey}:v${version}`
      : null;

    if (cacheKey && version !== null) {
      const cachedDashboard = await getCache(cacheKey);
      if (cachedDashboard !== null && cachedDashboard.version === version) {
        return res.json(cachedDashboard.response);
      }
    }

    let sales = { tickets_count: 0, total_cobrado: 0 };
    let month = { total: 0, count: 0 };
    let expensesTotal = 0;
    let salesByDay = [];
    let salesByHour = [];
    let purchasesByDay = [];
    let receivables = {
      receivable_count: 0,
      credit_sales_today: 0,
      credit_accounts_today: 0,
      receivable_balance: 0,
    };

    if (cashSession) {
      const relationColumns = await query(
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
             WHERE table_schema = $1 AND table_name = 'accounts_receivable' AND column_name = 'session_id'
           ) AS has_receivable_session,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = 'accounts_receivable' AND column_name = 'source_id'
           ) AS has_receivable_source,
           EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = $1 AND table_name = 'accounts_receivable'
           ) AS has_receivables_table,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = 'receivable_payments' AND column_name = 'session_id'
           ) AS has_receivable_payment_session,
           EXISTS (
             SELECT 1 FROM information_schema.columns
             WHERE table_schema = $1 AND table_name = 'receivable_payments' AND column_name = 'user_id'
           ) AS has_receivable_payment_user,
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
      const branchId = cashSession.branch_id;
      const emissionPointId = cashSession.emission_point_id;
      const sessionId = cashSession.id;
      const openedAt = cashSession.opened_at;
      const closedAt = cashSession.closed_at;

      const orderConditions = [
        'o.branch_id = $1',
        'o.emission_point_id = $2',
        'o.created_at >= $3',
      ];
      const orderParams = [branchId, emissionPointId, openedAt];
      if (closedAt) {
        orderParams.push(closedAt);
        orderConditions.push(`o.created_at <= $${orderParams.length}`);
      }
      if (relations.has_order_session === true) {
        orderParams.push(sessionId);
        orderConditions.push(`o.session_id = $${orderParams.length}`);
      } else if (relations.has_order_creator === true) {
        orderParams.push(userId);
        orderConditions.push(`o.created_by::text = $${orderParams.length}::text`);
      } else {
        orderConditions.push('FALSE');
      }

      const orderCountRes = await query(
        `SELECT COUNT(*)::int AS tickets_count
         FROM "${schema}".pos_orders o
         WHERE ${orderConditions.join(' AND ')}`,
        orderParams
      );
      const receivableChartConditions = [
        'ar.branch_id = $1',
        'ar.emission_point_id = $2',
        'ar.created_at >= $3',
      ];
      const receivableChartParams = [];
      const addReceivableChartParam = (value, condition) => {
        receivableChartParams.push(value);
        receivableChartConditions.push(
          condition.replace('?', `$${orderParams.length + receivableChartParams.length}`)
        );
      };
      if (closedAt) {
        addReceivableChartParam(closedAt, 'ar.created_at <= ?');
      }
      let canScopeSessionReceivables = false;
      if (relations.has_receivable_session === true) {
        addReceivableChartParam(sessionId, 'ar.session_id = ?');
        canScopeSessionReceivables = true;
      } else if (
        relations.has_receivable_source === true &&
        relations.has_order_session === true
      ) {
        addReceivableChartParam(
          sessionId,
          `EXISTS (
            SELECT 1 FROM "${schema}".pos_orders dashboard_order
            WHERE dashboard_order.id::text = ar.source_id::text
              AND dashboard_order.session_id = ?
          )`
        );
        canScopeSessionReceivables = true;
      }
      const sessionSalesChartHasReceivables =
        relations.has_receivables_table === true && canScopeSessionReceivables;
      const sessionSalesChartSql = sessionSalesChartHasReceivables
        ? `SELECT to_char(sale_day, 'YYYY-MM-DD') AS day,
                  COALESCE(SUM(total), 0)::float AS total
           FROM (
             SELECT (o.created_at AT TIME ZONE 'America/Guayaquil')::date AS sale_day,
                    o.total AS total
             FROM "${schema}".pos_orders o
             WHERE ${orderConditions.join(' AND ')}
               AND o.status = 'paid'
               AND NOT EXISTS (
                 SELECT 1 FROM "${schema}".accounts_receivable ar
                 WHERE ar.order_number = o.order_number
               )
             UNION ALL
             SELECT (ar.created_at AT TIME ZONE 'America/Guayaquil')::date AS sale_day,
                    ar.amount AS total
             FROM "${schema}".accounts_receivable ar
             WHERE ${receivableChartConditions.join(' AND ')}
           ) session_sales
           GROUP BY sale_day
           ORDER BY sale_day`
        : `SELECT to_char((o.created_at AT TIME ZONE 'America/Guayaquil')::date, 'YYYY-MM-DD') AS day,
                   COALESCE(SUM(o.total), 0)::float AS total
            FROM "${schema}".pos_orders o
            WHERE ${orderConditions.join(' AND ')}
              AND o.status = 'paid'
            GROUP BY (o.created_at AT TIME ZONE 'America/Guayaquil')::date
            ORDER BY (o.created_at AT TIME ZONE 'America/Guayaquil')::date`;
      const salesByDayRes = await query(
        sessionSalesChartSql,
        sessionSalesChartHasReceivables
          ? [...orderParams, ...receivableChartParams]
          : orderParams
      );
      salesByDay = salesByDayRes.rows.map(row => ({
        day: row.day,
        total: Number(row.total) || 0,
      }));
      const sessionSalesHourlySql = sessionSalesChartHasReceivables
        ? `SELECT to_char(sale_hour, 'DD/MM HH24:MI') AS hour,
                  COALESCE(SUM(total), 0)::float AS total
           FROM (
             SELECT date_trunc(
                      'hour',
                      o.created_at AT TIME ZONE 'America/Guayaquil'
                    ) AS sale_hour,
                    o.total AS total
             FROM "${schema}".pos_orders o
             WHERE ${orderConditions.join(' AND ')}
               AND o.status = 'paid'
               AND NOT EXISTS (
                 SELECT 1 FROM "${schema}".accounts_receivable ar
                 WHERE ar.order_number = o.order_number
               )
             UNION ALL
             SELECT date_trunc(
                      'hour',
                      ar.created_at AT TIME ZONE 'America/Guayaquil'
                    ) AS sale_hour,
                    ar.amount AS total
             FROM "${schema}".accounts_receivable ar
             WHERE ${receivableChartConditions.join(' AND ')}
           ) session_sales
           GROUP BY sale_hour
           ORDER BY sale_hour`
        : `SELECT to_char(
                    date_trunc(
                      'hour',
                      o.created_at AT TIME ZONE 'America/Guayaquil'
                    ),
                    'DD/MM HH24:MI'
                  ) AS hour,
                  COALESCE(SUM(o.total), 0)::float AS total
           FROM "${schema}".pos_orders o
           WHERE ${orderConditions.join(' AND ')}
             AND o.status = 'paid'
           GROUP BY date_trunc(
             'hour',
             o.created_at AT TIME ZONE 'America/Guayaquil'
           )
           ORDER BY date_trunc(
             'hour',
             o.created_at AT TIME ZONE 'America/Guayaquil'
           )`;
      const salesByHourRes = await query(
        sessionSalesHourlySql,
        sessionSalesChartHasReceivables
          ? [...orderParams, ...receivableChartParams]
          : orderParams
      );
      salesByHour = salesByHourRes.rows.map(row => ({
        hour: row.hour,
        total: Number(row.total) || 0,
      }));

      const paymentConditions = [
        "p.status = 'completed'",
        "o.status <> 'draft'",
        'o.branch_id = $1',
        'o.emission_point_id = $2',
        'p.paid_at >= $3',
      ];
      const paymentParams = [branchId, emissionPointId, openedAt];
      if (closedAt) {
        paymentParams.push(closedAt);
        paymentConditions.push(`p.paid_at <= $${paymentParams.length}`);
      }
      if (relations.has_payment_session === true) {
        paymentParams.push(sessionId);
        paymentConditions.push(`p.session_id = $${paymentParams.length}`);
      } else if (relations.has_order_session === true) {
        paymentParams.push(sessionId);
        paymentConditions.push(`o.session_id = $${paymentParams.length}`);
      } else if (relations.has_order_creator === true) {
        paymentParams.push(userId);
        paymentConditions.push(`o.created_by::text = $${paymentParams.length}::text`);
      } else {
        paymentConditions.push('FALSE');
      }
      const salesPaymentsRes = await query(
        `SELECT COALESCE(SUM(p.amount), 0)::float AS total
         FROM "${schema}".pos_payments p
         JOIN "${schema}".pos_orders o ON o.id = p.order_id
         WHERE ${paymentConditions.join(' AND ')}`,
        paymentParams
      );

      let receivablePaymentsTotal = 0;
      const receivableTable = await query(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = 'accounts_receivable'
         ) AS has_receivables,
         EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = 'receivable_payments'
         ) AS has_payments`,
        [schema]
      );
      if (receivableTable.rows[0]?.has_receivables === true) {
        receivables = await getReceivableDashboardMetrics(schema, today, {
          branchId,
          emissionPointId,
          sessionId,
          dateFrom: today,
          dateTo: today,
        });
        if (receivableTable.rows[0]?.has_payments === true) {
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
          const receivablePaymentRes = await query(
            `SELECT COALESCE(SUM(rp.amount), 0)::float AS total
             FROM "${schema}".receivable_payments rp
             JOIN "${schema}".accounts_receivable ar ON ar.id = rp.receivable_id
             WHERE ${receivablePaymentConditions.join(' AND ')}`,
            receivablePaymentParams
          );
          receivablePaymentsTotal = Number(receivablePaymentRes.rows[0]?.total) || 0;
        }
      }

      let expenseTotalRes = { rows: [{ total: 0 }] };
      if (relations.has_expenses === true && relations.has_expense_session === true) {
        expenseTotalRes = await query(
          `SELECT COALESCE(SUM(amount), 0)::float AS total
           FROM "${schema}".expenses
           WHERE cash_session_id = $1`,
          [sessionId]
        );
        const expenseByDayRes = await query(
          `SELECT to_char(date, 'YYYY-MM-DD') AS day,
                  COALESCE(SUM(amount), 0)::float AS total
           FROM "${schema}".expenses
           WHERE cash_session_id = $1
           GROUP BY date
           ORDER BY date`,
          [sessionId]
        );
        purchasesByDay = expenseByDayRes.rows.map(row => ({
          day: row.day,
          total: Number(row.total) || 0,
        }));
      } else if (relations.has_expenses === true) {
        const conditions = [
          'branch_id = $1',
          'created_by::text = $2::text',
          'date = $3',
        ];
        const params = [branchId, userId, today];
        if (relations.has_expense_emission_point === true) {
          params.push(emissionPointId);
          conditions.push(`emission_point_id = $${params.length}`);
        }
        expenseTotalRes = await query(
          `SELECT COALESCE(SUM(amount), 0)::float AS total
           FROM "${schema}".expenses
           WHERE ${conditions.join(' AND ')}`,
          params
        );
        const expenseByDayRes = await query(
          `SELECT to_char(date, 'YYYY-MM-DD') AS day,
                  COALESCE(SUM(amount), 0)::float AS total
           FROM "${schema}".expenses
           WHERE ${conditions.join(' AND ')}
           GROUP BY date
           ORDER BY date`,
          params
        );
        purchasesByDay = expenseByDayRes.rows.map(row => ({
          day: row.day,
          total: Number(row.total) || 0,
        }));
      }
      sales = {
        tickets_count: Number(orderCountRes.rows[0]?.tickets_count) || 0,
        total_cobrado:
          (Number(salesPaymentsRes.rows[0]?.total) || 0) + receivablePaymentsTotal,
      };
      month = {
        total: sales.total_cobrado,
        count: sales.tickets_count,
      };
      expensesTotal = Number(expenseTotalRes.rows[0]?.total) || 0;
    } else if (businessWide) {
      const paymentConditions = ["p.status = 'completed'"];
      const paymentParams = [];
      if (dateFrom) {
        paymentParams.push(dateFrom);
        paymentConditions.push(
          `DATE(p.paid_at AT TIME ZONE 'America/Guayaquil') >= $${paymentParams.length}::date`
        );
      }
      if (dateTo) {
        paymentParams.push(dateTo);
        paymentConditions.push(
          `DATE(p.paid_at AT TIME ZONE 'America/Guayaquil') <= $${paymentParams.length}::date`
        );
      }
      if (branchId != null) {
        paymentParams.push(branchId);
        paymentConditions.push(`o.branch_id = $${paymentParams.length}`);
      }
      if (emissionPointId != null) {
        paymentParams.push(emissionPointId);
        paymentConditions.push(`o.emission_point_id = $${paymentParams.length}`);
      }
      const salesRes = await query(
        `SELECT COUNT(DISTINCT p.order_id)::INT AS tickets_count,
                COALESCE(SUM(p.amount), 0)::FLOAT AS total_cobrado
         FROM "${schema}".pos_payments p
         JOIN "${schema}".pos_orders o ON o.id = p.order_id
         WHERE ${paymentConditions.join(' AND ')}`,
        paymentParams
      );
      sales = salesRes.rows[0] || sales;
      month = {
        total: Number(sales.total_cobrado) || 0,
        count: Number(sales.tickets_count) || 0,
      };
      const orderChartConditions = ["o.status = 'paid'"];
      const orderChartParams = [];
      if (dateFrom) {
        orderChartParams.push(dateFrom);
        orderChartConditions.push(
          `DATE(o.created_at AT TIME ZONE 'America/Guayaquil') >= $${orderChartParams.length}::date`
        );
      }
      if (dateTo) {
        orderChartParams.push(dateTo);
        orderChartConditions.push(
          `DATE(o.created_at AT TIME ZONE 'America/Guayaquil') <= $${orderChartParams.length}::date`
        );
      }
      if (branchId != null) {
        orderChartParams.push(branchId);
        orderChartConditions.push(`o.branch_id = $${orderChartParams.length}`);
      }
      if (emissionPointId != null) {
        orderChartParams.push(emissionPointId);
        orderChartConditions.push(`o.emission_point_id = $${orderChartParams.length}`);
      }
      const receivableTable = await query(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = 'accounts_receivable'
         ) AS exists`,
        [schema]
      );
      const receivableChartConditions = [];
      const receivableChartParams = [];
      const addReceivableChartFilter = (value, condition) => {
        receivableChartParams.push(value);
        receivableChartConditions.push(
          condition.replace('?', `$${orderChartParams.length + receivableChartParams.length}`)
        );
      };
      if (dateFrom) {
        addReceivableChartFilter(
          dateFrom,
          `DATE(ar.created_at AT TIME ZONE 'America/Guayaquil') >= ?::date`
        );
      }
      if (dateTo) {
        addReceivableChartFilter(
          dateTo,
          `DATE(ar.created_at AT TIME ZONE 'America/Guayaquil') <= ?::date`
        );
      }
      if (branchId != null) {
        addReceivableChartFilter(branchId, 'ar.branch_id = ?');
      }
      if (emissionPointId != null) {
        addReceivableChartFilter(emissionPointId, 'ar.emission_point_id = ?');
      }
      const includeReceivableSales = receivableTable.rows[0]?.exists === true;
      const salesChartSql = includeReceivableSales
        ? `SELECT to_char(sale_day, 'YYYY-MM-DD') AS day,
                  COALESCE(SUM(total), 0)::float AS total
           FROM (
             SELECT (o.created_at AT TIME ZONE 'America/Guayaquil')::date AS sale_day,
                    o.total AS total
             FROM "${schema}".pos_orders o
             WHERE ${orderChartConditions.join(' AND ')}
               AND NOT EXISTS (
                 SELECT 1 FROM "${schema}".accounts_receivable ar
                 WHERE ar.order_number = o.order_number
               )
             UNION ALL
             SELECT (ar.created_at AT TIME ZONE 'America/Guayaquil')::date AS sale_day,
                    ar.amount AS total
             FROM "${schema}".accounts_receivable ar
             ${receivableChartConditions.length
               ? `WHERE ${receivableChartConditions.join(' AND ')}`
               : ''}
           ) filtered_sales
           GROUP BY sale_day
           ORDER BY sale_day`
        : `SELECT to_char((o.created_at AT TIME ZONE 'America/Guayaquil')::date, 'YYYY-MM-DD') AS day,
                   COALESCE(SUM(o.total), 0)::float AS total
            FROM "${schema}".pos_orders o
            WHERE ${orderChartConditions.join(' AND ')}
            GROUP BY (o.created_at AT TIME ZONE 'America/Guayaquil')::date
            ORDER BY (o.created_at AT TIME ZONE 'America/Guayaquil')::date`;
      const salesByDayRes = await query(
        salesChartSql,
        includeReceivableSales
          ? [...orderChartParams, ...receivableChartParams]
          : orderChartParams
      );
      salesByDay = salesByDayRes.rows.map(row => ({
        day: row.day,
        total: Number(row.total) || 0,
      }));

      const receivableOptions = { branchId, emissionPointId, dateFrom, dateTo };
      receivables = await getReceivableDashboardMetrics(
        schema,
        today,
        receivableOptions
      );
      const expensesTable = await query(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.tables
           WHERE table_schema = $1 AND table_name = 'expenses'
         ) AS exists`,
        [schema]
      );
      if (expensesTable.rows[0]?.exists === true) {
        const expenseConditions = [];
        const expenseParams = [];
        if (dateFrom) {
          expenseParams.push(dateFrom);
          expenseConditions.push(`date >= $${expenseParams.length}::date`);
        }
        if (dateTo) {
          expenseParams.push(dateTo);
          expenseConditions.push(`date <= $${expenseParams.length}::date`);
        }
        if (branchId != null) {
          expenseParams.push(branchId);
          expenseConditions.push(`branch_id = $${expenseParams.length}`);
        }
        if (emissionPointId != null) {
          const pointColumn = await query(
            `SELECT EXISTS (
               SELECT 1 FROM information_schema.columns
               WHERE table_schema = $1
                 AND table_name = 'expenses'
                 AND column_name = 'emission_point_id'
             ) AS exists`,
            [schema]
          );
          if (!pointColumn.rows[0]?.exists) {
            return res.status(409).json({
              ok: false,
              error: 'El esquema de gastos aún no permite filtrar por punto de emisión',
            });
          }
          expenseParams.push(emissionPointId);
          expenseConditions.push(`emission_point_id = $${expenseParams.length}`);
        }
        const expRes = await query(
          `SELECT COALESCE(SUM(amount), 0)::FLOAT AS total
           FROM "${schema}".expenses
           ${expenseConditions.length ? `WHERE ${expenseConditions.join(' AND ')}` : ''}`,
          expenseParams
        );
        expensesTotal = Number(expRes.rows[0]?.total) || 0;
        const expenseByDayRes = await query(
          `SELECT to_char(date, 'YYYY-MM-DD') AS day,
                  COALESCE(SUM(amount), 0)::FLOAT AS total
           FROM "${schema}".expenses
           ${expenseConditions.length ? `WHERE ${expenseConditions.join(' AND ')}` : ''}
           GROUP BY date
           ORDER BY date`,
          expenseParams
        );
        purchasesByDay = expenseByDayRes.rows.map(row => ({
          day: row.day,
          total: Number(row.total) || 0,
        }));
      }
    }

    const cashSessionDetails = !businessWide && cashSession
      ? {
          status: cashSession.status,
          branch_id: cashSession.branch_id,
          branch_name: cashSession.branch_name,
          branch_code: cashSession.branch_code,
          emission_point_id: cashSession.emission_point_id,
          emission_point_code: cashSession.emission_point_code,
          emission_point_name: cashSession.emission_point_name,
          cashier_name: cashSession.cashier_name,
        }
      : null;

    // ── Respuesta ───────────────────────────────────────────────────────────
    const response = {
      ok: true,
      data: {
        tickets_count:  Number(sales.tickets_count)  || 0,
        total_cobrado:  Number(sales.total_cobrado)  || 0,
        expenses_total: expensesTotal,
        pending_count:  receivables.receivable_count,
        credit_sales_today: receivables.credit_sales_today,
        credit_accounts_today: receivables.credit_accounts_today,
        receivable_balance: receivables.receivable_balance,
        receivable_count: receivables.receivable_count,
        sales_month:    Number(month.total) || 0,
        month_count:    Number(month.count) || 0,
        sales_by_day: salesByDay,
        sales_by_hour: salesByHour,
        purchases_by_day: purchasesByDay,
        cash_session: cashSessionDetails,
        filters: filterOptions,
        // Información de depuración
        _debug: {
          today_used: today,
          query_date: today,
          session_scope: Boolean(cashSession),
          empty_session_scope: noSessionScope,
        }
      },
    };

    if (cacheKey && version !== null) {
      await setCache(
        cacheKey,
        { version, response },
        DASHBOARD_CACHE_TTL_SECONDS
      );
    }

    res.json(response);
  } catch (err) {
    console.error('Error en /stats:', err);
    res.status(500).json({ 
      ok: false, 
      error: err.message,
      stack: err.stack 
    });
  }
});

export default router;