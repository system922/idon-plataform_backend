import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { getOrderProductCosts } from '../services/salesCostService.js';
import { calculateReportProfitTotals } from '../services/reportProfitService.js';
import { getCache, setCache } from '../utils/cacheHelper.js';
import {
  getCachedReport,
  resolveReportRange,
  setCachedReport,
} from '../utils/reportCache.js';
import { appendBranchCondition, resolveBranchScope } from '../utils/branchScope.js';

const CATEGORY_CACHE_TTL_SECONDS = 600;

const router = express.Router();

const categoryCacheKey = businessId =>
  `tenant:${businessId}:catalog:categories`;

function isValidReportDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function hasConfiguredEinvoicing(schema) {
  const { rows } = await query(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'einvoice_config'
     ) AND EXISTS (
       SELECT 1
       FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'einvoices'
     ) AS has_tables`,
    [schema]
  );
  if (!rows[0]?.has_tables) return false;

  const { rows: configRows } = await query(
    `SELECT EXISTS (
       SELECT 1
       FROM "${schema}".einvoice_config
       WHERE id = 1
         AND ruc IS NOT NULL AND ruc <> ''
         AND razon_social IS NOT NULL AND razon_social <> ''
         AND p12_path IS NOT NULL AND p12_path <> ''
     ) AS configured`
  );
  return configRows[0]?.configured === true;
}

async function getReportCache(req, type, params, range) {
  const businessId = req.businessId;
  if (!businessId) return null;

  return getCachedReport({
    businessId,
    type,
    params,
    from: range.from,
    to: range.to,
  });
}

async function saveReportCache(req, type, params, range, cacheContext, response) {
  if (!cacheContext || !req.businessId) return;

  await setCachedReport({
    businessId: req.businessId,
    type,
    params,
    from: range.from,
    to: range.to,
    version: cacheContext.version,
    response,
  });
}

function summarizeOrderCosts(costRows) {
  const costsByOrder = new Map();
  for (const row of costRows) {
    const orderId = String(row.order_id);
    const available = row.status !== 'cost_unavailable' &&
      row.source !== 'missing' &&
      row.total_cost != null &&
      Number.isFinite(Number(row.total_cost)) &&
      Number(row.total_cost) >= 0;
    if (!available) {
      costsByOrder.set(orderId, null);
    } else if (costsByOrder.get(orderId) !== null) {
      costsByOrder.set(orderId, (costsByOrder.get(orderId) || 0) + Number(row.total_cost));
    }
  }
  return costsByOrder;
}

function isOrderProductCostAvailable(row) {
  return row.status !== 'cost_unavailable' &&
    row.source !== 'missing' &&
    row.total_cost != null &&
    Number.isFinite(Number(row.total_cost)) &&
    Number(row.total_cost) >= 0;
}

function buildDateFilter(periodo, startDate, endDate, tableAlias = 'o') {
  let dateFilter = '';
  let queryParams = [];

  if (startDate && endDate) {
    dateFilter = `DATE(${tableAlias}.created_at) >= $1::DATE AND DATE(${tableAlias}.created_at) <= $2::DATE`;
    queryParams = [startDate, endDate];
  } else {
    switch (periodo) {
      case 'day':
        dateFilter = `${tableAlias}.created_at >= CURRENT_DATE AND ${tableAlias}.created_at < CURRENT_DATE + INTERVAL '1 day'`;
        break;
      case 'week':
        dateFilter = `${tableAlias}.created_at >= CURRENT_DATE - INTERVAL '7 days'`;
        break;
      case 'month':
        dateFilter = `${tableAlias}.created_at >= DATE_TRUNC('month', CURRENT_DATE)`;
        break;
      case 'quarter':
        dateFilter = `${tableAlias}.created_at >= DATE_TRUNC('quarter', CURRENT_DATE)`;
        break;
      case 'year':
        dateFilter = `${tableAlias}.created_at >= DATE_TRUNC('year', CURRENT_DATE)`;
        break;
      default:
        dateFilter = `${tableAlias}.created_at >= DATE_TRUNC('month', CURRENT_DATE)`;
    }
  }

  return { dateFilter, queryParams };
}

async function getSalesTotals(schema, periodo, startDate, endDate, branchScope) {
  const { dateFilter, queryParams } = buildDateFilter(periodo, startDate, endDate, 'o');
  const params = queryParams.length > 0 ? [...queryParams] : [];
  const branchCondition = appendBranchCondition('o', branchScope, params);

  const sql = `
    SELECT
      COUNT(DISTINCT o.id) as total_ordenes,
      COALESCE(SUM(o.total), 0) as total_ingresos,
      COALESCE(SUM(o.subtotal), 0) as total_subtotal,
      COALESCE(SUM(o.tax_amount), 0) as total_iva,
      COUNT(DISTINCT 
        COALESCE(
          o.customer_id::text,
          c.document_number,
          CASE 
            WHEN o.customer_name IS NOT NULL AND o.customer_name != 'CONSUMIDOR FINAL' 
            THEN o.customer_name 
            ELSE 'CONSUMIDOR_FINAL' 
          END
        )
      ) as clientes_unicos,
      CASE
        WHEN COUNT(DISTINCT o.id) > 0
        THEN COALESCE(SUM(o.total), 0) / COUNT(DISTINCT o.id)
        ELSE 0
      END as ticket_promedio
    FROM "${schema}".pos_orders o
    LEFT JOIN "${schema}".customers c ON o.customer_id = c.id
    WHERE ${dateFilter}
      AND o.status = 'paid'
      ${branchCondition ? `AND ${branchCondition}` : ''}
  `;

  const result = await query(sql, params);
  return result.rows[0] || { total_ordenes: 0, total_ingresos: 0, total_subtotal: 0, total_iva: 0, clientes_unicos: 0, ticket_promedio: 0 };
}

/**
 * GET /api/reports/sales/detail/:id
 * Obtiene el detalle completo de una factura con sus items y datos de orden
 */
router.get('/sales/detail/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );

    // PRIMERO: Buscar en pos_orders (porque la factura está relacionada con una orden)
    const orderParams = [id];
    const orderBranchCondition = appendBranchCondition('o', branchScope, orderParams);
    const orderResult = await query(
      `SELECT 
        o.id,
        o.order_number as numero_orden,
        o.order_type as tipo_orden,
        o.status as estado_orden,
        o.mesa_numero as mesa,
        o.subtotal as orden_subtotal,
        o.tax_rate as tasa_iva,
        o.tax_amount as orden_iva,
        o.total as orden_total,
        o.discount_amount as orden_descuento,
        o.notes as notas,
        o.created_at as fecha_orden,
        o.printed as impresa,
        o.customer_name as cliente_nombre_orden,
        o.customer_id
       FROM "${schema}".pos_orders o
       WHERE o.id = $1
         ${orderBranchCondition ? `AND ${orderBranchCondition}` : ''}`,
      orderParams
    );

    if (orderResult.rows.length === 0) {
      // Si no se encuentra en pos_orders, buscar en einvoices
      const invoiceParams = [id];
      const invoiceBranchCondition = appendBranchCondition('e', branchScope, invoiceParams);
      const invoiceResult = await query(
        `SELECT 
          e.id,
          e.invoice_number as numero_factura,
          e.access_key as clave_acceso,
          e.auth_number as numero_autorizacion,
          e.customer_name as cliente_nombre,
          e.customer_ruc as cliente_ruc,
          e.customer_email as cliente_email,
          e.customer_phone as cliente_telefono,
          e.subtotal,
          e.iva_amount as iva,
          e.total,
          e.discount_amount as descuento,
          e.status as estado,
          e.emission_date as fecha_emision,
          e.auth_date as fecha_autorizacion,
          e.created_at,
          e.updated_at,
          e.order_id,
          e.credited_amount as monto_credito,
          e.items
         FROM "${schema}".einvoices e
         WHERE e.id = $1
           ${invoiceBranchCondition ? `AND ${invoiceBranchCondition}` : ''}`,
        invoiceParams
      );

      if (invoiceResult.rows.length === 0) {
        return res.status(404).json({ error: 'Factura no encontrada' });
      }

      const invoice = invoiceResult.rows[0];
      
      // Obtener items de la factura
      let items = [];
      if (invoice.items) {
        items = typeof invoice.items === 'string' ? JSON.parse(invoice.items) : invoice.items;
      }

      // Si tiene order_id, obtener datos de la orden
      let orderData = null;
      let pagos = [];
      if (invoice.order_id) {
        const orderParams2 = [invoice.order_id];
        const orderBranchCondition2 = appendBranchCondition('o', branchScope, orderParams2);
        const orderResult2 = await query(
          `SELECT 
            o.id,
            o.order_number as numero_orden,
            o.order_type as tipo_orden,
            o.status as estado_orden,
            o.mesa_numero as mesa,
            o.subtotal as orden_subtotal,
            o.tax_rate as tasa_iva,
            o.tax_amount as orden_iva,
            o.total as orden_total,
            o.discount_amount as orden_descuento,
            o.notes as notas,
            o.created_at as fecha_orden
           FROM "${schema}".pos_orders o
           WHERE o.id = $1
             ${orderBranchCondition2 ? `AND ${orderBranchCondition2}` : ''}`,
          orderParams2
        );

        if (orderResult2.rows.length > 0) {
          orderData = orderResult2.rows[0];
          
          // Obtener items de la orden
          const itemsResult = await query(
            `SELECT 
              id,
              product_id,
              product_name,
              code,
              quantity,
              unit_price,
              tax_rate,
              iva_amount,
              line_total,
              notes
             FROM "${schema}".pos_order_items
             WHERE order_id = $1
             ORDER BY created_at ASC`,
            [invoice.order_id]
          );
          
          orderData.items = itemsResult.rows;
        }
        const paymentsResult = await query(
          `SELECT payment_method, COALESCE(SUM(amount), 0)::numeric AS amount
             FROM "${schema}".pos_payments
            WHERE order_id = $1 AND status = 'completed'
            GROUP BY payment_method
            ORDER BY payment_method`,
          [invoice.order_id]
        );
        pagos = paymentsResult.rows;
      }

      return res.json({
        success: true,
        data: {
          factura: invoice,
          items_factura: items,
          orden: orderData,
          pagos
        }
      });
    }

    // Si encontró la orden, buscar la factura asociada
    const order = orderResult.rows[0];
    
    // Buscar factura asociada a esta orden
    const invoiceParams = [id];
    const invoiceBranchCondition = appendBranchCondition('e', branchScope, invoiceParams);
    const invoiceResult = await query(
      `SELECT 
        e.id,
        e.invoice_number as numero_factura,
        e.access_key as clave_acceso,
        e.auth_number as numero_autorizacion,
        e.customer_name as cliente_nombre,
        e.customer_ruc as cliente_ruc,
        e.customer_email as cliente_email,
        e.customer_phone as cliente_telefono,
        e.subtotal,
        e.iva_amount as iva,
        e.total,
        e.discount_amount as descuento,
        e.status as estado,
        e.emission_date as fecha_emision,
        e.auth_date as fecha_autorizacion,
        e.created_at,
        e.updated_at,
        e.order_id,
        e.credited_amount as monto_credito,
        e.items
       FROM "${schema}".einvoices e
       WHERE e.order_id = $1
         ${invoiceBranchCondition ? `AND ${invoiceBranchCondition}` : ''}`,
      invoiceParams
    );

    let factura = null;
    let itemsFactura = [];
    
    if (invoiceResult.rows.length > 0) {
      factura = invoiceResult.rows[0];
      if (factura.items) {
        itemsFactura = typeof factura.items === 'string' ? JSON.parse(factura.items) : factura.items;
      }
    }

    // Obtener items de la orden
    const itemsResult = await query(
      `SELECT 
        id,
        product_id,
        product_name,
        code,
        quantity,
        unit_price,
        tax_rate,
        iva_amount,
        line_total,
        notes
       FROM "${schema}".pos_order_items
       WHERE order_id = $1
       ORDER BY created_at ASC`,
      [id]
    );
    const paymentsResult = await query(
      `SELECT payment_method, COALESCE(SUM(amount), 0)::numeric AS amount
         FROM "${schema}".pos_payments
        WHERE order_id = $1 AND status = 'completed'
        GROUP BY payment_method
        ORDER BY payment_method`,
      [id]
    );

    // Construir la respuesta con datos de factura y orden
    const facturaData = factura ? {
      ...factura,
      // Si la factura no tiene cliente, usar el de la orden
      cliente_nombre: factura.cliente_nombre || order.cliente_nombre_orden || 'CONSUMIDOR FINAL',
    } : {
      // Crear datos de factura desde la orden si no existe
      id: order.id,
      numero_factura: order.numero_orden || 'N/A',
      cliente_nombre: order.cliente_nombre_orden || 'CONSUMIDOR FINAL',
      subtotal: order.orden_subtotal || 0,
      iva: order.orden_iva || 0,
      total: order.orden_total || 0,
      descuento: order.orden_descuento || 0,
      estado: order.estado_orden || 'pending',
      fecha_emision: order.fecha_orden,
    };

    const response = {
      success: true,
      data: {
        factura: facturaData,
        items_factura: itemsFactura,
        orden: {
          ...order,
          items: itemsResult.rows
        },
        pagos: paymentsResult.rows
      }
    };
    res.json(response);

  } catch (err) {
    console.error('[SalesDetail] Error:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/reports/sales/summary
 */
router.get('/sales/summary', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { startDate = null, endDate = null, periodo = 'month' } = req.query;
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const params = {
      startDate,
      endDate,
      periodo,
      branchId: branchScope.branchId,
      branchIds: branchScope.branchIds,
    };
    const range = resolveReportRange(params);
    const cacheContext = await getReportCache(req, 'sales-summary', params, range);
    if (cacheContext?.response) {
      return res.json(cacheContext.response);
    }

    const totals = await getSalesTotals(schema, periodo, startDate, endDate, branchScope);

    const response = {
      success: true,
      data: {
        total_ventas: parseInt(totals.total_ordenes) || 0,
        total_ingresos: parseFloat(totals.total_ingresos) || 0,
        total_subtotal: parseFloat(totals.total_subtotal) || 0,
        total_iva: parseFloat(totals.total_iva) || 0,
        clientes_unicos: parseInt(totals.clientes_unicos) || 0,
        ticket_promedio: parseFloat(totals.ticket_promedio) || 0
      },
      metadata: { invoiceSource: 'pos' }
    };
    await saveReportCache(req, 'sales-summary', params, range, cacheContext, response);
    res.json(response);
  } catch (err) {
    console.error('[SalesSummary] Error:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/reports/sales
 */
router.get('/sales', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { page = 1, limit = 20, startDate = null, endDate = null, periodo = 'month' } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );

    const { queryParams } = buildDateFilter(periodo, startDate, endDate, 'o');
    let params = queryParams.length > 0 ? [...queryParams] : [];
    const countParams = [...params];
    const branchCondition = appendBranchCondition('o', branchScope, params);
    const countBranchCondition = appendBranchCondition('o', branchScope, countParams);

    const posDateFilter = queryParams.length > 0
      ? `DATE(o.created_at) >= $1::DATE AND DATE(o.created_at) <= $2::DATE`
      : `o.created_at >= DATE_TRUNC('month', CURRENT_DATE)`;

    const whereClause = `WHERE ${posDateFilter} AND o.status = 'paid' ${branchCondition ? `AND ${branchCondition}` : ''}`;

    const countWhereClause = `WHERE ${posDateFilter} AND o.status = 'paid' ${countBranchCondition ? `AND ${countBranchCondition}` : ''}`;
    const scopedCountQuery = `SELECT COUNT(*) as total FROM "${schema}".pos_orders o ${countWhereClause}`;

    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const selectQuery = `
      SELECT
        o.id,
        o.order_number as numero_factura,
        COALESCE(c.name, o.customer_name, 'CONSUMIDOR FINAL') as cliente_nombre,
        c.document_number as cliente_cedula,
        o.created_at as fecha,
        o.subtotal,
        o.tax_amount as iva,
        o.total,
        o.status as estado
      FROM "${schema}".pos_orders o
      LEFT JOIN "${schema}".customers c ON o.customer_id = c.id
      ${whereClause}
      ORDER BY o.created_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;

    params.push(parseInt(limit), offset);

    const countResult = await query(scopedCountQuery, countParams);
    const total = parseInt(countResult.rows[0].total);
    const result = await query(selectQuery, params);

    const response = {
      success: true,
      data: result.rows,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit))
      },
      metadata: { invoiceSource: 'pos' }
    };
    res.json(response);
  } catch (err) {
    console.error('[Sales] Error:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/reports/products/categories
 */
router.get('/products/categories', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const businessId = req.user?.businessId;
    if (!schema || !businessId) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const cachedCategories = await getCache(categoryCacheKey(businessId));
    if (cachedCategories !== null) {
      return res.json({ success: true, data: cachedCategories });
    }

    const result = await query(
      `SELECT id, name, description
       FROM "${schema}".categories
       WHERE is_active = true
       ORDER BY name ASC`
    );

    await setCache(
       categoryCacheKey(businessId),
       result.rows,
       CATEGORY_CACHE_TTL_SECONDS
    );

    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error('[Categories] Error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/reports/customers
 * Resumen de compras de clientes registrados para el período y sucursal elegidos.
 */
router.get('/customers', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { from, to } = req.query;
    if (!isValidReportDate(from) || !isValidReportDate(to) || from > to) {
      return res.status(400).json({ error: 'El rango de fechas es inválido' });
    }

    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const useEinvoicing = await hasConfiguredEinvoicing(schema);
    const source = useEinvoicing ? 'einvoices' : 'pos_orders';
    const alias = useEinvoicing ? 'e' : 'o';
    const dateColumn = useEinvoicing ? 'e.emission_date' : 'o.created_at';
    const dateFilter = `DATE(${dateColumn} AT TIME ZONE 'America/Guayaquil') BETWEEN $1::DATE AND $2::DATE`;
    const purchaseConditions = [
      useEinvoicing ? `e.status = 'autorizada'` : `o.status = 'paid'`,
      dateFilter,
    ];
    const params = [from, to];
    const branchCondition = appendBranchCondition(alias, branchScope, params);
    if (branchCondition) purchaseConditions.push(branchCondition);

    const customerJoin = useEinvoicing
      ? 'e.customer_ruc = c.document_number'
      : 'o.customer_id = c.id';
    const { rows } = await query(
      `SELECT
         c.id,
         c.name,
         c.email,
         c.phone,
         c.document_type,
         c.document_number,
         c.is_active,
         c.created_at,
         COUNT(${alias}.id)::INTEGER AS total_orders,
         COALESCE(SUM(${alias}.total), 0)::NUMERIC AS total_spent,
         CASE
           WHEN COUNT(${alias}.id) > 0
           THEN COALESCE(SUM(${alias}.total), 0) / COUNT(${alias}.id)
           ELSE 0
         END::NUMERIC AS average_ticket,
         DATE(MAX(${dateColumn}) AT TIME ZONE 'America/Guayaquil') AS last_purchase
       FROM "${schema}".customers c
       LEFT JOIN "${schema}".${source} ${alias}
         ON ${customerJoin}
        AND ${purchaseConditions.join('\n        AND ')}
       GROUP BY c.id, c.name, c.email, c.phone, c.document_type,
                c.document_number, c.is_active, c.created_at
       ORDER BY total_spent DESC, c.name ASC`,
      params
    );

    const customers = rows.map(row => ({
      ...row,
      total_orders: Number(row.total_orders) || 0,
      total_spent: Number(row.total_spent) || 0,
      average_ticket: Number(row.average_ticket) || 0,
    }));
    const totalOrders = customers.reduce((sum, customer) => sum + customer.total_orders, 0);
    const totalSales = customers.reduce((sum, customer) => sum + customer.total_spent, 0);

    return res.json({
      success: true,
      data: {
        summary: {
          registered_customers: customers.length,
          customers_with_purchases: customers.filter(customer => customer.total_orders > 0).length,
          repeat_customers: customers.filter(customer => customer.total_orders > 1).length,
          total_orders: totalOrders,
          total_sales: totalSales,
          average_ticket: totalOrders > 0 ? totalSales / totalOrders : 0,
        },
        customers,
        metadata: {
          invoice_source: useEinvoicing ? 'einvoicing' : 'pos',
          from,
          to,
          branch_id: branchScope.branchId,
        },
      },
    });
  } catch (error) {
    console.error('[Customer report] Error:', error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message || 'No se pudo cargar el reporte de clientes',
    });
  }
});

/**
 * GET /api/reports/products-stats
 */
router.get('/products-stats', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { periodo = 'month', startDate, endDate } = req.query;
    const reportParams = { periodo, startDate, endDate };
    const range = resolveReportRange(reportParams);
    const cacheContext = await getReportCache(req, 'products-stats', reportParams, range);
    if (cacheContext?.response) {
      return res.json(cacheContext.response);
    }

    const salesTotals = await getSalesTotals(schema, periodo, startDate, endDate);
    const { dateFilter, queryParams } = buildDateFilter(periodo, startDate, endDate, 'o');
    const params = queryParams.length > 0 ? [...queryParams] : [];

    const productsResult = await query(
      `SELECT
        COALESCE(SUM(oi.quantity), 0) as total_cantidad,
        COUNT(DISTINCT oi.product_id) as productos_distintos
       FROM "${schema}".pos_order_items oi
       INNER JOIN "${schema}".pos_orders o ON oi.order_id = o.id
       WHERE ${dateFilter} AND o.status = 'paid'`,
      params
    );

    const stats = {
      total_productos_vendidos: parseInt(productsResult.rows[0]?.total_cantidad) || 0,
      total_ventas: Math.round((parseFloat(salesTotals.total_ingresos) || 0) * 100) / 100,
      productos_distintos: parseInt(productsResult.rows[0]?.productos_distintos) || 0,
      ticket_promedio: Math.round((parseFloat(salesTotals.ticket_promedio) || 0) * 100) / 100
    };

    const response = {
      success: true,
      data: stats,
      metadata: { invoiceSource: 'pos', periodo }
    };
    await saveReportCache(req, 'products-stats', reportParams, range, cacheContext, response);
    res.json(response);
  } catch (err) {
    console.error('[ProductsStats] Error:', err);
    res.status(500).json({
      success: false,
      error: err.message,
      data: { total_productos_vendidos: 0, total_ventas: 0, productos_distintos: 0, ticket_promedio: 0 }
    });
  }
});

