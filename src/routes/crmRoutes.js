import express from 'express';
import multer from 'multer';
import { v2 as cloudinary } from 'cloudinary';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { sendCampaign, sendGenericEmail } from '../services/crmEmailService.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { appendBranchCondition, resolveBranchScope } from '../utils/branchScope.js';

cloudinary.config({ cloudinary_url: process.env.CLOUDINARY_URL });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

const router = express.Router();
router.use((req, res, next) => {
  let featureRef;
  let action;
  if (req.path.startsWith('/segments')) {
    featureRef = 'crm.segments';
    action = req.method === 'POST' ? 'create' : 'read';
  } else if (req.path.startsWith('/analytics/')) {
    featureRef = 'crm.analytics';
    action = 'read';
  } else if (req.path.startsWith('/email-campaigns')) {
    featureRef = 'crm.email';
    if (req.method === 'GET' || req.method === 'HEAD') action = 'read';
    else if (req.method === 'POST' && req.path.endsWith('/send')) action = 'update';
    else if (req.method === 'POST') action = 'create';
    else if (req.method === 'PUT' || req.method === 'PATCH') action = 'update';
    else if (req.method === 'DELETE') action = 'delete';
  }
  if (!featureRef || !action) return next();
  return requireFeatureAction(featureRef, action)(req, res, next);
});

async function getCrmBranchScope(req, schema) {
  return resolveBranchScope(
    schema,
    req.user,
    req.query.branch_id ?? req.query.branchId
  );
}

function parseAnalyticsDate(value, fieldName) {
  if (value == null || value === '') return null;
  const parsedDate = typeof value === 'string'
    ? new Date(`${value}T00:00:00.000Z`)
    : null;
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(parsedDate?.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== value
  ) {
    const error = new Error(`Filtro ${fieldName} inválido`);
    error.status = 400;
    throw error;
  }
  return value;
}

async function getCrmAnalyticsFilters(req, schema, alias, params) {
  const branchScope = await getCrmBranchScope(req, schema);
  const conditions = [];
  const branchCondition = appendBranchCondition(alias, branchScope, params);
  if (branchCondition) conditions.push(branchCondition);

  const rawEmissionPointId =
    req.query.emission_point_id ?? req.query.emissionPointId;
  let emissionPointId = null;
  if (rawEmissionPointId != null && rawEmissionPointId !== '' &&
      rawEmissionPointId !== 'all') {
    emissionPointId = Number(rawEmissionPointId);
    if (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0) {
      const error = new Error('Filtro de punto de emisión inválido');
      error.status = 400;
      throw error;
    }

    const { rows } = await query(
      `SELECT ep.id, ep.branch_id
       FROM "${schema}".emission_points ep
       JOIN "${schema}".branches b
         ON b.id = ep.branch_id
        AND b.active = TRUE
       WHERE ep.id = $1
         AND ep.active = TRUE`,
      [emissionPointId]
    );
    const point = rows[0];
    if (!point) {
      const error = new Error('Punto de emisión no encontrado o inactivo');
      error.status = 404;
      throw error;
    }
    if (
      (branchScope.branchId != null &&
        Number(point.branch_id) !== branchScope.branchId) ||
      (Array.isArray(branchScope.branchIds) &&
        !branchScope.branchIds.includes(Number(point.branch_id)))
    ) {
      const error = new Error('No tienes acceso al punto de emisión seleccionado');
      error.status = 403;
      throw error;
    }
    params.push(emissionPointId);
    conditions.push(`${alias}.emission_point_id = $${params.length}`);
  }

  const startDate = parseAnalyticsDate(
    req.query.startDate ?? req.query.start_date,
    'fecha inicial'
  );
  const endDate = parseAnalyticsDate(
    req.query.endDate ?? req.query.end_date,
    'fecha final'
  );
  if (startDate && endDate && startDate > endDate) {
    const error = new Error('La fecha inicial no puede ser posterior a la fecha final');
    error.status = 400;
    throw error;
  }
  if (startDate) {
    params.push(startDate);
    conditions.push(`${alias}.created_at >= $${params.length}::date`);
  }
  if (endDate) {
    params.push(endDate);
    conditions.push(`${alias}.created_at < ($${params.length}::date + INTERVAL '1 day')`);
  }

  return { branchScope, conditions, startDate, endDate };
}

