import express from 'express';
import { query, getClient } from '../../config/database.js';
import logger from '../../utils/logger.js';
import { sendGenericEmail } from '../../services/crmEmailService.js';
import { provisionTenantTables } from '../../services/provisioningService.js';
import {
  executeMigration,
  getMigrationStatus,
  planMigration,
} from '../../services/migrationService.js';
import { incrementCacheVersion } from '../../utils/cacheHelper.js';


const router = express.Router();
const navigationVersionKey = businessId => `tenant:${businessId}:nav:version`;
const modulesVersionKey = businessId => `tenant:${businessId}:modules-features:version`;
const businessStatusVersionKey = businessId => `tenant:${businessId}:business-status:version`;
const ownerTreeVersionKey = businessId => `tenant:${businessId}:owner:tree:version`;

const requireSuperAdmin = async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT role, is_active
       FROM public.admin_users
       WHERE id = $1`,
      [req.user?.id]
    );
    if (!rows.length || !rows[0].is_active || rows[0].role !== 'super_admin') {
      return res.status(403).json({
        ok: false,
        message: 'Solo un super administrador puede migrar esquemas tenant',
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};

async function invalidateOwnerTreeForUser(userId) {
  if (!userId) return;
  const { rows } = await query(
    `SELECT business_id
     FROM public.business_users
     WHERE user_id = $1 AND is_owner = TRUE AND is_active = TRUE`,
    [userId]
  );
  await Promise.all(rows.map(({ business_id }) =>
    incrementCacheVersion(ownerTreeVersionKey(business_id))
  ));
}

// GET /api/admin/clients
router.get('/clients', async (req, res, next) => {
  try {
    const { rows: owners } = await query(`
      SELECT
        bo.id AS owner_id, bo.first_name, bo.last_name, bo.email, bo.phone,
        bo.document_type, bo.document_number, bo.user_id,
        u.is_active, u.email_verified, u.created_at
      FROM public.business_owners bo
      JOIN public.users u ON bo.user_id = u.id
      ORDER BY u.created_at DESC
    `);

    const { rows: businesses } = await query(`
      SELECT
        b.id, b.slug, b.name AS business_name, b.schema_name, b.is_active, b.is_verified,
        (b.provisioned_at IS NOT NULL) AS is_provisioned,
        bt.name AS business_type_name, bt.code AS business_type_code,
        bu.user_id,
        s.id AS sub_id, s.status AS sub_status, s.billing_period,
        s.billing_day AS sub_billing_day,
        s.amount_monthly, s.amount_annual, s.total_amount, s.next_billing_at, s.activated_at,
        s.discount_percentage AS sub_discount_percentage,
        (
          SELECT json_agg(json_build_object(
            'id', m.id, 'code', m.code, 'name', m.name,
            'price_monthly', m.price_monthly, 'price_annual', m.price_annual, 'icon', m.icon
          ))
          FROM public.business_modules bm
          JOIN public.modules m ON bm.module_id = m.id
          WHERE bm.business_id = b.id AND bm.is_active = TRUE
        ) AS modules
      FROM public.businesses b
      JOIN public.business_types bt ON b.business_type_id = bt.id
      JOIN public.business_users bu ON bu.business_id = b.id AND bu.is_owner = TRUE
      LEFT JOIN public.subscriptions s ON s.business_id = b.id
      ORDER BY b.created_at DESC
    `);

    const bizByUser = {};
    for (const biz of businesses) {
      if (!bizByUser[biz.user_id]) bizByUser[biz.user_id] = [];
      bizByUser[biz.user_id].push({
        id: biz.id, slug: biz.slug, business_name: biz.business_name,
        schema_name: biz.schema_name, is_active: biz.is_active, is_verified: biz.is_verified,
        is_provisioned: biz.is_provisioned,
        business_type_name: biz.business_type_name, business_type_code: biz.business_type_code,
        modules: biz.modules || [],
        subscription: biz.sub_id ? {
          id: biz.sub_id, status: biz.sub_status, billing_period: biz.billing_period,
          billing_day: biz.sub_billing_day,
          amount_monthly: biz.amount_monthly, amount_annual: biz.amount_annual,
          total_amount: biz.total_amount, next_billing_at: biz.next_billing_at,
          activated_at: biz.activated_at, discount_percentage: biz.sub_discount_percentage,
        } : null,
      });
    }

    const data = owners.map(o => ({
      id: o.owner_id, user_id: o.user_id,
      first_name: o.first_name, last_name: o.last_name,
      full_name: `${o.first_name} ${o.last_name || ''}`.trim(),
      email: o.email, phone: o.phone,
      document_type: o.document_type, document_number: o.document_number,
      is_active: o.is_active, email_verified: o.email_verified, created_at: o.created_at,
      businesses: bizByUser[o.user_id] || [],
    }));

    res.json({ ok: true, data, total: data.length });
  } catch (error) {
    logger.error('Error cargando clientes:', error);
    next(error);
  }
});

// PUT /api/admin/clients/:ownerId
router.put('/clients/:ownerId', async (req, res, next) => {
  try {
    const { ownerId } = req.params;
    const { first_name, last_name, email, phone, document_type, document_number } = req.body;

    await query(
      `UPDATE public.business_owners
       SET first_name=$1, last_name=$2, email=$3, phone=$4,
           document_type=$5, document_number=$6, updated_at=NOW()
       WHERE id=$7`,
      [first_name, last_name, email, phone, document_type, document_number, ownerId]
    );

    const { rows } = await query('SELECT user_id FROM public.business_owners WHERE id=$1', [ownerId]);
    if (rows.length > 0) {
      await query(
        'UPDATE public.users SET email=$1, first_name=$2, last_name=$3, phone=$4, updated_at=NOW() WHERE id=$5',
        [email, first_name, last_name, phone, rows[0].user_id]
      );
      await invalidateOwnerTreeForUser(rows[0].user_id);
    }

    res.json({ ok: true, message: 'Cliente actualizado correctamente' });
  } catch (error) {
    logger.error('Error actualizando cliente:', error);
    next(error);
  }
});

// PUT /api/admin/businesses/:businessId
router.put('/businesses/:businessId', async (req, res, next) => {
  try {
    const { businessId } = req.params;
    const { name } = req.body;
    await query('UPDATE public.businesses SET name=$1, updated_at=NOW() WHERE id=$2', [name, businessId]);
    await Promise.all([
      incrementCacheVersion(ownerTreeVersionKey(businessId)),
      incrementCacheVersion(businessStatusVersionKey(businessId)),
    ]);
    res.json({ ok: true, message: 'Negocio actualizado correctamente' });
  } catch (error) {
    logger.error('Error actualizando negocio:', error);
    next(error);
  }
});

// POST /api/admin/businesses/:businessId/provision
// Crea el esquema y todas las tablas necesarias para los módulos activos del negocio
router.post('/businesses/:businessId/provision', async (req, res, next) => {
  const { businessId } = req.params;
  try {
    const result = await provisionTenantTables(businessId);
    const { rows: ownerRows } = await query(
      `SELECT user_id
       FROM public.business_users
       WHERE business_id = $1 AND is_owner = TRUE AND is_active = TRUE
       LIMIT 1`,
      [businessId]
    );
    await invalidateOwnerTreeForUser(ownerRows[0]?.user_id);
    logger.info(`[PROVISION] Tablas creadas/verificadas para business ${businessId}: ${result.tablesCreated} tablas`);
    res.json({
      ok: true,
      message: `Aprovisionamiento completado. ${result.tablesCreated} tablas creadas/verificadas.`,
      data: result
    });
  } catch (error) {
    logger.error('[PROVISION] Error:', error);
    res.status(500).json({ ok: false, message: error.message });
  }
});

// POST /api/admin/businesses/:businessId/subscribe
router.post('/businesses/:businessId/subscribe', async (req, res, next) => {
  try {
    const { businessId } = req.params;
    const { billing_period = 'monthly', billing_day = 1, discount_percentage = 0 } = req.body;

    const { rows: provisionRows } = await query(
      'SELECT provisioned_at FROM public.businesses WHERE id = $1',
      [businessId]
    );
    if (!provisionRows.length) {
      return res.status(404).json({ ok: false, message: 'Negocio no encontrado' });
    }
    if (!provisionRows[0].provisioned_at) {
      return res.status(400).json({
        ok: false,
        message: 'El negocio debe estar aprovisionado antes de crear/modificar la suscripción.',
      });
    }

    // 🔥 CONSULTA CORREGIDA - Usando las tablas correctas
    const { rows: bizRows } = await query(`
      SELECT 
        b.id, 
        b.name,
        b.slug,
        b.business_type_id,
        u.id AS user_id,
        u.email, 
        u.first_name, 
        u.last_name,
        bo.id AS owner_id,
        bo.phone,
        bo.document_type,
        bo.document_number
      FROM public.businesses b
      JOIN public.business_users bu ON bu.business_id = b.id AND bu.is_owner = TRUE
      JOIN public.users u ON u.id = bu.user_id
      JOIN public.business_owners bo ON bo.user_id = u.id
      WHERE b.id = $1
    `, [businessId]);
    
    if (!bizRows.length) {
      return res.status(404).json({ ok: false, message: 'Negocio no encontrado' });
    }

    const business = bizRows[0];

    // Verificar si ya tiene suscripción
    const { rows: existingSub } = await query(
      'SELECT id, status FROM public.subscriptions WHERE business_id = $1',
      [businessId]
    );
    
    if (existingSub.length > 0) {
      // Si está pending_activation, eliminar para recrear
      if (existingSub[0].status === 'pending_activation') {
        await query('DELETE FROM public.subscriptions WHERE id = $1', [existingSub[0].id]);
      } else {
        return res.status(409).json({ 
          ok: false, 
          message: 'Este negocio ya tiene una suscripción activa' 
        });
      }
    }

    // Obtener módulos con precios
    const { rows: modRows } = await query(`
      SELECT 
        m.id,
        COALESCE(m.price_monthly, 0) as price_monthly, 
        COALESCE(m.price_annual, 0) as price_annual
      FROM public.business_modules bm
      JOIN public.modules m ON bm.module_id = m.id
      WHERE bm.business_id = $1 AND bm.is_active = TRUE
    `, [businessId]);

    // Calcular subtotales
    const amount_monthly_base = modRows.reduce((s, m) => s + parseFloat(m.price_monthly || 0), 0);
    const amount_annual_base  = modRows.reduce((s, m) => s + parseFloat(m.price_annual || 0), 0);

    const disc = Math.min(Math.max(parseFloat(discount_percentage) || 0, 0), 100);
    const amount_monthly = parseFloat((amount_monthly_base * (1 - disc / 100)).toFixed(2));
    const amount_annual  = parseFloat((amount_annual_base  * (1 - disc / 100)).toFixed(2));
    const total_amount   = billing_period === 'monthly' ? amount_monthly : amount_annual;

    // La fecha de vencimiento es HOY; el cliente debe pagar de inmediato.
    const next_billing = new Date();

    // Insertar suscripción con estado pending_activation
    const { rows: newSub } = await query(`
      INSERT INTO public.subscriptions
        (business_id, status, billing_period, billing_day,
         amount_monthly, amount_annual, total_amount, discount_percentage,
         next_billing_at, created_at, updated_at)
      VALUES ($1, 'pending_activation', $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
      RETURNING *
    `, [businessId, billing_period, billing_day || 1, 
        amount_monthly, amount_annual, total_amount, disc, 
        next_billing.toISOString()]);

    // Insertar subscription_line_items
    for (const mod of modRows) {
      const unitPrice = billing_period === 'monthly' ? mod.price_monthly : mod.price_annual;
      await query(`
        INSERT INTO public.subscription_line_items
          (subscription_id, module_id, quantity, unit_price, total_price)
        VALUES ($1, $2, 1, $3, $3)
        ON CONFLICT (subscription_id, module_id) DO UPDATE SET
          unit_price = $3,
          total_price = $3
      `, [newSub[0].id, mod.id, unitPrice]);
    }

    // ENVIAR EMAIL DE SUSCRIPCIÓN PENDIENTE
    try {
      await sendSubscriptionPendingEmail(newSub[0].id);
    } catch (emailError) {
      logger.error('Error enviando email de suscripción pendiente:', emailError);
    }

    logger.info(`[SUBSCRIPTION] Creada para business=${businessId} period=${billing_period} total=$${total_amount} descuento=${disc}% (PENDIENTE DE PAGO)`);
    await Promise.all([
      incrementCacheVersion(businessStatusVersionKey(businessId)),
      incrementCacheVersion(navigationVersionKey(businessId)),
      incrementCacheVersion(ownerTreeVersionKey(businessId)),
    ]);
    
    res.status(201).json({ 
      ok: true, 
      message: 'Suscripción creada correctamente. Se ha enviado un email al cliente con el monto a pagar.', 
      data: newSub[0] 
    });
    
  } catch (error) {
    logger.error('Error creando suscripción:', error);
    next(error);
  }
});

// 🔥 FUNCIÓN: Enviar email de suscripción pendiente
async function sendSubscriptionPendingEmail(subscriptionId) {
  try {
    // Obtener datos de la suscripción con negocio y propietario
    const { rows } = await query(`
      SELECT 
        s.*,
        b.name AS business_name,
        u.first_name || ' ' || u.last_name AS owner_name,
        u.email AS owner_email
      FROM public.subscriptions s
      JOIN public.businesses b ON s.business_id = b.id
      JOIN public.business_users bu ON bu.business_id = b.id AND bu.is_owner = TRUE
      JOIN public.users u ON u.id = bu.user_id
      WHERE s.id = $1
    `, [subscriptionId]);

    if (rows.length === 0) {
      throw new Error('Suscripción no encontrada');
    }

    const sub = rows[0];

    // Buscar plantilla
    const { rows: tplRows } = await query(
      `SELECT subject, body, is_active FROM public.email_templates WHERE type = $1 AND is_active = true`,
      ['suscripcion_pendiente']
    );

    if (tplRows.length === 0) {
      logger.warn('Plantilla de suscripción pendiente no encontrada');
      return;
    }

    const template = tplRows[0];

    // Formatear fecha
    const fmtDate = (d) => {
      if (!d) return '—';
      return new Date(d).toLocaleDateString('es-EC', {
        day: '2-digit',
        month: 'long',
        year: 'numeric'
      });
    };

    const vars = {
      owner_name: sub.owner_name || 'usuario',
      business_name: sub.business_name || '—',
      amount: `$${parseFloat(sub.total_amount || 0).toFixed(2)}`,
      due_date: fmtDate(sub.next_billing_at),
    };

    const interpolate = (str) =>
      str.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? `{{${k}}}`);

    const subject = interpolate(template.subject);
    const html = interpolate(template.body);

    // Enviar email
    await sendGenericEmail({
      to: sub.owner_email,
      subject,
      html,
      businessName: 'IDON PLATAFORM'
    });

    logger.info(`✅ Email de suscripción pendiente enviado a ${sub.owner_email}`);

  } catch (error) {
    logger.error('Error en sendSubscriptionPendingEmail:', error);
    throw error;
  }
}

// GET /api/admin/subscriptions/:subId/items
router.get('/subscriptions/:subId/items', async (req, res, next) => {
  try {
    const { subId } = req.params;
    const { rows } = await query(`
      SELECT 
        sli.id, sli.module_id, sli.quantity, sli.unit_price, sli.total_price,
        m.name, m.code, m.price_monthly, m.price_annual
      FROM public.subscription_line_items sli
      JOIN public.modules m ON sli.module_id = m.id
      WHERE sli.subscription_id = $1
      ORDER BY m.sort_order
    `, [subId]);
    res.json({ ok: true, data: rows });
  } catch (error) {
    logger.error('Error cargando items de suscripción:', error);
    next(error);
  }
});

// GET /api/admin/businesses/:businessId/subscription
router.get('/businesses/:businessId/subscription', async (req, res, next) => {
  try {
    const { businessId } = req.params;
    const { rows } = await query(
      'SELECT * FROM public.subscriptions WHERE business_id=$1 LIMIT 1',
      [businessId]
    );
    res.json({ ok: true, data: rows[0] || null });
  } catch (error) { next(error); }
});

// PUT /api/admin/businesses/:businessId/subscription/:subId
router.put('/businesses/:businessId/subscription/:subId', async (req, res, next) => {
  try {
    const { subId, businessId } = req.params;
    const { billing_period, billing_day, discount_percentage, status } = req.body;
    if (!['monthly', 'annual'].includes(billing_period)) {
      return res.status(400).json({ ok: false, message: 'Periodo de facturación inválido' });
    }

    const { rows: provisionRows } = await query(
      'SELECT provisioned_at FROM public.businesses WHERE id = $1',
      [businessId]
    );
    if (!provisionRows.length) {
      return res.status(404).json({ ok: false, message: 'Negocio no encontrado' });
    }
    if (!provisionRows[0].provisioned_at) {
      return res.status(400).json({
        ok: false,
        message: 'El negocio debe estar aprovisionado antes de crear/modificar la suscripción.',
      });
    }

    const { rows: modRows } = await query(`
      SELECT m.id, COALESCE(m.price_monthly, 0) AS price_monthly,
             COALESCE(m.price_annual, 0) AS price_annual
      FROM public.business_modules bm
      JOIN public.modules m ON bm.module_id = m.id
      WHERE bm.business_id=$1
        AND bm.is_active=TRUE
        AND m.id IS NOT NULL
        AND m.is_active=TRUE
    `, [businessId]);

    const base_monthly = modRows.reduce((s, m) => s + parseFloat(m.price_monthly || 0), 0);
    const base_annual  = modRows.reduce((s, m) => s + parseFloat(m.price_annual  || 0), 0);
    const disc         = Math.min(Math.max(parseFloat(discount_percentage) || 0, 0), 100);
    const amount_monthly = parseFloat((base_monthly * (1 - disc / 100)).toFixed(2));
    const amount_annual  = parseFloat((base_annual  * (1 - disc / 100)).toFixed(2));
    const total_amount   = billing_period === 'monthly' ? amount_monthly : amount_annual;

    const client = await getClient();
    let transactionStarted = false;
    let rows = [];
    try {
      await client.query('BEGIN');
      transactionStarted = true;

      const result = await client.query(`
        UPDATE public.subscriptions
        SET billing_period=$1, billing_day=$2, discount_percentage=$3, status=$4,
            amount_monthly=$5, amount_annual=$6, total_amount=$7, updated_at=NOW()
        WHERE id=$8 AND business_id=$9 RETURNING *
      `, [billing_period, billing_day || 1, disc, status || 'active',
          amount_monthly, amount_annual, total_amount, subId, businessId]);
      rows = result.rows;

      if (!rows.length) {
        await client.query('ROLLBACK');
        transactionStarted = false;
        return res.status(404).json({ ok: false, message: 'Suscripción no encontrada' });
      }

      await client.query(
        'DELETE FROM public.subscription_line_items WHERE subscription_id = $1',
        [subId]
      );

      for (const mod of modRows) {
        if (!mod.id) continue;
        const unitPrice = billing_period === 'monthly'
          ? parseFloat(mod.price_monthly || 0)
          : parseFloat(mod.price_annual || 0);
        await client.query(`
          INSERT INTO public.subscription_line_items
            (subscription_id, module_id, quantity, unit_price, total_price)
          VALUES ($1, $2, 1, $3, $3)
          ON CONFLICT (subscription_id, module_id) DO UPDATE SET
            quantity = EXCLUDED.quantity,
            unit_price = EXCLUDED.unit_price,
            total_price = EXCLUDED.total_price
        `, [subId, mod.id, unitPrice]);
      }

      await client.query('COMMIT');
      transactionStarted = false;
    } catch (transactionError) {
      if (transactionStarted) {
        await client.query('ROLLBACK').catch(() => {});
      }
      throw transactionError;
    } finally {
      client.release();
    }
    await Promise.all([
      incrementCacheVersion(businessStatusVersionKey(businessId)),
      incrementCacheVersion(navigationVersionKey(businessId)),
      incrementCacheVersion(ownerTreeVersionKey(businessId)),
    ]);
    
    logger.info(`[SUBSCRIPTION] Actualizada business=${businessId} period=${billing_period} total=$${total_amount} descuento=${disc}%`);
    res.json({ ok: true, message: 'Suscripción actualizada correctamente', data: rows[0] });
  } catch (error) {
    logger.error('Error actualizando suscripción:', error);
    next(error);
  }
});

// GET /api/admin/businesses/:businessId/modules
router.get('/businesses/:businessId/modules', async (req, res, next) => {
  try {
    const { businessId } = req.params;

    const { rows: modRows } = await query(`
      SELECT m.id, m.code, m.name, m.description, m.price_monthly, m.price_annual, m.icon, m.sort_order
      FROM public.business_modules bm
      JOIN public.modules m ON bm.module_id = m.id
      WHERE bm.business_id=$1 AND bm.is_active=TRUE ORDER BY m.sort_order
    `, [businessId]);

    const { rows: featRows } = await query(`
      SELECT f.id, f.code, f.name, f.module_id, f.is_premium
      FROM public.business_features bf
      JOIN public.features f ON bf.feature_id=f.id
      WHERE bf.business_id=$1 AND bf.is_active=TRUE
    `, [businessId]);

    res.json({ ok: true, data: { moduleIds: modRows.map(m => m.id), featureIds: featRows.map(f => f.id) } });
  } catch (error) {
    logger.error('Error cargando módulos del negocio:', error);
    next(error);
  }
});

// PUT /api/admin/businesses/:businessId/modules
router.put('/businesses/:businessId/modules', async (req, res, next) => {
  try {
    const { businessId } = req.params;
    const { moduleIds = [], featureIds = [] } = req.body;

    const { rows: bizRows } = await query('SELECT id FROM public.businesses WHERE id=$1', [businessId]);
    if (!bizRows.length) return res.status(404).json({ ok: false, message: 'Negocio no encontrado' });

    const client = await getClient();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM public.business_modules WHERE business_id=$1', [businessId]);
      for (const moduleId of moduleIds) {
        await client.query(`
          INSERT INTO public.business_modules
            (business_id, module_id, is_active, activated_at, created_at, updated_at)
          VALUES ($1, $2, TRUE, NOW(), NOW(), NOW())
          ON CONFLICT (business_id, module_id) DO UPDATE SET is_active=TRUE, activated_at=NOW(), updated_at=NOW()
        `, [businessId, moduleId]);
      }
      await client.query('DELETE FROM public.business_features WHERE business_id=$1', [businessId]);
      for (const featureId of featureIds) {
        await client.query(`
          INSERT INTO public.business_features
            (business_id, feature_id, is_active, activated_at, created_at, updated_at)
          VALUES ($1, $2, TRUE, NOW(), NOW(), NOW())
          ON CONFLICT (business_id, feature_id) DO UPDATE SET is_active=TRUE, activated_at=NOW(), updated_at=NOW()
        `, [businessId, featureId]);
      }
      await client.query(
        `INSERT INTO public.business_features
           (business_id, feature_id, is_active, activated_at, created_at, updated_at)
         SELECT $1, f.id, TRUE, NOW(), NOW(), NOW()
         FROM public.modules m
         JOIN public.features f ON f.module_id = m.id AND f.code = 'inbox.view'
         WHERE m.code = 'inbox'
           AND m.id = ANY($2::UUID[])
           AND m.is_active = TRUE
           AND f.is_active = TRUE
         ON CONFLICT (business_id, feature_id) DO UPDATE
           SET is_active = TRUE, activated_at = NOW(), deactivated_at = NULL, updated_at = NOW()`,
        [businessId, moduleIds]
      );
      await client.query('COMMIT');
      await Promise.all([
        incrementCacheVersion(navigationVersionKey(businessId)),
        incrementCacheVersion(modulesVersionKey(businessId)),
      ]);
      logger.info(`[MODULES] Actualizados para business=${businessId} mods=${moduleIds.length} feats=${featureIds.length}`);
      res.json({ ok: true, message: 'Módulos del negocio actualizados correctamente' });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (error) {
    logger.error('Error guardando módulos del negocio:', error);
    next(error);
  }
});

router.get('/businesses/:businessId/migration-status', requireSuperAdmin, async (req, res) => {
  try {
    const data = await getMigrationStatus(req.params.businessId);
    res.json({ ok: true, data });
  } catch (error) {
    logger.error({ error, businessId: req.params.businessId }, '[MIGRATION] Error consultando estado');
    res.status(error.statusCode || 500).json({ ok: false, message: error.message });
  }
});

router.post('/businesses/:businessId/migrate', requireSuperAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ ok: false, message: 'El cuerpo de la solicitud no es válido' });
    }
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
      return res.status(400).json({ ok: false, message: 'dryRun debe ser booleano' });
    }
    if (body.force !== undefined && typeof body.force !== 'boolean') {
      return res.status(400).json({ ok: false, message: 'force debe ser booleano' });
    }
    if (body.modules !== undefined && !Array.isArray(body.modules)) {
      return res.status(400).json({ ok: false, message: 'modules debe ser una lista' });
    }

    const queryDryRun = req.query.dryRun;
    if (
      queryDryRun !== undefined &&
      (typeof queryDryRun !== 'string' || !['true', 'false'].includes(queryDryRun))
    ) {
      return res.status(400).json({ ok: false, message: 'dryRun debe ser true o false' });
    }
    const dryRun = queryDryRun === undefined
      ? body.dryRun === true
      : queryDryRun === 'true';
    const options = {
      actorId: req.user.id,
      dryRun,
      force: body.force === true,
    };

    if (dryRun) {
      const data = await planMigration(req.params.businessId, body.modules);
      return res.json({ ok: true, data });
    }

    const data = await executeMigration(
      req.params.businessId,
      body.modules,
      options
    );
    return res.json({ ok: true, data });
  } catch (error) {
    logger.error({ error, businessId: req.params.businessId }, '[MIGRATION] Error ejecutando reconciliación');
    return res.status(error.statusCode || 500).json({ ok: false, message: error.message });
  }
});

export default router;