/**
 * GET /api/reports/products-sold
 */
router.get('/products-sold', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const {
      periodo = 'month',
      categoria = null,
      order_by = 'quantity',
      limit = 50,
      startDate = null,
      endDate = null
    } = req.query;
    const reportParams = { periodo, categoria, order_by, limit, startDate, endDate };
    const range = resolveReportRange(reportParams);
    const cacheContext = await getReportCache(req, 'products-sold', reportParams, range);
    if (cacheContext?.response) {
      return res.json(cacheContext.response);
    }

    const { dateFilter, queryParams } = buildDateFilter(periodo, startDate, endDate, 'o');

    let orderByClause = 'cantidad_vendida DESC';
    if (order_by === 'total') orderByClause = 'total_vendido DESC';
    else if (order_by === 'name') orderByClause = 'nombre_producto ASC';

    let params = queryParams.length > 0 ? [...queryParams] : [];
    let whereConditions = [dateFilter, `o.status = 'paid'`];

    if (categoria) {
      const catIdx = params.length + 1;
      whereConditions.push(`cat.id = $${catIdx}`);
      params.push(categoria);
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;
    const limitIdx = params.length + 1;

    const queryText = `
      SELECT
        p.id::text as id,
        COALESCE(p.code, p.sku, '') as sku,
        COALESCE(p.name, 'Producto sin nombre') as nombre_producto,
        COALESCE(SUM(oi.quantity), 0) as cantidad_vendida,
        COALESCE(SUM(oi.quantity * p.selling_price), 0) as total_vendido,
        COALESCE(cat.name, 'Sin categoria') as categoria,
        COUNT(DISTINCT o.id) as numero_transacciones
      FROM "${schema}".pos_order_items oi
      INNER JOIN "${schema}".pos_orders o ON oi.order_id = o.id
      INNER JOIN "${schema}".products p ON oi.product_id = p.id
      LEFT JOIN "${schema}".categories cat ON p.category_id = cat.id
      ${whereClause}
      GROUP BY p.id, p.code, p.sku, p.name, cat.name
      HAVING COALESCE(SUM(oi.quantity), 0) > 0
      ORDER BY ${orderByClause}
      LIMIT $${limitIdx}
    `;

    params.push(parseInt(limit) || 50);

    const result = await query(queryText, params);

    const formattedRows = result.rows.map(row => ({
      ...row,
      cantidad_vendida: parseInt(row.cantidad_vendida) || 0,
      total_vendido: parseFloat(row.total_vendido) || 0,
      numero_transacciones: parseInt(row.numero_transacciones) || 0
    }));

    const response = {
      success: true,
      data: formattedRows,
      metadata: {
        invoiceSource: 'pos',
        periodo,
        categoria: categoria || 'todas',
        order_by,
        limit: parseInt(limit),
        total_registros: formattedRows.length
      }
    };
    await saveReportCache(req, 'products-sold', reportParams, range, cacheContext, response);
    res.json(response);
  } catch (err) {
    console.error('[ProductsSold] Error:', err);
    res.status(500).json({ success: false, error: err.message, data: [] });
  }
});