// ─────────────────────────────────────────────────────────────
// HELPERS: Determinar fuente de datos (einvoicing vs POS)
// ─────────────────────────────────────────────────────────────
async function getDataSource(schema) {
  try {
    const hasEinvoiceConfig = await query(
      `SELECT EXISTS (
        SELECT 1 FROM "${schema}".einvoice_config 
        WHERE id = 1 
          AND ruc IS NOT NULL AND ruc != ''
          AND razon_social IS NOT NULL AND razon_social != ''
      ) as is_configured`,
      []
    );
    
    const isConfigured = hasEinvoiceConfig.rows[0]?.is_configured || false;
    
    if (isConfigured) {
      const hasEinvoiceData = await query(
        `SELECT EXISTS (
          SELECT 1 FROM "${schema}".einvoices 
          WHERE status IN ('emitida', 'autorizada', 'valid', 'AUTORIZADO', 'paid')
          LIMIT 1
        ) as has_data`,
        []
      );
      
      if (hasEinvoiceData.rows[0]?.has_data) {
        return {
          source: 'einvoicing',
          ordersTable: 'einvoices',
          customerIdField: 'customer_ruc',
          statusCondition: `e.status IN ('emitida', 'autorizada', 'valid', 'AUTORIZADO', 'paid')`,
          taxColumn: 'iva_amount'
        };
      }
    }
    
    return {
      source: 'pos',
      ordersTable: 'pos_orders',
      customerIdField: 'customer_id',
      statusCondition: `e.status = 'paid'`,
      taxColumn: 'tax_amount'
    };
  } catch (error) {
    console.error('[getDataSource] Error:', error);
    return {
      source: 'pos',
      ordersTable: 'pos_orders',
      customerIdField: 'customer_id',
      statusCondition: `e.status = 'paid'`,
      taxColumn: 'tax_amount'
    };
  }
}

// ─────────────────────────────────────────────────────────────
// SEGMENTOS DE CLIENTES
// ─────────────────────────────────────────────────────────────

const PREDEFINED_SEGMENTS = [
  {
    id: 'vip',
    name: 'Clientes VIP',
    description: 'Alto gasto total (≥ $300) o 10+ órdenes',
    color: '#f59e0b',
    icon: '⭐',
    filter: (c) => parseFloat(c.total_spent) >= 300 || parseInt(c.total_orders) >= 10
  },
  {
    id: 'frecuente',
    name: 'Clientes Frecuentes',
    description: 'Compran regularmente (5-9 órdenes)',
    color: '#6842fe',
    icon: '🔄',
    filter: (c) => parseInt(c.total_orders) >= 5 && parseInt(c.total_orders) < 10 && parseFloat(c.total_spent) < 300
  },
  {
    id: 'ocasional',
    name: 'Clientes Ocasionales',
    description: 'Han comprado entre 1 y 4 veces',
    color: '#3b82f6',
    icon: '🛒',
    filter: (c) => parseInt(c.total_orders) >= 1 && parseInt(c.total_orders) < 5
  },
  {
    id: 'nuevo',
    name: 'Clientes Nuevos',
    description: 'Registrados en los últimos 30 días',
    color: '#10b981',
    icon: '✨',
    filter: (c) => (Date.now() - new Date(c.created_at)) / 86400000 <= 30
  }
];

async function ensureSegmentsTable(schema) {
  const { rows } = await query(
    `SELECT to_regclass(format('%I.%I', $1::text, 'crm_custom_segments')) IS NOT NULL AS table_exists`,
    [schema]
  );
  if (!rows[0]?.table_exists) {
    const error = new Error('Falta la estructura provisionada de segmentos CRM');
    error.status = 409;
    throw error;
  }
}

async function getCustomerStats(schema, branchScope) {
  const params = [];
  const branchCondition = appendBranchCondition('o', branchScope, params);
  const result = await query(`
    SELECT
      c.id, c.name, c.email, c.phone, c.document_number, c.created_at,
      COUNT(o.id)::int AS total_orders,
      COALESCE(SUM(o.total), 0)::numeric AS total_spent,
      CASE WHEN COUNT(o.id) > 0 THEN COALESCE(SUM(o.total), 0) / COUNT(o.id) ELSE 0 END::numeric AS avg_ticket,
      MAX(o.created_at) AS last_purchase
    FROM "${schema}".customers c
    LEFT JOIN "${schema}".pos_orders o
      ON o.customer_id = c.id
     AND o.status = 'paid'
     ${branchCondition ? `AND ${branchCondition}` : ''}
    ${branchCondition ? 'WHERE o.id IS NOT NULL' : ''}
    GROUP BY c.id, c.name, c.email, c.phone, c.document_number, c.created_at
    ORDER BY total_spent DESC
  `, params);
  return result.rows;
}

