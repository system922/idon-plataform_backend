// ========== backend/routes/admin/businesses.js ==========
import express from 'express';
import { query } from '../../config/database.js';
import { successResponse, errorResponse } from '../../utils/response.js';
import logger from '../../utils/logger.js';

const router = express.Router();

// ─── GET /api/admin/businesses/stats ──────────────────────────
router.get('/stats', async (req, res, next) => {
  try {
    logger.info('[BUSINESS-STATS] Obteniendo estadísticas de negocios');

    // 1. Obtener todos los negocios con información básica
    const businessesResult = await query(`
      SELECT 
        b.id,
        b.name,
        b.slug,
        b.schema_name,
        b.is_active,
        b.is_verified,
        b.created_at,
        b.updated_at,
        bt.name AS business_type,
        COALESCE(bo.email, u.email) AS client_email,
        COALESCE(bo.first_name, u.first_name) AS client_first_name,
        COALESCE(bo.last_name, u.last_name) AS client_last_name,
        bo.id AS owner_id,
        COALESCE(s.status, 'no_subscription') AS subscription_status,
        s.activated_at AS subscription_activated_at,
        s.next_billing_at,
        s.suspended_at,
        (SELECT COUNT(*) FROM public.business_users WHERE business_id = b.id) AS total_users,
        (SELECT COUNT(*) FROM public.business_users WHERE business_id = b.id AND is_active = TRUE) AS active_users
      FROM public.businesses b
      LEFT JOIN public.business_types bt ON b.business_type_id = bt.id
      LEFT JOIN LATERAL (
        SELECT bu.user_id
        FROM public.business_users bu
        WHERE bu.business_id = b.id
          AND bu.is_owner = TRUE
          AND bu.is_active = TRUE
        ORDER BY bu.created_at ASC
        LIMIT 1
      ) owner_link ON TRUE
      LEFT JOIN public.business_owners bo ON owner_link.user_id = bo.user_id
      LEFT JOIN public.users u ON owner_link.user_id = u.id
      LEFT JOIN public.subscriptions s ON b.id = s.business_id
      WHERE b.is_active = TRUE
      ORDER BY b.created_at DESC
    `);

    const businesses = businessesResult.rows;
    logger.info(`[BUSINESS-STATS] Encontrados ${businesses.length} negocios`);

    // 2. Para cada negocio, obtener estadísticas adicionales
    const statsPromises = businesses.map(async (business) => {
      try {
        logger.info(`[BUSINESS-STATS] Procesando negocio: ${business.name} (schema: ${business.schema_name})`);
        
        // Verificar si el schema existe
        let schemaExists = false;
        try {
          const schemaCheck = await query(`
            SELECT schema_name FROM information_schema.schemata 
            WHERE schema_name = $1
          `, [business.schema_name]);
          schemaExists = schemaCheck.rows.length > 0;
          logger.info(`[BUSINESS-STATS] Schema ${business.schema_name} existe: ${schemaExists}`);
        } catch (err) {
          logger.warn(`[BUSINESS-STATS] Error verificando schema: ${err.message}`);
          schemaExists = false;
        }

        // Valores por defecto
        let totalRevenue = 0;
        let monthlyRevenue = 0;
        let totalSales = 0;
        let growth = 0;
        let modules = [];
        let moduleStats = [];
        let monthlyData = [];
        let topProducts = [];
        let totalCustomers = 0;
        let activeCustomers = 0;
        let activeModules = 0;
        let users = [];

        if (schemaExists) {
          // ✅ OBTENER USUARIOS DEL NEGOCIO
          try {
            const usersResult = await query(`
              SELECT 
                u.id,
                u.email,
                u.first_name,
                u.last_name,
                r.name AS role_name,
                u.is_active,
                u.created_at
              FROM "${business.schema_name}".users u
              LEFT JOIN "${business.schema_name}".roles r ON u.role_id = r.id
              ORDER BY u.created_at DESC
              LIMIT 100
            `);
            users = usersResult.rows || [];
            logger.info(`[BUSINESS-STATS] ${business.name} - Usuarios: ${users.length}`);
          } catch (err) {
            logger.warn(`[BUSINESS-STATS] Error en users para ${business.name}: ${err.message}`);
          }

          // ✅ OBTENER VENTAS
          try {
            const revenueResult = await query(`
              SELECT 
                COALESCE(SUM(total), 0) AS total_revenue,
                COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN total ELSE 0 END), 0) AS monthly_revenue,
                COUNT(*) AS total_sales
              FROM "${business.schema_name}".pos_orders
              WHERE status = 'paid'
            `);
            totalRevenue = parseFloat(revenueResult.rows[0]?.total_revenue) || 0;
            monthlyRevenue = parseFloat(revenueResult.rows[0]?.monthly_revenue) || 0;
            totalSales = parseInt(revenueResult.rows[0]?.total_sales) || 0;
            logger.info(`[BUSINESS-STATS] ${business.name} - Ventas: ${totalSales}, Ingresos: ${totalRevenue}`);
          } catch (err) {
            logger.warn(`[BUSINESS-STATS] Error en sales para ${business.name}: ${err.message}`);
          }

          // ✅ OBTENER MÓDULOS ACTIVOS
          try {
            const modulesResult = await query(`
              SELECT 
                m.id,
                m.name,
                m.code,
                m.icon,
                m.is_active
              FROM public.business_modules bm
              JOIN public.modules m ON bm.module_id = m.id
              WHERE bm.business_id = $1
                AND bm.is_active = TRUE
                AND m.is_active = TRUE
              ORDER BY m.sort_order, m.name
            `, [business.id]);
            modules = modulesResult.rows || [];
            activeModules = modules.length;
            logger.info(`[BUSINESS-STATS] ${business.name} - Módulos activos: ${activeModules}`);
          } catch (err) {
            logger.warn(`[BUSINESS-STATS] Error en modules para ${business.name}: ${err.message}`);
          }

          // ✅ OBTENER DATOS MENSUALES (últimos 6 meses)
          try {
            const monthlyResult = await query(`
              SELECT 
                TO_CHAR(DATE_TRUNC('month', created_at), 'MM/YYYY') AS month,
                COALESCE(SUM(total), 0) AS revenue,
                COUNT(DISTINCT customer_id) AS customers,
                COUNT(*) AS sales
              FROM "${business.schema_name}".pos_orders
              WHERE created_at >= NOW() - INTERVAL '6 months'
                AND status = 'paid'
              GROUP BY DATE_TRUNC('month', created_at)
              ORDER BY DATE_TRUNC('month', created_at)
              LIMIT 6
            `);
            monthlyData = monthlyResult.rows.map(row => ({
              month: row.month,
              revenue: parseFloat(row.revenue) || 0,
              customers: parseInt(row.customers) || 0,
              sales: parseInt(row.sales) || 0
            }));
          } catch (err) {
            logger.warn(`[BUSINESS-STATS] Error en monthly_data para ${business.name}: ${err.message}`);
          }

          // ✅ CALCULAR CRECIMIENTO
          try {
            const growthResult = await query(`
              WITH monthly_revenue AS (
                SELECT 
                  DATE_TRUNC('month', created_at) AS month,
                  COALESCE(SUM(total), 0) AS revenue
                FROM "${business.schema_name}".pos_orders
                WHERE created_at >= NOW() - INTERVAL '2 months'
                  AND status = 'paid'
                GROUP BY DATE_TRUNC('month', created_at)
                ORDER BY month DESC
                LIMIT 2
              )
              SELECT 
                COALESCE(
                  ((SELECT revenue FROM monthly_revenue ORDER BY month DESC LIMIT 1) - 
                   (SELECT revenue FROM monthly_revenue ORDER BY month DESC LIMIT 1 OFFSET 1)) / 
                  NULLIF((SELECT revenue FROM monthly_revenue ORDER BY month DESC LIMIT 1 OFFSET 1), 0) * 100,
                  0
                ) AS growth_percentage
            `);
            growth = parseFloat(growthResult.rows[0]?.growth_percentage) || 0;
          } catch (err) {
            logger.warn(`[BUSINESS-STATS] Error en growth para ${business.name}: ${err.message}`);
          }

          // ✅ OBTENER PRODUCTOS MÁS VENDIDOS
          try {
            const topProductsResult = await query(`
              SELECT 
                COALESCE(NULLIF(p.name, ''), NULLIF(oi.product_name, ''), 'Producto sin nombre') AS name,
                COUNT(DISTINCT oi.order_id)::INT AS sales_count,
                COALESCE(SUM(oi.quantity), 0)::INT AS total_quantity,
                COALESCE(SUM(oi.line_total), 0) AS total_revenue
              FROM "${business.schema_name}".pos_order_items oi
              JOIN "${business.schema_name}".pos_orders o ON oi.order_id = o.id
              LEFT JOIN "${business.schema_name}".products p ON oi.product_id = p.id
              WHERE o.created_at >= NOW() - INTERVAL '30 days'
                AND o.status = 'paid'
              GROUP BY COALESCE(NULLIF(p.name, ''), NULLIF(oi.product_name, ''), 'Producto sin nombre')
              ORDER BY total_revenue DESC
              LIMIT 5
            `);
            topProducts = topProductsResult.rows || [];
          } catch (err) {
            logger.warn(`[BUSINESS-STATS] Error en top_products para ${business.name}: ${err.message}`);
          }

          // ✅ OBTENER CLIENTES
          try {
            const customersResult = await query(`
              SELECT 
                COUNT(*) AS total_customers,
                COUNT(CASE WHEN is_active = TRUE THEN 1 END) AS active_customers
              FROM "${business.schema_name}".customers
            `);
            totalCustomers = parseInt(customersResult.rows[0]?.total_customers) || 0;
            activeCustomers = parseInt(customersResult.rows[0]?.active_customers) || 0;
          } catch (err) {
            logger.warn(`[BUSINESS-STATS] Error en customers para ${business.name}: ${err.message}`);
          }
        } else {
          logger.warn(`[BUSINESS-STATS] Schema ${business.schema_name} NO existe, usando datos por defecto`);
        }

        return {
          id: business.id,
          name: business.name,
          slug: business.slug,
          schema_name: business.schema_name,
          status: business.is_active ? 'active' : 'inactive',
          is_verified: business.is_verified,
          created_at: business.created_at,
          updated_at: business.updated_at,
          business_type: business.business_type || 'No definido',
          client_name: `${business.client_first_name || ''} ${business.client_last_name || ''}`.trim() || 'Sin cliente',
          client_email: business.client_email || 'Sin email',
          owner_id: business.owner_id || null,
          subscription_status: business.subscription_status || 'no_subscription',
          subscription_activated_at: business.subscription_activated_at,
          next_billing_at: business.next_billing_at,
          suspended_at: business.suspended_at,
          total_users: parseInt(business.total_users) || 0,
          active_users: parseInt(business.active_users) || 0,
          users: users,
          total_revenue: totalRevenue,
          monthly_revenue: monthlyRevenue,
          total_sales: totalSales,
          growth: growth,
          modules: modules,
          module_stats: moduleStats,
          monthly_data: monthlyData,
          top_products: topProducts,
          customers: {
            total: totalCustomers,
            active: activeCustomers
          },
          active_modules: activeModules
        };
      } catch (err) {
        logger.error(`[BUSINESS-STATS] Error obteniendo stats para negocio ${business.id}:`, err);
        return {
          id: business.id,
          name: business.name,
          error: true,
          error_message: err.message,
          status: 'inactive',
          total_users: 0,
          active_users: 0,
          users: [],
          total_revenue: 0,
          monthly_revenue: 0,
          total_sales: 0,
          growth: 0,
          modules: [],
          module_stats: [],
          monthly_data: [],
          top_products: [],
          customers: { total: 0, active: 0 },
          active_modules: 0
        };
      }
    });

    const statsData = await Promise.all(statsPromises);

    // 3. Estadísticas generales (resumen)
    const validBusinesses = statsData.filter(b => !b.error);
    const totalBusinesses = validBusinesses.length;
    const activeBusinesses = validBusinesses.filter(b => b.status === 'active').length;
    const inactiveBusinesses = validBusinesses.filter(b => b.status === 'inactive').length;
    const totalUsers = validBusinesses.reduce((sum, b) => sum + (b.total_users || 0), 0);
    const totalRevenue = validBusinesses.reduce((sum, b) => sum + (b.total_revenue || 0), 0);
    const totalModules = validBusinesses.reduce((sum, b) => sum + (b.active_modules || 0), 0);

    const summary = {
      total_businesses: totalBusinesses,
      active_businesses: activeBusinesses,
      inactive_businesses: inactiveBusinesses,
      total_users: totalUsers,
      total_revenue: totalRevenue,
      total_modules: totalModules,
      average_revenue: totalBusinesses > 0 ? totalRevenue / totalBusinesses : 0
    };

    logger.info('[BUSINESS-STATS] Estadísticas completadas exitosamente');

    res.json(successResponse({
      businesses: statsData,
      summary: summary,
      last_updated: new Date().toISOString()
    }, 'Estadísticas obtenidas exitosamente'));

  } catch (error) {
    logger.error('[BUSINESS-STATS] Error:', error);
    next(error);
  }
});