// routes/reports.js - Endpoint /advanced completo y corregido

router.get('/advanced', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { from = null, to = null, groupBy = 'day' } = req.query;

    if (!from || !to) {
      return res.status(400).json({ error: 'from and to dates are required' });
    }
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const reportGroupBy = ['day', 'month', 'year'].includes(groupBy) ? groupBy : 'day';
    const params = {
      from,
      to,
      groupBy: reportGroupBy,
      fifoCostRevision: 2,
      branchId: branchScope.branchId,
      branchIds: branchScope.branchIds,
    };
    const range = { from, to };
    const cacheContext = await getReportCache(req, 'advanced', params, range);
    if (cacheContext?.response) {
      return res.json(cacheContext.response);
    }

    const TZ = 'America/Guayaquil';

    // ─── 1. DETERMINAR AGRUPACIÓN Y GENERAR FECHAS ──────────────────────
    let dateFormatLabel;
    const allDates = [];
    const [startYear, startMonth, startDay] = from.split('-').map(Number);
    const [endYear, endMonth, endDay] = to.split('-').map(Number);

    if (reportGroupBy === 'year') {
      dateFormatLabel = `TO_CHAR(DATE_TRUNC('year', o.created_at AT TIME ZONE '${TZ}'), 'YYYY')`;
      for (let year = startYear; year <= endYear; year += 1) {
        allDates.push(String(year));
      }
    } else if (reportGroupBy === 'month') {
      dateFormatLabel = `TO_CHAR(DATE_TRUNC('month', o.created_at AT TIME ZONE '${TZ}'), 'YYYY-MM')`;
      const month = new Date(Date.UTC(startYear, startMonth - 1, 1));
      const lastMonth = new Date(Date.UTC(endYear, endMonth - 1, 1));
      for (; month <= lastMonth; month.setUTCMonth(month.getUTCMonth() + 1)) {
        allDates.push(`${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, '0')}`);
      }
    } else {
      dateFormatLabel = `TO_CHAR(DATE(o.created_at AT TIME ZONE '${TZ}'), 'YYYY-MM-DD')`;
      const start = new Date(Date.UTC(startYear, startMonth - 1, startDay));
      const end = new Date(Date.UTC(endYear, endMonth - 1, endDay));
      for (
        let day = new Date(start);
        day <= end;
        day.setUTCDate(day.getUTCDate() + 1)
      ) {
        allDates.push(day.toISOString().slice(0, 10));
      }
    }

    // ─── 2. OBTENER VENTAS DEL PERÍODO ──────────────────────────────────
    const salesParams = [from, to];
    const salesBranchCondition = appendBranchCondition('o', branchScope, salesParams);
    const salesResult = await query(
      `
      SELECT 
        ${dateFormatLabel} as sale_date,
        o.id as order_id,
        o.total,
        o.subtotal,
        o.tax_amount as iva
      FROM "${schema}".pos_orders o
      WHERE o.status = 'paid'
        AND DATE(o.created_at AT TIME ZONE '${TZ}') >= $1::DATE
        AND DATE(o.created_at AT TIME ZONE '${TZ}') <= $2::DATE
        ${salesBranchCondition ? `AND ${salesBranchCondition}` : ''}
      ORDER BY sale_date ASC
      `,
      salesParams
    );

    console.log(`📊 Ventas encontradas: ${salesResult.rows.length}`);
    const costRows = await getOrderProductCosts(
      schema,
      salesResult.rows.map(sale => sale.order_id)
    );
    const orderCosts = summarizeOrderCosts(costRows);
    const unavailableCostRows = costRows.filter(row => !isOrderProductCostAvailable(row));
    const ordersWithInventoryCost = new Set(
      costRows
        .filter(isOrderProductCostAvailable)
        .map(row => String(row.order_id))
    );
    const unitsWithInventoryCost = costRows
      .filter(isOrderProductCostAvailable)
      .reduce((sum, row) => sum + (Number(row.quantity) || 0), 0);

    // ─── 3. OBTENER COSTO FIFO PARA CADA VENTA ──────────────────────────
    let totalVentas = 0;
    let totalCostoFIFO = 0;
    let totalCostAvailable = true;
    let totalIva = 0;
    let totalOrdenes = salesResult.rows.length;

    const dailyData = {};

    for (const sale of salesResult.rows) {
      const orderTotal = parseFloat(sale.total) || 0;
      const iva = parseFloat(sale.iva) || 0;
      const dateKey = sale.sale_date; // 'YYYY-MM' o 'YYYY-MM-DD'

      totalVentas += orderTotal;
      totalIva += iva;

      const orderCost = orderCosts.has(String(sale.order_id))
        ? orderCosts.get(String(sale.order_id))
        : null;
      if (orderCost == null) {
        totalCostAvailable = false;
      } else {
        totalCostoFIFO += orderCost;
      }

      // Acumular por fecha (mes o día)
      if (!dailyData[dateKey]) {
        dailyData[dateKey] = {
          sales: 0,
          cost: 0,
          profit: 0,
          cost_available: true,
          orders: 0,
          iva: 0
        };
      }
      dailyData[dateKey].sales += orderTotal;
      if (orderCost == null) {
        dailyData[dateKey].cost_available = false;
      } else if (dailyData[dateKey].cost_available) {
        dailyData[dateKey].cost += orderCost;
        dailyData[dateKey].profit += (orderTotal - orderCost);
      }
      dailyData[dateKey].orders += 1;
      dailyData[dateKey].iva += iva;
    }

    // ─── 4. OBTENER GASTOS OPERATIVOS ──────────────────────────────────
    const expenseDateFormat = reportGroupBy === 'year'
      ? `TO_CHAR(DATE_TRUNC('year', date), 'YYYY')`
      : reportGroupBy === 'month'
      ? `TO_CHAR(DATE_TRUNC('month', date), 'YYYY-MM')`
      : `TO_CHAR(date, 'YYYY-MM-DD')`;
    const expensesParams = [from, to];
    const expensesBranchCondition = appendBranchCondition('e', branchScope, expensesParams);
    const expensesResult = await query(
      `
      SELECT
        ${expenseDateFormat} as date,
        COALESCE(SUM(amount), 0) as total_expenses
      FROM "${schema}".expenses e
      WHERE date >= $1::DATE AND date <= $2::DATE
        ${expensesBranchCondition ? `AND ${expensesBranchCondition}` : ''}
      GROUP BY ${expenseDateFormat}
      ORDER BY date ASC
      `,
      expensesParams
    );

    // ─── 5. COMPLETAR DATOS POR FECHA ─────────────────────────────────────
    const expensesMap = {};
    expensesResult.rows.forEach(e => {
      expensesMap[e.date] = Number(e.total_expenses) || 0;
    });

    const completeSales = allDates.map((dateStr) => {
      const day = dailyData[dateStr];
      return {
        date: dateStr,
        total_sales: Number(day?.sales || 0),
        total_cost: day && !day.cost_available ? null : Number(day?.cost || 0),
        profit: day && !day.cost_available ? null : Number(day?.profit || 0),
        orders: Number(day?.orders || 0),
        iva: Number(day?.iva || 0),
      };
    });

    const completeExpenses = allDates.map((dateStr) => ({
      date: dateStr,
      total_expenses: expensesMap[dateStr] || 0,
    }));

    // ─── 6. CALCULAR TOTALES ────────────────────────────────────────────
    const totalGastos = completeExpenses.reduce((sum, e) => sum + e.total_expenses, 0);
    const profitTotals = totalCostAvailable ? calculateReportProfitTotals({
      sales: totalVentas,
      fifoCost: totalCostoFIFO,
      expenses: totalGastos,
    }) : null;
    const gananciaBruta = profitTotals?.grossProfit ?? null;
    const gananciaNeta = profitTotals?.netProfit ?? null;
    const margen = totalVentas > 0 && gananciaNeta != null ? (gananciaNeta / totalVentas) * 100 : null;
    const margenBruto = totalVentas > 0 && gananciaBruta != null ? (gananciaBruta / totalVentas) * 100 : null;

    // ─── 7. OBTENER DETALLE DE LOTES USADOS (opcional) ──────────────────
    const lotsParams = [from, to];
    const lotsBranchCondition = appendBranchCondition('o', branchScope, lotsParams);
    const lotsUsed = await query(
      `
      SELECT 
        COUNT(DISTINCT im.reference_id) as orders_with_fifo,
        COUNT(DISTINCT fl.id) as lots_used,
        SUM(ABS(im.quantity)) as total_lots_quantity
      FROM "${schema}".inventory_movements im
      INNER JOIN "${schema}".pos_orders o
        ON o.id::text = im.reference_id::text
       AND o.status = 'paid'
      INNER JOIN "${schema}".fifo_lots fl ON fl.product_id = im.product_id
      WHERE im.type IN ('sale', 'venta')
        AND im.applied = true
        AND DATE(o.created_at AT TIME ZONE '${TZ}') >= $1::DATE
        AND DATE(o.created_at AT TIME ZONE '${TZ}') <= $2::DATE
        ${lotsBranchCondition ? `AND ${lotsBranchCondition}` : ''}
      `,
      lotsParams
    );

    // ─── 8. RESPONDER ────────────────────────────────────────────────────
    const response = {
      success: true,
      sales: completeSales,
      expenses: completeExpenses,
      totals: {
        total_ventas: parseFloat(totalVentas.toFixed(2)),
        total_costo_fifo: totalCostAvailable ? parseFloat(totalCostoFIFO.toFixed(2)) : null,
        ganancia_bruta: gananciaBruta == null ? null : parseFloat(gananciaBruta.toFixed(2)),
        total_gastos: parseFloat(totalGastos.toFixed(2)),
        ganancia_neta: gananciaNeta == null ? null : parseFloat(gananciaNeta.toFixed(2)),
        margen: margen == null ? null : parseFloat(margen.toFixed(2)),
        margen_bruto: margenBruto == null ? null : parseFloat(margenBruto.toFixed(2)),
        total_iva: parseFloat(totalIva.toFixed(2)),
        total_ordenes: totalOrdenes,
      },
      fifo_metrics: {
        orders_with_fifo: ordersWithInventoryCost.size,
        lots_used: parseInt(lotsUsed.rows[0]?.lots_used || 0),
        total_lots_quantity: unitsWithInventoryCost,
      },
      fifo_cost_status: totalCostAvailable ? 'available' : 'cost_unavailable',
      cost_unavailable: unavailableCostRows.map(row => ({
        order_id: row.order_id,
        product_id: row.product_id,
        reason: row.reason || 'FIFO cost is unavailable.'
      })),
      metadata: {
        invoiceSource: 'pos',
        dateRange: { from, to },
        groupBy: reportGroupBy,
        branchId: branchScope.branchId,
        branchIds: branchScope.branchIds,
        totalDays: allDates.length,
        totalOrders: totalOrdenes,
      },
    };
    await saveReportCache(req, 'advanced', params, range, cacheContext, response);
    res.json(response);

  } catch (err) {
    console.error('[Advanced] Error:', err);
    res.status(err.status || 500).json({
      success: false,
      error: err.message,
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined,
    });
  }
});