function applyCustomConditions(customers, conds) {
  return customers.filter(c => {
    const spent = parseFloat(c.total_spent);
    const orders = parseInt(c.total_orders);
    const avgTicket = orders > 0 ? spent / orders : 0;
    const daysSinceLast = c.last_purchase ? (Date.now() - new Date(c.last_purchase)) / 86400000 : 9999;

    if (conds.min_spent && spent < parseFloat(conds.min_spent)) return false;
    if (conds.max_spent && parseFloat(conds.max_spent) > 0 && spent > parseFloat(conds.max_spent)) return false;
    if (conds.min_orders && orders < parseInt(conds.min_orders)) return false;
    if (conds.max_orders && parseInt(conds.max_orders) > 0 && orders > parseInt(conds.max_orders)) return false;
    if (conds.min_avg_ticket && avgTicket < parseFloat(conds.min_avg_ticket)) return false;
    if (conds.max_avg_ticket && parseFloat(conds.max_avg_ticket) > 0 && avgTicket > parseFloat(conds.max_avg_ticket)) return false;
    if (conds.days_inactive && daysSinceLast < parseInt(conds.days_inactive)) return false;
    if (conds.days_active && daysSinceLast > parseInt(conds.days_active)) return false;
    return true;
  });
}

// GET /api/crm/segments
router.get('/segments', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    await ensureSegmentsTable(schema);

    const branchScope = await getCrmBranchScope(req, schema);
    const customers = await getCustomerStats(schema, branchScope);

    const predefined = PREDEFINED_SEGMENTS.map(seg => {
      const filtered = customers.filter(seg.filter);
      const avgSpent = filtered.length > 0
        ? filtered.reduce((s, c) => s + parseFloat(c.total_spent), 0) / filtered.length
        : 0;
      return { id: seg.id, name: seg.name, description: seg.description, color: seg.color, icon: seg.icon, count: filtered.length, avg_spent: parseFloat(avgSpent.toFixed(2)), is_custom: false };
    });

    const customResult = await query(`SELECT * FROM "${schema}".crm_custom_segments ORDER BY created_at DESC`);
    const custom = customResult.rows.map(seg => {
      const filtered = applyCustomConditions(customers, seg.conditions || {});
      const avgSpent = filtered.length > 0
        ? filtered.reduce((s, c) => s + parseFloat(c.total_spent), 0) / filtered.length
        : 0;
      return { id: seg.id, name: seg.name, description: seg.description, color: seg.color, icon: '🎯', count: filtered.length, avg_spent: parseFloat(avgSpent.toFixed(2)), is_custom: true };
    });

    res.json({ success: true, data: [...predefined, ...custom] });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// POST /api/crm/segments/custom
router.post('/segments/custom', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    await ensureSegmentsTable(schema);
    const { name, description, color, conditions } = req.body;
    if (!name?.trim()) return res.status(400).json({ success: false, error: 'El nombre es requerido' });

    const result = await query(`
      INSERT INTO "${schema}".crm_custom_segments (name, description, color, conditions)
      VALUES ($1, $2, $3, $4) RETURNING *
    `, [name, description || '', color || '#6842fe', JSON.stringify(conditions || {})]);

    const seg = result.rows[0];
    res.status(201).json({
      success: true,
      data: { id: seg.id, name: seg.name, description: seg.description, color: seg.color, icon: '🎯', count: 0, avg_spent: 0, is_custom: true }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/crm/segments/:segId/customers
router.get('/segments/:segId/customers', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { segId } = req.params;
    const { page = 1, limit = 10 } = req.query;
    const searchTerm = String(req.query.search || '').trim().toLowerCase();
    const offset = (parseInt(page) - 1) * parseInt(limit);

    const branchScope = await getCrmBranchScope(req, schema);
    const customers = await getCustomerStats(schema, branchScope);

    let filtered;
    const predefined = PREDEFINED_SEGMENTS.find(s => s.id === segId);
    if (predefined) {
      filtered = customers.filter(predefined.filter);
    } else {
      const segResult = await query(`SELECT conditions FROM "${schema}".crm_custom_segments WHERE id=$1`, [segId]);
      if (!segResult.rows.length) return res.status(404).json({ success: false, error: 'Segmento no encontrado' });
      filtered = applyCustomConditions(customers, segResult.rows[0].conditions || {});
    }

    if (searchTerm) {
      filtered = filtered.filter(customer =>
        [customer.name, customer.email, customer.phone, customer.document_number]
          .some(value => String(value || '').toLowerCase().includes(searchTerm))
      );
    }

    const total = filtered.length;
    const data = filtered.slice(offset, offset + parseInt(limit));
    res.json({ success: true, data, pagination: { page: parseInt(page), limit: parseInt(limit), total, totalPages: Math.ceil(total / parseInt(limit)) } });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// ANALYTICS DE CRM (mejorado: soporta einvoicing y POS)
// ─────────────────────────────────────────────────────────────

/**
 * GET /api/crm/analytics/debug
 * Endpoint de diagnóstico
 */
router.get('/analytics/debug', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const dataSource = await getDataSource(schema);
    const branchScope = await getCrmBranchScope(req, schema);
    const einvoiceParams = [];
    const einvoiceBranchCondition = appendBranchCondition('e', branchScope, einvoiceParams);
    const posParams = [];
    const posBranchCondition = appendBranchCondition('o', branchScope, posParams);
    
    let einvoicesCount = { rows: [{ count: 0, total: 0 }] };
    let posOrdersCount = { rows: [{ count: 0, total: 0 }] };
    
    try {
      einvoicesCount = await query(
        `SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as total 
         FROM "${schema}".einvoices e
         WHERE ${dataSource.statusCondition}
           ${einvoiceBranchCondition ? `AND ${einvoiceBranchCondition}` : ''}`,
        einvoiceParams
      );
    } catch (e) {}
    
    try {
      posOrdersCount = await query(
        `SELECT COUNT(*) as count, COALESCE(SUM(total), 0) as total 
         FROM "${schema}".pos_orders o
         WHERE o.status = 'paid'
           ${posBranchCondition ? `AND ${posBranchCondition}` : ''}`,
        posParams
      );
    } catch (e) {}

    res.json({
      success: true,
      data: {
        source: dataSource.source,
        einvoices: {
          count: parseInt(einvoicesCount.rows[0]?.count || 0),
          total: parseFloat(einvoicesCount.rows[0]?.total || 0)
        },
        pos_orders: {
          count: parseInt(posOrdersCount.rows[0]?.count || 0),
          total: parseFloat(posOrdersCount.rows[0]?.total || 0)
        }
      }
    });
  } catch (err) {
    console.error('Error en debug:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/filter-options
 * Sucursales y puntos de emisión disponibles para filtrar analítica CRM.
 */
router.get('/analytics/filter-options', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const branchScope = await getCrmBranchScope(req, schema);
    const params = [];
    const branchConditions = ['b.active = TRUE'];
    if (branchScope.branchId != null) {
      params.push(branchScope.branchId);
      branchConditions.push(`b.id = $${params.length}`);
    } else if (Array.isArray(branchScope.branchIds)) {
      params.push(branchScope.branchIds);
      branchConditions.push(`b.id = ANY($${params.length}::integer[])`);
    }
    const { rows } = await query(
      `SELECT b.id AS branch_id, b.code AS branch_code, b.name AS branch_name,
              ep.id AS emission_point_id, ep.code AS emission_point_code,
              ep.description AS emission_point_name
       FROM "${schema}".branches b
       LEFT JOIN "${schema}".emission_points ep
         ON ep.branch_id = b.id
        AND ep.active = TRUE
       WHERE ${branchConditions.join(' AND ')}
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
  } catch (err) {
    console.error('Error en analytics/filter-options:', err);
    return res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/summary
 * Resumen general de clientes y ventas (mejorado con soporte einvoicing)
 */
router.get('/analytics/summary', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const dataSource = await getDataSource(schema);
    const params = [];
    const filters = await getCrmAnalyticsFilters(
      req,
      schema,
      dataSource.source === 'einvoicing' ? 'e' : 'o',
      params
    );
    const filterSql = filters.conditions.map(condition => `AND ${condition}`).join(' ');
    const hasTransactionFilters = filters.conditions.length > 0;
    
    let totalRevenueQuery = '';
    let totalOrdersQuery = '';
    let avgTicketQuery = '';
    let customersLast30dQuery = '';
    let totalCustomersQuery = `(SELECT COUNT(*) FROM "${schema}".customers)`;
    let activeCustomersQuery = `(SELECT COUNT(*) FROM "${schema}".customers WHERE is_active = true)`;
    
    if (dataSource.source === 'einvoicing') {
      totalRevenueQuery = `(SELECT COALESCE(SUM(e.total), 0) FROM "${schema}".einvoices e WHERE ${dataSource.statusCondition} ${filterSql})`;
      totalOrdersQuery = `(SELECT COUNT(*) FROM "${schema}".einvoices e WHERE ${dataSource.statusCondition} ${filterSql})`;
      avgTicketQuery = `(SELECT COALESCE(AVG(e.total), 0) FROM "${schema}".einvoices e WHERE ${dataSource.statusCondition} ${filterSql})`;
      customersLast30dQuery = `(SELECT COUNT(DISTINCT e.customer_ruc) FROM "${schema}".einvoices e WHERE ${dataSource.statusCondition} ${filterSql} AND e.created_at > NOW() - INTERVAL '30 days')`;
      if (hasTransactionFilters) {
        totalCustomersQuery = `(SELECT COUNT(DISTINCT e.customer_ruc) FROM "${schema}".einvoices e WHERE ${dataSource.statusCondition} ${filterSql})`;
        activeCustomersQuery = `(SELECT COUNT(DISTINCT c.id) FROM "${schema}".customers c JOIN "${schema}".einvoices e ON e.customer_ruc = c.document_number WHERE c.is_active = true AND ${dataSource.statusCondition} ${filterSql})`;
      }
    } else {
      totalRevenueQuery = `(SELECT COALESCE(SUM(o.total), 0) FROM "${schema}".pos_orders o WHERE o.status = 'paid' ${filterSql})`;
      totalOrdersQuery = `(SELECT COUNT(*) FROM "${schema}".pos_orders o WHERE o.status = 'paid' ${filterSql})`;
      avgTicketQuery = `(SELECT COALESCE(AVG(o.total), 0) FROM "${schema}".pos_orders o WHERE o.status = 'paid' ${filterSql})`;
      customersLast30dQuery = `(SELECT COUNT(DISTINCT o.customer_id) FROM "${schema}".pos_orders o WHERE o.status = 'paid' ${filterSql} AND o.created_at > NOW() - INTERVAL '30 days')`;
      if (hasTransactionFilters) {
        totalCustomersQuery = `(SELECT COUNT(DISTINCT o.customer_id) FROM "${schema}".pos_orders o WHERE o.status = 'paid' ${filterSql})`;
        activeCustomersQuery = `(SELECT COUNT(DISTINCT c.id) FROM "${schema}".customers c JOIN "${schema}".pos_orders o ON o.customer_id = c.id WHERE c.is_active = true AND o.status = 'paid' ${filterSql})`;
      }
    }

    const result = await query(
      `SELECT
         ${totalCustomersQuery} as total_customers,
         ${activeCustomersQuery} as active_customers,
         ${totalRevenueQuery} as total_revenue,
         ${totalOrdersQuery} as total_orders,
         ${avgTicketQuery} as avg_ticket,
         ${customersLast30dQuery} as customers_last_30d
       FROM (SELECT 1) AS summary`,
      params
    );

    res.json({
      success: true,
      data: result.rows[0],
      metadata: {
        invoiceSource: dataSource.source
      }
    });
  } catch (err) {
    console.error('Error en summary:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/customer-segments
 * Segmentación de clientes por comportamiento (mejorado con soporte einvoicing)
 */
router.get('/analytics/customer-segments', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const dataSource = await getDataSource(schema);
    const params = [];
    const filters = await getCrmAnalyticsFilters(req, schema, 'e', params);
    
    let joinCondition = '';
    if (dataSource.source === 'einvoicing') {
      joinCondition = `e.customer_ruc = c.document_number AND ${dataSource.statusCondition}`;
    } else {
      joinCondition = `e.customer_id = c.id AND e.status = 'paid'`;
    }
    if (filters.conditions.length) {
      joinCondition += ` AND ${filters.conditions.join(' AND ')}`;
    }

    const result = await query(
      `WITH customer_stats AS (
        SELECT 
          c.id,
          c.name,
          c.document_number,
          c.is_active,
          COUNT(e.id) as total_orders,
          COALESCE(SUM(e.total), 0) as total_spent,
          COALESCE(AVG(e.total), 0) as avg_spent
        FROM "${schema}".customers c
        LEFT JOIN "${schema}".${dataSource.ordersTable} e ON ${joinCondition}
        GROUP BY c.id
        ${filters.conditions.length ? 'HAVING COUNT(e.id) > 0' : ''}
      ),
      segments AS (
        SELECT 
          *,
          CASE 
            WHEN total_spent >= 500 AND total_orders >= 5 THEN 'vip'
            WHEN total_orders >= 3 OR total_spent >= 200 THEN 'frecuente'
            WHEN total_orders >= 1 THEN 'ocasional'
            ELSE 'nuevo'
          END as segment
        FROM customer_stats
      )
      SELECT 
        segment,
        COUNT(*) as count,
        COALESCE(AVG(total_spent), 0) as avg_spent,
        COALESCE(AVG(total_orders), 0) as avg_orders
      FROM segments
      WHERE segment IS NOT NULL
      GROUP BY segment
      ORDER BY 
        CASE segment
          WHEN 'vip' THEN 1
          WHEN 'frecuente' THEN 2
          WHEN 'ocasional' THEN 3
          WHEN 'nuevo' THEN 4
        END`,
      params
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('Error en customer-segments:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/top-customers
 * Top clientes por gasto (mejorado con soporte einvoicing)
 */
router.get('/analytics/top-customers', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { limit = 10, period = 'all' } = req.query;
    const dataSource = await getDataSource(schema);
    const params = [parseInt(limit)];
    const filters = await getCrmAnalyticsFilters(req, schema, 'e', params);
    
    let dateFilter = '';
    if (period === 'month') {
      dateFilter = `AND e.created_at > NOW() - INTERVAL '30 days'`;
    } else if (period === 'week') {
      dateFilter = `AND e.created_at > NOW() - INTERVAL '7 days'`;
    }
    
    let joinCondition = '';
    if (dataSource.source === 'einvoicing') {
      joinCondition = `e.customer_ruc = c.document_number AND ${dataSource.statusCondition}`;
    } else {
      joinCondition = `e.customer_id = c.id AND e.status = 'paid'`;
    }
    if (filters.conditions.length) {
      joinCondition += ` AND ${filters.conditions.join(' AND ')}`;
    }

    const result = await query(
      `SELECT 
         c.id,
         c.name,
         c.email,
         c.document_number,
         COUNT(e.id) as total_orders,
         COALESCE(SUM(e.total), 0) as total_spent,
         COALESCE(AVG(e.total), 0) as avg_ticket,
         MAX(e.created_at) as last_order
       FROM "${schema}".customers c
       INNER JOIN "${schema}".${dataSource.ordersTable} e ON ${joinCondition} ${dateFilter}
       GROUP BY c.id, c.name, c.email, c.document_number
       HAVING COALESCE(SUM(e.total), 0) > 0
       ORDER BY total_spent DESC
       LIMIT $1`,
      params
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('Error en top-customers:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/sales-by-hour
 * Ventas por hora del día (mejorado con soporte einvoicing)
 */
router.get('/analytics/sales-by-hour', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const dataSource = await getDataSource(schema);
    const params = [];
    const filters = await getCrmAnalyticsFilters(req, schema, 'e', params);
    let whereCondition = '';
    if (dataSource.source === 'einvoicing') {
      whereCondition = `WHERE ${dataSource.statusCondition}`;
    } else {
      whereCondition = `WHERE e.status = 'paid'`;
    }
    if (filters.conditions.length) {
      whereCondition += ` AND ${filters.conditions.join(' AND ')}`;
    }

    const result = await query(
      `SELECT 
         EXTRACT(HOUR FROM created_at) as hour,
         COALESCE(SUM(total), 0) as total_sales,
         COUNT(*) as order_count
       FROM "${schema}".${dataSource.ordersTable} e
       ${whereCondition}
       GROUP BY EXTRACT(HOUR FROM created_at)
       ORDER BY hour`,
      params
    );

    const hoursMap = new Map(result.rows.map(r => [Number(r.hour), r]));
    const completeHours = [];
    for (let i = 0; i < 24; i++) {
      if (hoursMap.has(i)) {
        completeHours.push(hoursMap.get(i));
      } else {
        completeHours.push({ hour: i, total_sales: 0, order_count: 0 });
      }
    }

    res.json({
      success: true,
      data: completeHours
    });
  } catch (err) {
    console.error('Error en sales-by-hour:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/sales-by-day
 * Ventas por día de la semana (mejorado con soporte einvoicing)
 */
router.get('/analytics/sales-by-day', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const dataSource = await getDataSource(schema);
    const params = [];
    const filters = await getCrmAnalyticsFilters(req, schema, 'e', params);
    let whereCondition = '';
    if (dataSource.source === 'einvoicing') {
      whereCondition = `WHERE ${dataSource.statusCondition}`;
    } else {
      whereCondition = `WHERE e.status = 'paid'`;
    }
    if (filters.conditions.length) {
      whereCondition += ` AND ${filters.conditions.join(' AND ')}`;
    }

    const result = await query(
      `SELECT 
         EXTRACT(DOW FROM created_at) as day_of_week,
         CASE EXTRACT(DOW FROM created_at)
           WHEN 0 THEN 'Domingo'
           WHEN 1 THEN 'Lunes'
           WHEN 2 THEN 'Martes'
           WHEN 3 THEN 'Miércoles'
           WHEN 4 THEN 'Jueves'
           WHEN 5 THEN 'Viernes'
           WHEN 6 THEN 'Sábado'
         END as day_name,
         COALESCE(SUM(total), 0) as total_sales,
         COUNT(*) as order_count
       FROM "${schema}".${dataSource.ordersTable} e
       ${whereCondition}
       GROUP BY EXTRACT(DOW FROM created_at)
       ORDER BY day_of_week`,
      params
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('Error en sales-by-day:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/monthly-trend
 * Tendencia mensual de ventas (mejorado con soporte einvoicing)
 */
router.get('/analytics/monthly-trend', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const rawMonths = req.query.months ?? '6';
    const months = Number(rawMonths);
    if (!Number.isSafeInteger(months) || months < 1 || months > 24) {
      return res.status(400).json({
        success: false,
        error: 'El rango mensual debe estar entre 1 y 24 meses',
      });
    }
    const dataSource = await getDataSource(schema);
    const params = [];
    const filters = await getCrmAnalyticsFilters(req, schema, 'e', params);
    let whereCondition = '';
    if (dataSource.source === 'einvoicing') {
      whereCondition = `WHERE ${dataSource.statusCondition}`;
    } else {
      whereCondition = `WHERE e.status = 'paid'`;
    }
    if (filters.conditions.length) {
      whereCondition += ` AND ${filters.conditions.join(' AND ')}`;
    }
    
    let uniqueCustomersField = '';
    if (dataSource.source === 'einvoicing') {
      uniqueCustomersField = 'COUNT(DISTINCT e.customer_ruc) as unique_customers';
    } else {
      uniqueCustomersField = 'COUNT(DISTINCT e.customer_id) as unique_customers';
    }

    const trendWindow = filters.startDate || filters.endDate
      ? ''
      : `AND e.created_at > NOW() - INTERVAL '${months} months'`;
    const result = await query(
      `SELECT 
         EXTRACT(YEAR FROM e.created_at) as year,
         EXTRACT(MONTH FROM e.created_at) as month,
         TO_CHAR(DATE_TRUNC('month', e.created_at), 'YYYY-MM') as month_key,
         COALESCE(SUM(e.total), 0) as total_sales,
         ${uniqueCustomersField}
       FROM "${schema}".${dataSource.ordersTable} e
       ${whereCondition}
         ${trendWindow}
       GROUP BY EXTRACT(YEAR FROM e.created_at), EXTRACT(MONTH FROM e.created_at), DATE_TRUNC('month', e.created_at)
       ORDER BY year, month`,
      params
    );

    res.json({
      success: true,
      data: result.rows
    });
  } catch (err) {
    console.error('Error en monthly-trend:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/crm/analytics/customer-lifetime-value
 * Valor de vida del cliente (CLV) (mejorado con soporte einvoicing)
 */
router.get('/analytics/customer-lifetime-value', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const dataSource = await getDataSource(schema);
    const params = [];
    const filters = await getCrmAnalyticsFilters(req, schema, 'e', params);
    let joinCondition = '';
    if (dataSource.source === 'einvoicing') {
      joinCondition = `e.customer_ruc = c.document_number AND ${dataSource.statusCondition}`;
    } else {
      joinCondition = `e.customer_id = c.id AND e.status = 'paid'`;
    }
    if (filters.conditions.length) {
      joinCondition += ` AND ${filters.conditions.join(' AND ')}`;
    }

    const result = await query(
      `WITH customer_clv AS (
        SELECT 
          c.id,
          COALESCE(SUM(e.total), 0) as total_spent,
          COUNT(e.id) as total_orders
        FROM "${schema}".customers c
        LEFT JOIN "${schema}".${dataSource.ordersTable} e ON ${joinCondition}
        GROUP BY c.id
        ${filters.conditions.length ? 'HAVING COUNT(e.id) > 0' : ''}
      )
      SELECT 
        AVG(total_spent) as avg_clv,
        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY total_spent) as median_clv,
        MAX(total_spent) as max_clv,
        AVG(CASE WHEN total_orders > 0 THEN total_spent * 4 ELSE 0 END) as avg_projected_annual
      FROM customer_clv`,
      params
    );

    res.json({
      success: true,
      data: result.rows[0]
    });
  } catch (err) {
    console.error('Error en customer-lifetime-value:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// ANALYTICS DE CRM
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// 1. OBTENER todas las campañas
// ─────────────────────────────────────────────────────────────
router.get('/email-campaigns', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const result = await query(`
      SELECT id, title, subject, content, is_active, sent_at, created_at, updated_at
      FROM "${schema}".email_campaigns
      ORDER BY created_at DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// 2. CREAR nueva campaña
// ─────────────────────────────────────────────────────────────
// 2b. SUBIR IMAGEN de campaña a Cloudinary
// ─────────────────────────────────────────────────────────────
router.post('/email-campaigns/upload-image', authMiddleware, upload.single('file'), async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    if (!req.file)  return res.status(400).json({ error: 'Se requiere una imagen' });

    const imageUrl = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        { folder: `idon/${schema}/campaigns`, resource_type: 'image' },
        (err, result) => err ? reject(err) : resolve(result.secure_url)
      );
      stream.end(req.file.buffer);
    });

    res.json({ image_url: imageUrl });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
router.post('/email-campaigns', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { title, subject, content, is_active, image_url } = req.body;

    if (!title || !subject || !content) {
      return res.status(400).json({ error: 'Título, asunto y contenido son requeridos' });
    }

    const result = await query(`
      INSERT INTO "${schema}".email_campaigns (title, subject, content, is_active, image_url)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [title, subject, content, is_active !== false, image_url || null]);

    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// 3. ACTUALIZAR campaña existente
// ─────────────────────────────────────────────────────────────
router.put('/email-campaigns/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { id } = req.params;
    const { title, subject, content, is_active, image_url } = req.body;

    const result = await query(`
      UPDATE "${schema}".email_campaigns
      SET title = $1, subject = $2, content = $3, is_active = $4, image_url = $5, updated_at = NOW()
      WHERE id = $6
      RETURNING *
    `, [title, subject, content, is_active, image_url ?? null, id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Campaña no encontrada' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// 4. ELIMINAR campaña
// ─────────────────────────────────────────────────────────────
router.delete('/email-campaigns/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { id } = req.params;

    const result = await query(`
      DELETE FROM "${schema}".email_campaigns WHERE id = $1 RETURNING id
    `, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Campaña no encontrada' });
    }
    res.json({ success: true, id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// 5. ENVIAR campaña — soporta todos / selección / segmento
// ─────────────────────────────────────────────────────────────
router.post('/email-campaigns/:id/send', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { id } = req.params;
    const { customer_ids, segment_id, send_to_all = true } = req.body;

    const campaignRes = await query(
      `SELECT * FROM "${schema}".email_campaigns WHERE id = $1`, [id]
    );
    if (!campaignRes.rows.length) return res.status(404).json({ error: 'Campaña no encontrada' });
    const campaign = campaignRes.rows[0];

    let businessName = '', businessAddress = '';
    try {
      const cfg = await query(
        `SELECT nombre_comercial, razon_social, direccion_matriz, direccion_establecimiento
         FROM "${schema}".einvoice_config WHERE id = 1 LIMIT 1`
      );
      if (cfg.rows.length) {
        businessName    = cfg.rows[0].nombre_comercial || cfg.rows[0].razon_social || '';
        businessAddress = cfg.rows[0].direccion_establecimiento || cfg.rows[0].direccion_matriz || '';
      }
    } catch (_) {}
    if (!businessName) {
      try {
        const b = await query(`SELECT name FROM public.businesses WHERE schema_name = $1 LIMIT 1`, [schema]);
        businessName = b.rows[0]?.name || 'Mi Negocio';
      } catch (_) { businessName = 'Mi Negocio'; }
    }

    // Determinar destinatarios
    let customers = [];

    if (!send_to_all && customer_ids?.length > 0) {
      // Clientes específicos por UUID
      const r = await query(
        `SELECT id, name, email FROM "${schema}".customers
         WHERE id = ANY($1::uuid[]) AND email IS NOT NULL AND email != '' AND is_active = true`,
        [customer_ids]
      );
      customers = r.rows;
    } else if (!send_to_all && segment_id) {
      // Por segmento (predefinido o custom)
      const branchScope = await getCrmBranchScope(req, schema);
      const allStats = await getCustomerStats(schema, branchScope);
      const predefined = PREDEFINED_SEGMENTS.find(s => s.id === segment_id);
      let segFiltered;
      if (predefined) {
        segFiltered = allStats.filter(predefined.filter);
      } else {
        const segRes = await query(
          `SELECT conditions FROM "${schema}".crm_custom_segments WHERE id=$1`, [parseInt(segment_id)]
        );
        if (!segRes.rows.length) return res.status(404).json({ error: 'Segmento no encontrado' });
        segFiltered = applyCustomConditions(allStats, segRes.rows[0].conditions || {});
      }
      customers = segFiltered.filter(c => c.email && c.email.trim() !== '');
    } else {
      // Todos los activos con email
      const r = await query(
        `SELECT id, name, email FROM "${schema}".customers
         WHERE email IS NOT NULL AND email != '' AND is_active = true`
      );
      customers = r.rows;
    }

    if (!customers.length)
      return res.status(400).json({ error: 'No hay destinatarios con correo electrónico' });

    // Envío personalizado por cliente
    let sent = 0, failed = 0;
    const interpolate = (str, name) =>
      str
        .replace(/\{\{customer_name\}\}/g, name || 'Estimado cliente')
        .replace(/\{\{business_name\}\}/g, businessName)
        .replace(/\{\{business_address\}\}/g, businessAddress || '');

    for (const customer of customers) {
      try {
        await sendGenericEmail({
          to:           customer.email,
          subject:      interpolate(campaign.subject, customer.name),
          html:         interpolate(campaign.content, customer.name),
          businessName,
        });
        sent++;
      } catch (e) {
        console.error(`Error enviando a ${customer.email}:`, e.message);
        failed++;
      }
    }

    await query(`UPDATE "${schema}".email_campaigns SET sent_at = NOW() WHERE id = $1`, [id]);

    res.json({ success: true, sent_count: sent, total: customers.length, failed });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

export default router;