// ─── GET /api/admin/businesses/:id ─────────────────────────────
router.get('/:id', async (req, res, next) => {
  try {
    const { id } = req.params;

    // Obtener información detallada del negocio
    const businessResult = await query(`
      SELECT 
        b.id,
        b.name,
        b.slug,
        b.schema_name,
        b.is_active,
        b.is_verified,
        b.created_at,
        b.updated_at,
        b.admin_notes,
        bt.name AS business_type,
        bt.code AS business_type_code,
        COALESCE(bo.email, u.email) AS client_email,
        COALESCE(bo.first_name, u.first_name) AS client_first_name,
        COALESCE(bo.last_name, u.last_name) AS client_last_name,
        u.phone AS client_phone,
        u.document_type AS client_document_type,
        u.document_number AS client_document_number,
        bo.id AS owner_id,
        COALESCE(s.status, 'no_subscription') AS subscription_status,
        s.activated_at AS subscription_activated_at,
        s.next_billing_at,
        s.suspended_at,
        s.amount_monthly,
        s.amount_annual,
        s.billing_period,
        s.paid_until
      FROM public.businesses b
      LEFT JOIN public.business_types bt ON b.business_type_id = bt.id
      LEFT JOIN LATERAL (
        SELECT bu.user_id
        FROM public.business_users bu
        WHERE bu.business_id = b.id
          AND bu.is_owner = TRUE
          AND bu.is_active = TRUE
        ORDER BY bu.created_at ASC
        LIMIT 1
      ) owner_link ON TRUE
      LEFT JOIN public.business_owners bo ON owner_link.user_id = bo.user_id
      LEFT JOIN public.users u ON owner_link.user_id = u.id
      LEFT JOIN public.subscriptions s ON b.id = s.business_id
      WHERE b.id = $1
    `, [id]);

    if (businessResult.rows.length === 0) {
      return res.status(404).json(errorResponse('Negocio no encontrado', 404));
    }

    const business = businessResult.rows[0];

    // Obtener usuarios del negocio desde el schema
    let usersResult = { rows: [] };
    let billingResult = { rows: [] };
    let modulesResult = { rows: [] };
    let salesResult = { rows: [] };

    try {
      const schemaCheck = await query(`
        SELECT schema_name FROM information_schema.schemata 
        WHERE schema_name = $1
      `, [business.schema_name]);
      
      if (schemaCheck.rows.length > 0) {
        // Usuarios
        usersResult = await query(`
          SELECT 
            u.id,
            u.first_name,
            u.last_name,
            u.email,
            NULL::VARCHAR AS phone,
            r.name AS role_name,
            NULL::VARCHAR AS role_code,
            u.is_active,
            u.created_at AS joined_at
          FROM "${business.schema_name}".users u
          LEFT JOIN "${business.schema_name}".roles r ON u.role_id = r.id
          ORDER BY u.created_at DESC
          LIMIT 50
        `);

        // Módulos
        modulesResult = await query(`
          SELECT 
            m.id,
            m.name,
            m.code,
            m.icon,
            m.is_active,
            bm.activated_at AS created_at
          FROM public.business_modules bm
          JOIN public.modules m ON bm.module_id = m.id
          WHERE bm.business_id = $1
            AND bm.is_active = TRUE
            AND m.is_active = TRUE
          ORDER BY m.sort_order, m.name
        `, [business.id]);

        // Ventas resumen
        salesResult = await query(`
          SELECT 
            COUNT(*) AS total_sales,
            COALESCE(SUM(total), 0) AS total_revenue,
            COALESCE(AVG(total), 0) AS average_sale,
            COUNT(DISTINCT customer_id) AS unique_customers
          FROM "${business.schema_name}".pos_orders
          WHERE status = 'paid'
        `);
      }
    } catch (err) {
      logger.warn(`[BUSINESS-DETAIL] Error obteniendo datos del schema: ${err.message}`);
    }

    // Historial de facturación
    try {
      billingResult = await query(`
        SELECT 
          bh.id,
          bh.billing_date,
          bh.amount,
          bh.status,
          bh.payment_method,
          bh.reference,
          bh.description,
          bh.created_at
        FROM public.billing_history bh
        JOIN public.subscriptions s ON bh.subscription_id = s.id
        WHERE s.business_id = $1
        ORDER BY bh.billing_date DESC
        LIMIT 20
      `, [id]);
    } catch (err) {
      logger.warn(`[BUSINESS-DETAIL] Error obteniendo billing_history: ${err.message}`);
    }

    res.json(successResponse({
      business: {
        ...business,
        users: usersResult.rows || [],
        modules: modulesResult.rows || [],
        sales_summary: salesResult.rows[0] || { total_sales: 0, total_revenue: 0, average_sale: 0, unique_customers: 0 },
        billing_history: billingResult.rows || []
      }
    }, 'Detalle del negocio obtenido exitosamente'));

  } catch (error) {
    logger.error('[BUSINESS-DETAIL] Error:', error);
    next(error);
  }
});

export default router;