/**
 * GET /api/reports/profit-detail
 * Obtiene detalle de ganancias por producto con FIFO
 */
router.get('/profit-detail', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    // ✅ Aceptamos category (opcional)
    const { from = null, to = null, category = null } = req.query;

    if (!from || !to) {
      return res.status(400).json({ error: 'from and to dates are required' });
    }
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const params = {
      from,
      to,
      category,
      fifoCostRevision: 2,
      branchId: branchScope.branchId,
      branchIds: branchScope.branchIds,
    };
    const range = { from, to };
    const cacheContext = await getReportCache(req, 'profit-detail', params, range);
    if (cacheContext?.response) {
      return res.json(cacheContext.response);
    }

    const TZ = 'America/Guayaquil';

    // ─── 1. OBTENER ÓRDENES PAGADAS ──────────────────────────────
    const ordersParams = [from, to];
    const ordersBranchCondition = appendBranchCondition('o', branchScope, ordersParams);
    const ordersResult = await query(
      `
      SELECT 
        o.id as order_id,
        o.order_number,
        o.total as order_total,
        o.created_at
      FROM "${schema}".pos_orders o
      WHERE o.status = 'paid'
        AND DATE(o.created_at AT TIME ZONE '${TZ}') >= $1::DATE
        AND DATE(o.created_at AT TIME ZONE '${TZ}') <= $2::DATE
        ${ordersBranchCondition ? `AND ${ordersBranchCondition}` : ''}
      ORDER BY o.created_at ASC
      `,
      ordersParams
    );

    if (ordersResult.rows.length === 0) {
      const response = {
        success: true,
        data: {
          summary: {
            total_ventas: 0,
            total_costo: 0,
            total_ganancia: 0,
            cost_available: true,
            cost_unavailable: [],
            total_ordenes: 0,
            margen_promedio: 0
          },
          products: [],
          orders: [],
          lots_used: []
        }
      };
      await saveReportCache(req, 'profit-detail', params, range, cacheContext, response);
      return res.json(response);
    }

    const orderIds = ordersResult.rows.map(o => o.order_id);
    const orderProductCosts = await getOrderProductCosts(schema, orderIds);
    const includedProductIds = new Set();

    // ─── 2. OBTENER ITEMS CON CATEGORÍA Y BARCODE ────────────────
    // ✅ JOIN con products y categories para obtener barcode y category_name
    // ✅ Filtro por category (si se envía)
    const itemsResult = await query(
      `
      SELECT 
        oi.order_id,
        oi.product_id,
        oi.product_name,
        oi.quantity,
        oi.unit_price,
        oi.line_total,
        o.order_number,
        p.barcode,
        p.category_id,
        c.name as category_name
      FROM "${schema}".pos_order_items oi
      INNER JOIN "${schema}".pos_orders o ON o.id = oi.order_id
      INNER JOIN "${schema}".products p ON p.id = oi.product_id
      LEFT JOIN "${schema}".categories c ON c.id = p.category_id
      WHERE oi.order_id = ANY($1::uuid[])
        AND (($2::integer IS NULL) OR p.category_id = $2::integer)
      `,
      [orderIds, category]
    );
    for (const item of itemsResult.rows) {
      includedProductIds.add(String(item.product_id));
    }

    // ─── 3. OBTENER COSTO FIFO ──────────────────────────────────
    // ─── 4. OBTENER DETALLE DE LOTES ────────────────────────────
    const lotsUsedResult = await query(
      `
      SELECT 
        fl.id as lot_id,
        fl.product_id,
        fl.unit_cost,
        fl.purchase_date,
        fl.quantity as lot_quantity,
        fl.remaining_quantity,
        im.reference_id as order_id,
        im.quantity as quantity_used
      FROM "${schema}".fifo_lots fl
      INNER JOIN "${schema}".inventory_movements im 
        ON im.product_id = fl.product_id 
        AND im.type IN ('sale', 'venta')
        AND im.reference_id::text = ANY($1::text[])
      WHERE fl.is_active = false 
        OR fl.remaining_quantity < fl.quantity
      ORDER BY fl.purchase_date ASC
      `,
      [orderIds]
    );

    // ─── 5. CALCULAR GANANCIA POR PRODUCTO ──────────────────────
    const productMap = new Map();
    let totalVentas = 0, totalCosto = 0, totalGanancia = 0;

    for (const item of itemsResult.rows) {
      const productId = item.product_id;
      if (!productMap.has(productId)) {
        productMap.set(productId, {
          product_id: productId,
          product_name: item.product_name || 'Producto',
          barcode: item.barcode || '',
          category_name: item.category_name || 'Sin categoría',
          category_id: item.category_id,
          total_quantity: 0,
          total_ventas: 0,
          total_costo: 0,
          total_ganancia: 0,
          cost_available: true,
          cost_unavailable: [],
          precio_promedio: 0,
          costo_promedio: 0,
          orders: []
        });
      }
      const product = productMap.get(productId);
      product.total_quantity += parseInt(item.quantity) || 0;
      product.total_ventas += parseFloat(item.line_total) || 0;
      product.orders.push(item.order_id);
    }

    // Asignar costos FIFO
    for (const movement of orderProductCosts) {
      const productId = String(movement.product_id);
      if (!includedProductIds.has(productId)) continue;
      if (productMap.has(productId)) {
        const product = productMap.get(productId);
        if (!isOrderProductCostAvailable(movement)) {
          product.cost_available = false;
          product.cost_unavailable.push(movement.reason || 'FIFO cost is unavailable.');
        } else {
          product.total_costo += Number(movement.total_cost);
          product.total_ganancia = product.total_ventas - product.total_costo;
        }
      }
    }

    // Construir array de productos
    const products = [];
    let allProductCostsAvailable = true;
    for (const [, product] of productMap) {
      const ventas = product.total_ventas;
      const costo = product.total_costo;
      const costAvailable = product.cost_available;
      const ganancia = costAvailable ? ventas - costo : null;
      totalVentas += ventas;
      totalCosto += costo;
      if (costAvailable) totalGanancia += ganancia;
      else allProductCostsAvailable = false;
      products.push({
        ...product,
        total_ventas: parseFloat(ventas.toFixed(2)),
        total_costo: costAvailable ? parseFloat(costo.toFixed(2)) : null,
        total_ganancia: ganancia == null ? null : parseFloat(ganancia.toFixed(2)),
        precio_promedio: product.total_quantity > 0 ? parseFloat((ventas / product.total_quantity).toFixed(2)) : 0,
        costo_promedio: !costAvailable
          ? null
          : product.total_quantity > 0
            ? parseFloat((costo / product.total_quantity).toFixed(2))
            : 0,
        margen: ganancia == null
          ? null
          : ventas > 0
            ? parseFloat(((ganancia / ventas) * 100).toFixed(2))
            : 0
      });
    }

    products.sort((a, b) => {
      if (a.total_ganancia == null) return b.total_ganancia == null ? 0 : 1;
      if (b.total_ganancia == null) return -1;
      return b.total_ganancia - a.total_ganancia;
    });

    const margenTotal = allProductCostsAvailable && totalVentas > 0
      ? (totalGanancia / totalVentas) * 100
      : null;

    // ─── 6. RESPONDER ────────────────────────────────────────────────────
    const response = {
      success: true,
      data: {
        summary: {
          total_ventas: parseFloat(totalVentas.toFixed(2)),
          total_costo: allProductCostsAvailable ? parseFloat(totalCosto.toFixed(2)) : null,
          total_ganancia: allProductCostsAvailable ? parseFloat(totalGanancia.toFixed(2)) : null,
          total_ordenes: ordersResult.rows.length,
          margen_promedio: margenTotal == null ? null : parseFloat(margenTotal.toFixed(2)),
          cost_status: allProductCostsAvailable ? 'available' : 'cost_unavailable'
        },
        products,
        orders: ordersResult.rows.map(o => ({
          ...o,
          order_total: parseFloat((Number(o.order_total) || 0).toFixed(2))
        })),
        lots_used: lotsUsedResult.rows.map(l => ({
          ...l,
          unit_cost: l.unit_cost == null ? null : Number(l.unit_cost),
          quantity_used: parseInt(l.quantity_used) || 0
        }))
      }
    };
    await saveReportCache(req, 'profit-detail', params, range, cacheContext, response);
    res.json(response);

  } catch (err) {
    console.error('[ProfitDetail] Error:', err);
    res.status(err.status || 500).json({
      success: false,
      error: err.message,
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  }
});

/**
 * GET /api/reports/collaborators
 * Reporte de ventas + rentabilidad por colaborador.
 *
 * Query params:
 *   from             (YYYY-MM-DD) requerido
 *   to               (YYYY-MM-DD) requerido
 *   collaborator_id  (UUID)       opcional
 */
router.get('/collaborators', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { from, to, collaborator_id } = req.query;
    if (!from || !to) {
      return res.status(400).json({ error: 'Parámetros "from" y "to" son obligatorios (YYYY-MM-DD)' });
    }

    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const TZ = 'America/Guayaquil';

    // ── 1. Colaboradores con totales + costo FIFO + ganancia ──
    const collabParams = [from, to];
    const collabBranchCondition = appendBranchCondition('po', branchScope, collabParams);
    let collabWhere = collabBranchCondition ? `AND ${collabBranchCondition}` : '';
    if (collaborator_id) {
      collabParams.push(collaborator_id);
      collabWhere += ` AND e.id = $${collabParams.length}`;
    }

    // 1a) Ventas por colaborador
    const salesRes = await query(`
      SELECT
        e.id                                            AS collaborator_id,
        e.full_name,
        e.email,
        e.position,
        COUNT(DISTINCT oc.order_id)::int                AS orders,
        COALESCE(SUM(po.total), 0)::numeric             AS total_sales,
        COALESCE(SUM(po.subtotal), 0)::numeric          AS total_subtotal,
        COALESCE(SUM(po.tax_amount), 0)::numeric        AS total_iva,
        COALESCE(SUM(po.discount_amount), 0)::numeric   AS total_discounts,
        MIN(po.created_at)                              AS first_sale,
        MAX(po.created_at)                              AS last_sale
      FROM "${schema}".order_collaborators oc
      JOIN "${schema}".employees   e  ON e.id  = oc.collaborator_id
      JOIN "${schema}".pos_orders po ON po.id = oc.order_id
      WHERE po.created_at::date BETWEEN $1 AND $2
        AND po.status = 'paid'
        ${collabWhere}
      GROUP BY e.id, e.full_name, e.email, e.position
      ORDER BY total_sales DESC
    `, collabParams);

    // 1b) Costo FIFO por colaborador (una sola query para todos)
    //     Se toma de inventory_movements con reference_id = order_id
    //     y se asocia al colaborador vía order_collaborators
    const costParams = [from, to];
    const costBranchCondition = appendBranchCondition('po', branchScope, costParams);
    let costWhere = costBranchCondition ? `AND ${costBranchCondition}` : '';
    if (collaborator_id) {
      costParams.push(collaborator_id);
      costWhere += ` AND oc.collaborator_id = $${costParams.length}`;
    }

    const collaboratorOrders = await query(`
      SELECT DISTINCT oc.collaborator_id, po.id AS order_id
      FROM "${schema}".order_collaborators oc
      JOIN "${schema}".pos_orders po ON po.id = oc.order_id
      WHERE po.created_at::date BETWEEN $1 AND $2
        AND po.status = 'paid'
        ${costWhere}
    `, costParams);
    const collaboratorOrderIds = [...new Set(
      collaboratorOrders.rows.map(row => String(row.order_id))
    )];
    const collaboratorOrderCosts = await getOrderProductCosts(schema, collaboratorOrderIds);
    const costByOrder = new Map();
    for (const row of collaboratorOrderCosts) {
      const orderId = String(row.order_id);
      const current = costByOrder.get(orderId) || {
        total_cost: 0,
        items_sold: 0,
        cost_available: true,
        cost_unavailable: []
      };
      if (!isOrderProductCostAvailable(row)) {
        current.cost_available = false;
        current.cost_unavailable.push(row.reason || 'FIFO cost is unavailable.');
      } else if (current.cost_available) {
        current.total_cost += Number(row.total_cost);
      }
      current.items_sold += Number(row.quantity) || 0;
      costByOrder.set(orderId, current);
    }
    const costMap = new Map();
    for (const relation of collaboratorOrders.rows) {
      const collaboratorId = relation.collaborator_id;
      const orderCost = costByOrder.get(String(relation.order_id)) || {
        total_cost: 0,
        items_sold: 0,
        cost_available: false,
        cost_unavailable: ['No linked FIFO inventory movement cost was found.']
      };
      const current = costMap.get(collaboratorId) || {
        total_cost: 0,
        items_sold: 0,
        cost_available: true,
        cost_unavailable: []
      };
      if (!orderCost.cost_available) {
        current.cost_available = false;
        current.cost_unavailable.push(...orderCost.cost_unavailable);
      } else if (current.cost_available) {
        current.total_cost += orderCost.total_cost;
      }
      current.items_sold += orderCost.items_sold;
      costMap.set(collaboratorId, current);
    }

    // ── Timeline diaria ──
    // 1) Traer órdenes pagadas del período (opcionalmente filtradas por colaborador)
    const timelineOrdersParams = [from, to];
    const timelineBranchCondition = appendBranchCondition('po', branchScope, timelineOrdersParams);
    let timelineCollabFilter = timelineBranchCondition
      ? `AND ${timelineBranchCondition}`
      : '';
    if (collaborator_id) {
      timelineOrdersParams.push(collaborator_id);
      timelineCollabFilter += ` AND po.id IN (
        SELECT order_id FROM "${schema}".order_collaborators
        WHERE collaborator_id = $${timelineOrdersParams.length}
      )`;
    }

    const timelineOrdersRes = await query(`
      SELECT
        po.id AS order_id,
        po.created_at::date AS date,
        po.total,
        po.tax_amount,
        po.discount_amount,
        (SELECT collaborator_id FROM "${schema}".order_collaborators oc WHERE oc.order_id = po.id LIMIT 1) AS first_collaborator
      FROM "${schema}".pos_orders po
      WHERE po.created_at::date BETWEEN $1 AND $2
        AND po.status = 'paid'
        ${timelineCollabFilter}
      ORDER BY po.created_at ASC
    `, timelineOrdersParams);

    const timelineCostRows = await getOrderProductCosts(
      schema,
      timelineOrdersRes.rows.map(order => order.order_id)
    );
    const timelineOrderCosts = summarizeOrderCosts(timelineCostRows);

    // 2) Agregar el costo FIFO ya asociado a cada orden.
    const dailyMap = {};
    for (const o of timelineOrdersRes.rows) {
      const dateKey = (typeof o.date === 'string') ? o.date.slice(0, 10) : String(o.date);
      if (!dailyMap[dateKey]) {
        dailyMap[dateKey] = {
          date: dateKey,
          orders: 0,
          total_sales: 0,
          total_cost: 0,
          total_profit: 0,
          cost_available: true,
          collaboratorsSet: new Set(),
        };
      }
      const orderCost = timelineOrderCosts.has(String(o.order_id))
        ? timelineOrderCosts.get(String(o.order_id))
        : null;
      const orderSales = Number(o.total) || 0;

      dailyMap[dateKey].orders += 1;
      dailyMap[dateKey].total_sales += orderSales;
      if (orderCost == null) {
        dailyMap[dateKey].cost_available = false;
      } else if (dailyMap[dateKey].cost_available) {
        dailyMap[dateKey].total_cost += orderCost;
        dailyMap[dateKey].total_profit += (orderSales - orderCost);
      }
      if (o.first_collaborator) dailyMap[dateKey].collaboratorsSet.add(o.first_collaborator);
    }

    const timeline = Object.values(dailyMap).map((d) => {
      const margen = d.total_sales > 0 ? (d.total_profit / d.total_sales) * 100 : 0;
      return {
        date: d.date,
        orders: d.orders,
        total_sales: Number(d.total_sales.toFixed(2)),
        total_cost: d.cost_available ? Number(d.total_cost.toFixed(2)) : null,
        total_profit: d.cost_available ? Number(d.total_profit.toFixed(2)) : null,
        margin: d.cost_available ? Number(margen.toFixed(2)) : null,
        cost_status: d.cost_available ? 'available' : 'cost_unavailable',
        distinct_collaborators: d.collaboratorsSet.size,
        ticket_promedio: d.orders > 0 ? Number((d.total_sales / d.orders).toFixed(2)) : 0,
      };
    });

    // ── 3. Armar colaboradores con costo y ganancia ──
    const collaborators = salesRes.rows.map((r) => {
      const costoInfo = costMap.get(r.collaborator_id) || {
        total_cost: null,
        items_sold: 0,
        cost_available: false,
        cost_unavailable: ['No linked FIFO inventory movement cost was found.']
      };
      const ventas = Number(r.total_sales) || 0;
      const costAvailable = costoInfo.cost_available !== false;
      const costo = costAvailable ? costoInfo.total_cost : null;
      const ganancia = costAvailable ? ventas - costo : null;
      const margen = costAvailable && ventas > 0 ? (ganancia / ventas) * 100 : null;

      return {
        collaborator_id: r.collaborator_id,
        full_name: r.full_name || '',
        first_name: (r.full_name || '').split(' ')[0] || '',
        last_name: (r.full_name || '').split(' ').slice(1).join(' ') || '',
        email: r.email || '',
        position: r.position || '',
        orders: Number(r.orders) || 0,
        items_sold: costoInfo.items_sold,
        total_sales: ventas,
        total_cost: costo,
        total_profit: ganancia,
        margin: margen,
        cost_status: costAvailable ? 'available' : 'cost_unavailable',
        cost_unavailable: costoInfo.cost_unavailable || [],
        ticket_promedio: Number(r.orders) > 0 ? ventas / Number(r.orders) : 0,
        total_iva: Number(r.total_iva) || 0,
        total_discounts: Number(r.total_discounts) || 0,
        first_sale: r.first_sale,
        last_sale: r.last_sale,
      };
    });

    // ── 4. Totales generales ──
    const totalVentas = collaborators.reduce((s, c) => s + c.total_sales, 0);
    const allCollaboratorCostsAvailable = collaborators.every(
      collaborator => collaborator.cost_status === 'available'
    );
    const totalCosto = allCollaboratorCostsAvailable
      ? collaborators.reduce((s, c) => s + c.total_cost, 0)
      : null;
    const totalGanancia = allCollaboratorCostsAvailable ? totalVentas - totalCosto : null;
    const margen = allCollaboratorCostsAvailable && totalVentas > 0
      ? (totalGanancia / totalVentas) * 100
      : null;
    const totalOrdenes = collaborators.reduce((s, c) => s + c.orders, 0);
    const totalItems = collaborators.reduce((s, c) => s + c.items_sold, 0);
    const topColaborador = collaborators[0]?.full_name || '—';

    return res.json({
      totals: {
        total_ventas: totalVentas,
        total_costo: totalCosto,
        total_ganancia: totalGanancia,
        margen: margen,
        total_ordenes: totalOrdenes,
        total_colaboradores: collaborators.length,
        total_items: totalItems,
        ticket_promedio: totalOrdenes > 0 ? totalVentas / totalOrdenes : 0,
        top_colaborador: topColaborador,
      },
      collaborators,
      timeline,
    });

  } catch (err) {
    console.error('Error en GET /reports/collaborators:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

async function loadCashRegisterReportSessions(schema, user, from, to, requestedBranchId) {
  const branchScope = await resolveBranchScope(schema, user, requestedBranchId);
  const params = [from, to];
  const conditions = [
    `(crs.opened_at AT TIME ZONE 'America/Guayaquil')::date BETWEEN $1::date AND $2::date`,
  ];
  const branchCondition = appendBranchCondition('crs', branchScope, params);
  if (branchCondition) conditions.push(branchCondition);

  const { rows } = await query(
    `SELECT
       crs.id AS session_id,
       crs.branch_id,
       b.code AS branch_code,
       b.name AS branch_name,
       crs.emission_point_id,
       ep.code AS emission_point_code,
       ep.description AS emission_point_name,
       crs.opened_by AS cashier_id,
       COALESCE(
         u_public.first_name || ' ' || u_public.last_name,
         u_public.email,
         u_schema.first_name || ' ' || u_schema.last_name,
         u_schema.email,
         crs.opened_by::text
       ) AS cashier_name,
       (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date AS work_date,
       crs.status,
       crs.opened_at,
       crs.closed_at,
       crs.opening_amount,
       crs.closing_amount,
       closing.id AS closing_id,
       closing.cash_counted,
       closing.cash_system,
       closing.diff_cash,
       closing.transfer_counted,
       closing.transfer_system,
       closing.diff_transfer,
       closing.card_counted,
       closing.card_system,
       closing.diff_card,
       closing.orders_system,
       closing.total_counted,
       closing.total_system,
       closing.diff_total,
       COALESCE(payments.sales_total, 0)::numeric AS sales_total,
       COALESCE(payments.order_count, 0)::int AS order_count,
       COALESCE(payments.cash_sales, 0)::numeric AS cash_sales,
       COALESCE(payments.transfer_sales, 0)::numeric AS transfer_sales,
       COALESCE(payments.card_sales, 0)::numeric AS card_sales,
       COALESCE(payments.other_sales, 0)::numeric AS other_sales
     FROM "${schema}".cash_register_sessions crs
     JOIN "${schema}".branches b ON b.id = crs.branch_id
     JOIN "${schema}".emission_points ep
       ON ep.id = crs.emission_point_id
      AND ep.branch_id = crs.branch_id
     LEFT JOIN public.users u_public ON u_public.id = crs.opened_by
     LEFT JOIN "${schema}".users u_schema
       ON u_schema.id::text = crs.opened_by::text
     LEFT JOIN LATERAL (
       SELECT c.*
       FROM "${schema}".cash_register_closing c
       LEFT JOIN "${schema}".cash_register_journal_participants jp
         ON jp.closing_id = c.id
        AND jp.emission_point_id = c.emission_point_id
       WHERE c.session_id = crs.id
          OR (
            c.session_id IS NULL
            AND (
              jp.session_id = crs.id
              OR (
                jp.session_id IS NULL
                AND c.branch_id = crs.branch_id
                AND c.emission_point_id = crs.emission_point_id
                AND c.closing_date =
                  (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date
              )
            )
          )
       ORDER BY CASE WHEN c.session_id = crs.id THEN 0
                     WHEN jp.session_id = crs.id THEN 1 ELSE 2 END,
                c.created_at DESC
       LIMIT 1
     ) closing ON TRUE
     LEFT JOIN LATERAL (
       SELECT
         SUM(p.amount) AS sales_total,
         COUNT(DISTINCT p.order_id) AS order_count,
         SUM(p.amount) FILTER (
           WHERE LOWER(COALESCE(p.payment_method, '')) IN ('cash', 'efectivo', '')
         ) AS cash_sales,
         SUM(p.amount) FILTER (
           WHERE LOWER(COALESCE(p.payment_method, '')) IN (
             'transfer', 'transferencia', 'banco', 'banca',
             'transferencia bancaria', 'transferencia electronica'
           )
         ) AS transfer_sales,
         SUM(p.amount) FILTER (
           WHERE LOWER(COALESCE(p.payment_method, '')) IN (
             'card', 'tarjeta', 'credit', 'debit', 'credito', 'debito',
             'tarjeta de credito', 'tarjeta de debito'
           )
         ) AS card_sales,
         SUM(p.amount) FILTER (
           WHERE LOWER(COALESCE(p.payment_method, '')) NOT IN (
             'cash', 'efectivo', '', 'transfer', 'transferencia', 'banco',
             'banca', 'transferencia bancaria', 'transferencia electronica',
             'card', 'tarjeta', 'credit', 'debit', 'credito', 'debito',
             'tarjeta de credito', 'tarjeta de debito'
           )
         ) AS other_sales
       FROM "${schema}".pos_payments p
       JOIN "${schema}".pos_orders o ON o.id = p.order_id
       WHERE p.status = 'completed'
         AND o.status <> 'draft'
         AND o.branch_id = crs.branch_id
         AND o.emission_point_id = crs.emission_point_id
         AND (
           p.session_id = crs.id
           OR (
             p.session_id IS NULL
             AND p.paid_at >= crs.opened_at
             AND p.paid_at <= COALESCE(crs.closed_at, NOW())
           )
         )
     ) payments ON TRUE
     WHERE ${conditions.join(' AND ')}
     ORDER BY work_date DESC, b.name, crs.opened_at`,
    params
  );
  return rows;
}

function toReportNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function addSessionTotals(target, session) {
  target.sales_total += toReportNumber(session.sales_total);
  target.order_count += toReportNumber(session.order_count);
  target.cash_sales += toReportNumber(session.cash_sales);
  target.transfer_sales += toReportNumber(session.transfer_sales);
  target.card_sales += toReportNumber(session.card_sales);
  target.other_sales += toReportNumber(session.other_sales);

  if (session.closing_id) {
    target.cash_counted += toReportNumber(session.cash_counted);
    target.cash_system += toReportNumber(session.cash_system);
    target.diff_cash += toReportNumber(session.diff_cash);
    target.transfer_counted += toReportNumber(session.transfer_counted);
    target.transfer_system += toReportNumber(session.transfer_system);
    target.diff_transfer += toReportNumber(session.diff_transfer);
    target.card_counted += toReportNumber(session.card_counted);
    target.card_system += toReportNumber(session.card_system);
    target.diff_card += toReportNumber(session.diff_card);
    target.total_counted += toReportNumber(session.total_counted);
    target.total_system += toReportNumber(session.total_system);
    target.diff_total += toReportNumber(session.diff_total);
  }
}

function createCashRegisterReportTotals() {
  return {
    sales_total: 0,
    order_count: 0,
    cash_sales: 0,
    transfer_sales: 0,
    card_sales: 0,
    other_sales: 0,
    cash_counted: 0,
    cash_system: 0,
    diff_cash: 0,
    transfer_counted: 0,
    transfer_system: 0,
    diff_transfer: 0,
    card_counted: 0,
    card_system: 0,
    diff_card: 0,
    total_counted: 0,
    total_system: 0,
    diff_total: 0,
  };
}

router.get('/shifts', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { from, to } = req.query;
    if (!isValidReportDate(from) || !isValidReportDate(to) || from > to) {
      return res.status(400).json({ error: 'El rango de fechas es inválido' });
    }

    const sessions = await loadCashRegisterReportSessions(
      schema,
      req.user,
      from,
      to,
      req.query.branch_id ?? req.query.branchId
    );
    const shiftsByKey = new Map();

    for (const session of sessions) {
      const workDate = String(session.work_date).slice(0, 10);
      const key = `${workDate}:${session.branch_id}`;
      if (!shiftsByKey.has(key)) {
        shiftsByKey.set(key, {
          id: key,
          work_date: workDate,
          branch_id: session.branch_id,
          branch_name: session.branch_name,
          session_count: 0,
          closed_sessions: 0,
          open_sessions: 0,
          ...createCashRegisterReportTotals(),
          sessions: [],
        });
      }

      const shift = shiftsByKey.get(key);
      const isClosed = session.status === 'closed' && Boolean(session.closing_id);
      shift.session_count += 1;
      if (isClosed) shift.closed_sessions += 1;
      else shift.open_sessions += 1;
      addSessionTotals(shift, session);
      shift.sessions.push({
        session_id: session.session_id,
        emission_point_code: session.emission_point_code,
        emission_point_name: session.emission_point_name,
        cashier_name: session.cashier_name,
        opened_at: session.opened_at,
        closed_at: session.closed_at,
        status: isClosed ? 'closed' : 'open',
        closing_id: session.closing_id,
        opening_amount: toReportNumber(session.opening_amount),
        closing_amount: session.closing_amount == null
          ? null
          : toReportNumber(session.closing_amount),
        cash_counted: session.cash_counted == null
          ? null
          : toReportNumber(session.cash_counted),
        sales_total: toReportNumber(session.sales_total),
        order_count: toReportNumber(session.order_count),
        diff_total: toReportNumber(session.diff_total),
      });
    }

    const shifts = [...shiftsByKey.values()]
      .map(shift => ({
        ...shift,
        average_ticket: shift.order_count > 0
          ? shift.sales_total / shift.order_count
          : 0,
        is_complete: shift.open_sessions === 0,
      }))
      .sort((a, b) => b.work_date.localeCompare(a.work_date)
        || a.branch_name.localeCompare(b.branch_name));

    return res.json({
      success: true,
      data: {
        shifts,
        summary: {
          total_shifts: shifts.length,
          completed_shifts: shifts.filter(shift => shift.is_complete).length,
          open_sessions: shifts.reduce((sum, shift) => sum + shift.open_sessions, 0),
          total_sales: shifts.reduce((sum, shift) => sum + shift.sales_total, 0),
          total_orders: shifts.reduce((sum, shift) => sum + shift.order_count, 0),
        },
      },
    });
  } catch (error) {
    console.error('Error en GET /reports/shifts:', error);
    return res.status(error.status || 500).json({ error: error.message });
  }
});

router.get('/cashiers', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { from, to } = req.query;
    if (!isValidReportDate(from) || !isValidReportDate(to) || from > to) {
      return res.status(400).json({ error: 'El rango de fechas es inválido' });
    }

    const sessions = await loadCashRegisterReportSessions(
      schema,
      req.user,
      from,
      to,
      req.query.branch_id ?? req.query.branchId
    );
    const cashiersByKey = new Map();

    for (const session of sessions) {
      const workDate = String(session.work_date).slice(0, 10);
      const key = `${workDate}:${session.branch_id}:${session.cashier_id}`;
      if (!cashiersByKey.has(key)) {
        cashiersByKey.set(key, {
          id: key,
          work_date: workDate,
          branch_id: session.branch_id,
          branch_name: session.branch_name,
          cashier_id: session.cashier_id,
          cashier_name: session.cashier_name,
          session_count: 0,
          closed_sessions: 0,
          open_sessions: 0,
          ...createCashRegisterReportTotals(),
        });
      }

      const cashier = cashiersByKey.get(key);
      const isClosed = session.status === 'closed' && Boolean(session.closing_id);
      cashier.session_count += 1;
      if (isClosed) cashier.closed_sessions += 1;
      else cashier.open_sessions += 1;
      addSessionTotals(cashier, session);
    }

    const sortedCashiers = [...cashiersByKey.values()]
      .map(cashier => ({
        ...cashier,
        average_ticket: cashier.order_count > 0
          ? cashier.sales_total / cashier.order_count
          : 0,
      }))
      .sort((a, b) => a.work_date.localeCompare(b.work_date)
        || a.branch_name.localeCompare(b.branch_name)
        || b.sales_total - a.sales_total
        || a.cashier_name.localeCompare(b.cashier_name));
    const rankByShift = new Map();
    const cashiers = sortedCashiers.map(cashier => {
      const shiftKey = `${cashier.work_date}:${cashier.branch_id}`;
      const rank = (rankByShift.get(shiftKey) || 0) + 1;
      rankByShift.set(shiftKey, rank);
      return { ...cashier, rank };
    });

    return res.json({
      success: true,
      data: {
        cashiers,
        summary: {
          total_cashiers: cashiers.length,
          total_sessions: cashiers.reduce((sum, cashier) => sum + cashier.session_count, 0),
          total_sales: cashiers.reduce((sum, cashier) => sum + cashier.sales_total, 0),
          total_orders: cashiers.reduce((sum, cashier) => sum + cashier.order_count, 0),
          open_sessions: cashiers.reduce((sum, cashier) => sum + cashier.open_sessions, 0),
        },
      },
    });
  } catch (error) {
    console.error('Error en GET /reports/cashiers:', error);
    return res.status(error.status || 500).json({ error: error.message });
  }
});

export default router;
