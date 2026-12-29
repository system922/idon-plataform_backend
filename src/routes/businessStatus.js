// BACKEND/src/routes/businessStatus.js
// Registrar en app.js:
//   import businessStatusRoutes from './routes/businessStatus.js';
//   app.use('/api/business-status', authMiddleware, businessStatusRoutes);

import express from 'express';
import { queryWithConnectionRetry as query } from '../config/database.js';
import jwt from 'jsonwebtoken';
import env from '../config/env.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { resolveTenantContext } from '../utils/tenantHelper.js';
import { getAccessToken } from '../utils/authCookies.js';
import {
  getCache,
  getCacheVersion,
  setCache,
} from '../utils/cacheHelper.js';
import {
  getNavigationActions,
  getNavigationFeatures,
} from '../utils/permissions.js';
import { getInboxRoleCapabilities } from '../services/inboxAccessService.js';
import {
  coalescePendingRequest,
  groupNavigationRows,
  hasNavigationFeature,
} from '../utils/navigationRows.js';
import { getPagePermissionConfig } from '../config/pagePermissions.js';

const router = express.Router();
const NAVIGATION_CACHE_TTL_SECONDS = 600;
const BUSINESS_STATUS_CACHE_TTL_SECONDS = 600;
const GLOBAL_NAVIGATION_VERSION_KEY = 'global:navigation:version';
const pendingNavigationModuleLoads = new Map();

const navigationCacheKey = (
  businessId,
  version,
  globalVersion,
  userId,
  role,
  ownerIdentity = false
) =>
  `tenant:${businessId}:nav:v${version}:g${globalVersion}:user:${userId}:role:${encodeURIComponent(role)}${ownerIdentity ? ':owner-read-v1' : ''}:treasury-admin-read-v1`;

async function loadNavigationModules(businessId, schemaName = null) {
  const loadKey = schemaName
    ? `schema:${schemaName}`
    : `business:${businessId}`;
  const schemaFilter = schemaName
    ? 'bm.business_id = (SELECT id FROM public.businesses WHERE schema_name = $1)'
    : 'bm.business_id = $1';
  const params = [schemaName || businessId];
  return coalescePendingRequest(
    pendingNavigationModuleLoads,
    loadKey,
    async () => {
      const { rows } = await query(`
        SELECT
          m.id AS module_id,
          m.code AS module_code,
          m.name AS module_name,
          m.icon AS module_icon,
          m.icon_code AS module_icon_code,
          m.sort_order AS module_sort_order,
          f.id AS feature_id,
          f.code AS feature_code,
          f.name AS feature_name,
          f.description AS feature_description,
          f.icon_code AS feature_icon_code
        FROM public.business_modules bm
        JOIN public.modules m
          ON m.id = bm.module_id
         AND m.is_active = TRUE
        LEFT JOIN public.business_features bf
          ON bf.business_id = bm.business_id
         AND bf.is_active = TRUE
        LEFT JOIN public.features f
          ON f.id = bf.feature_id
         AND f.module_id = m.id
         AND f.is_active = TRUE
        WHERE ${schemaFilter}
          AND bm.is_active = TRUE
        ORDER BY m.sort_order ASC, f.name ASC
      `, params);
      return groupNavigationRows(rows);
    }
  );
}

// =====================================================
// Helper para decodificar token
// =====================================================
const getUserFromToken = (req) => {
  try {
    const token = getAccessToken(req);
    if (!token) return null;

    const decoded = jwt.verify(token, env.jwt.secret || process.env.JWT_SECRET);
    return {
      userId: decoded.userId || decoded.id,
      businessId: decoded.businessId || decoded.business_id,
      email: decoded.email,
      firstName: decoded.firstName,
      lastName: decoded.lastName,
      userType: decoded.userType || decoded.user_type,
      roleCode: decoded.roleCode || decoded.role,
      role: decoded.role,
      schemaName: decoded.schemaName,
      ...decoded
    };
  } catch (error) {
    console.error('Error decodificando token:', error);
    return null;
  }
};

const isOwnerIdentity = user => user?.isOwner === true ||
  [user?.userType, user?.roleCode, user?.role]
    .some(value => typeof value === 'string' && value.toLowerCase() === 'owner');
const isBusinessAdminRole = role => {
  const normalized = String(role || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .trim();
  return /(^|\s)(admin|administrator|administrador)(\s|$)/.test(normalized);
};
const isCashierRole = role => [
  'cashier',
  'cajero',
  'cajera',
  'cashier_clerk',
].includes(String(role || '').trim().toLowerCase());
const OWNER_BUSINESS_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isTenantEmployeeIdentity = user =>
  !isOwnerIdentity(user) &&
  (['schema_employee', 'employee', 'business_user'].includes(user?.userType) ||
    user?.userSource === 'schema');

// =====================================================
// FUNCIÓN PRINCIPAL: GET /api/business-status/my-status
// =====================================================
router.get('/my-status', async (req, res, next) => {
  try {
    const user = getUserFromToken(req);
    if (!user) {
      return res.status(401).json({
        ok: false,
        error: 'No autenticado'
      });
    }

    const requestedBusinessId = req.headers['x-business-id'];
    const ownerBusinessContextRequested =
      isOwnerIdentity(user) &&
      req.headers['x-owner-context'] === 'true' &&
      Boolean(requestedBusinessId);
    if (
      requestedBusinessId &&
      !ownerBusinessContextRequested &&
      String(requestedBusinessId) !== String(user.businessId || user.business_id)
    ) {
      return res.status(403).json({
        ok: false,
        error: 'Business context must match the verified session',
      });
    }
    const businessId = user.businessId || user.business_id || null;

    if (isTenantEmployeeIdentity(user) && businessId) {
      const { rows: employeeBusinesses } = await query(
        `SELECT
           b.id,
           b.name,
           b.schema_name,
           latest_subscription.status AS subscription_status
         FROM public.businesses b
         JOIN public.business_users bu
           ON bu.business_id = b.id
          AND bu.user_id = $2
          AND bu.is_active = TRUE
         LEFT JOIN LATERAL (
           SELECT s.status
           FROM public.subscriptions s
           WHERE s.business_id = b.id
           ORDER BY s.created_at DESC
           LIMIT 1
         ) latest_subscription ON TRUE
         WHERE b.id = $1
         LIMIT 1`,
        [businessId, user.userId]
      );
      const employeeBusiness = employeeBusinesses[0];

      if (employeeBusiness?.subscription_status === 'suspended') {
        const tenantSchema = quoteTenantSchema(employeeBusiness.schema_name);
        if (
          !tenantSchema ||
          (user.schemaName && user.schemaName !== employeeBusiness.schema_name)
        ) {
          return res.status(403).json({ ok: false, message: 'Tenant context is invalid' });
        }

        const { rows: tenantUsers } = await query(
          `SELECT is_active
           FROM ${tenantSchema}.users
           WHERE id = $1
           LIMIT 1`,
          [user.userId]
        );
        if (!tenantUsers[0] || tenantUsers[0].is_active !== true) {
          return res.json({
            ok: true,
            data: {
              status: 'inactive',
              message: 'La cuenta de usuario se encuentra inactiva.',
              step: 0,
              user_type: 'schema_employee',
              user_is_active: false,
              is_business_owner: false,
              business_id: employeeBusiness.id,
              has_business: true,
              is_active: false
            }
          });
        }

        return res.json({
          ok: true,
          data: {
            status: 'suspended',
            message: 'El negocio al que deseas acceder se encuentra suspendido. Si deseas habilitar el acceso, comunícate con IDON Control.',
            step: 0,
            user_type: 'schema_employee',
            user_is_active: true,
            is_business_owner: false,
            business_id: employeeBusiness.id,
            business_name: employeeBusiness.name,
            has_business: true,
            is_active: false,
            is_suspended: true,
            subscription_status: 'suspended'
          }
        });
      }
    }

    const statusCacheKey = businessId && !isOwnerIdentity(user)
      ? `tenant:${businessId}:business-status:user:${user.userId}`
      : null;

    if (statusCacheKey) {
      try {
        await resolveTenantContext(req);
      } catch (error) {
        if (error.code === 'BUSINESS_USER_INACTIVE') {
          return res.json({
            ok: true,
            data: {
              status: 'inactive',
              message: 'Tu cuenta no está activa en este negocio.',
              step: 0,
              user_type: user.userType,
              user_is_active: false,
              is_business_owner: false,
              business_id: businessId,
              has_business: true,
              is_active: false
            }
          });
        }
        throw error;
      }

      const statusVersionKey = `tenant:${businessId}:business-status:version`;
      const statusVersion = await getCacheVersion(statusVersionKey);
      const cachedStatus = statusVersion !== null
        ? await getCache(statusCacheKey)
        : null;
      if (
        cachedStatus !== null &&
        cachedStatus.version === statusVersion
      ) {
        return res.json(cachedStatus.response);
      }

      const sendJson = res.json.bind(res);
      res.json = async body => {
        if (
          statusVersion !== null &&
          res.statusCode >= 200 &&
          res.statusCode < 300
        ) {
          await setCache(
            statusCacheKey,
            { version: statusVersion, response: body },
            BUSINESS_STATUS_CACHE_TTL_SECONDS
          );
        }
        return sendJson(body);
      };
    }

    const userId = user.userId;
    const email = user.email;

    console.log('🔑 Usuario autenticado:', { 
      userId, 
      email,
      userType: user.userType,
      role: user.role,
      schemaName: user.schemaName
    });

    if (isTenantEmployeeIdentity(user) && businessId) {
      const tenantSchema = quoteTenantSchema(req.schemaName || user.schemaName);
      if (!tenantSchema) {
        return res.status(403).json({ ok: false, message: 'Tenant context is invalid' });
      }

      const { rows: tenantUsers } = await query(
        `SELECT u.is_active, u.role_id, r.name AS role_name
         FROM ${tenantSchema}.users u
         LEFT JOIN ${tenantSchema}.roles r ON r.id = u.role_id
         WHERE u.id = $1
         LIMIT 1`,
        [userId]
      );
      if (tenantUsers.length === 0 || !tenantUsers[0].is_active) {
        return res.json({
          ok: true,
          data: {
            status: 'inactive',
            message: 'Tu cuenta de usuario está inactiva en el negocio.',
            step: 0,
            user_type: 'schema_employee',
            user_is_active: false,
            is_business_owner: false,
            has_business: false,
            is_active: false
          }
        });
      }

      const { rows: businesses } = await query(
        `SELECT b.id, b.name, b.slug, b.schema_name, b.is_active,
                COALESCE(s.status, 'no_subscription') AS subscription_status
         FROM public.businesses b
         LEFT JOIN public.subscriptions s ON s.business_id = b.id
         WHERE b.id = $1 AND b.schema_name = $2
         ORDER BY s.created_at DESC
         LIMIT 1`,
        [businessId, tenantSchema.slice(1, -1)]
      );
      const business = businesses[0];
      if (!business || !business.is_active) {
        return res.json({
          ok: true,
          data: {
            status: 'inactive',
            message: 'El negocio no está activo.',
            step: 0,
            user_type: 'schema_employee',
            user_is_active: true,
            is_business_owner: false,
            business_id: businessId,
            schema_name: req.schemaName,
            has_business: Boolean(business),
            is_active: false
          }
        });
      }

      const subscriptionStatus = business.subscription_status;
      const status = subscriptionStatus === 'suspended'
        ? 'suspended'
        : subscriptionStatus === 'inactive'
          ? 'inactive'
        : subscriptionStatus === 'pending_activation'
          ? 'provisioned'
          : 'active';
      return res.json({
        ok: true,
        data: {
          status,
          message: status === 'active'
            ? 'El negocio está activo y tu cuenta tiene acceso.'
            : 'La suscripción del negocio requiere atención.',
          step: status === 'active' ? 4 : status === 'inactive' ? 0 : 3,
          user_type: 'schema_employee',
          user_is_active: true,
          is_business_owner: false,
          business_id: business.id,
          business_name: business.name,
          business_slug: business.slug,
          business_active: business.is_active,
          schema_name: business.schema_name,
          role: {
            id: tenantUsers[0].role_id,
            name: tenantUsers[0].role_name || 'Sin rol'
          },
          branch_id: user.branchId || null,
          subscription_status: subscriptionStatus,
          has_business: true,
          is_active: status === 'active',
          is_suspended: status === 'suspended',
          is_pending: status === 'provisioned',
          is_provisioned: status === 'provisioned'
        }
      });
    }

    // ============================================================
    // PASO 1: VERIFICAR SI EL USUARIO ESTÁ EN public.users
    // ============================================================
    const { rows: publicUserRows } = await query(`
      SELECT 
        u.id,
        u.email,
        u.first_name,
        u.last_name,
        u.document_number,
        u.is_active,
        u.email_verified
      FROM public.users u
      WHERE u.id = $1 OR u.email = $2
      LIMIT 1
    `, [userId, email]);

    const isPublicUser = publicUserRows.length > 0;
    console.log(`[BUSINESS-STATUS] Identidad ${isPublicUser ? 'encontrada' : 'no encontrada'} en public.users`);

    // ============================================================
    // CASO 1: USUARIO EN public.users → OWNER O MIEMBRO DE NEGOCIO
    // ============================================================
    if (isPublicUser) {
      const publicUser = publicUserRows[0];
      
      // ✅ VALIDAR: Verificar si la cuenta pública está activa
      if (!publicUser.is_active) {
        return res.json({
          ok: true,
          data: {
            status: 'inactive',
            message: 'Tu cuenta de usuario está inactiva. Contacta al administrador.',
            step: 0,
            user_type: 'owner',
            has_business: false,
            is_active: false,
            is_pending: false,
            is_approved: false,
            is_rejected: false,
            is_provisioned: false,
            is_suspended: false,
            user_is_active: false
          }
        });
      }

      console.log('[BUSINESS-STATUS] Usuario de public.users activo:', publicUser.is_active);

      if (isOwnerIdentity(user) && requestedBusinessId) {
        if (!OWNER_BUSINESS_ID_PATTERN.test(String(requestedBusinessId))) {
          return res.status(400).json({
            ok: false,
            error: 'Invalid business id'
          });
        }

        const { rows: ownedBusinesses } = await query(
          `SELECT
             b.id,
             b.name,
             b.slug,
             b.is_active,
             latest_subscription.status AS subscription_status,
             latest_subscription.id AS subscription_id,
             latest_subscription.suspended_at AS subscription_suspended_at,
             latest_subscription.next_billing_at,
             latest_subscription.billing_period,
             latest_subscription.total_amount,
             latest_subscription.amount_monthly,
             latest_subscription.amount_annual,
             latest_subscription.discount_percentage
           FROM public.business_users bu
           JOIN public.businesses b ON b.id = bu.business_id
           LEFT JOIN LATERAL (
             SELECT s.id, s.status, s.suspended_at, s.next_billing_at,
                    s.billing_period, s.total_amount, s.amount_monthly,
                    s.amount_annual, s.discount_percentage
             FROM public.subscriptions s
             WHERE s.business_id = b.id
             ORDER BY s.created_at DESC
             LIMIT 1
           ) latest_subscription ON TRUE
           WHERE bu.user_id = $1
             AND bu.business_id = $2
             AND bu.is_owner = TRUE
             AND bu.is_active = TRUE
           LIMIT 1`,
          [publicUser.id, requestedBusinessId]
        );
        const ownedBusiness = ownedBusinesses[0];
        if (!ownedBusiness) {
          return res.status(404).json({
            ok: false,
            error: 'Owner business not found'
          });
        }

        const isSuspended =
          ownedBusiness.subscription_status === 'suspended' ||
          ownedBusiness.subscription_status === 'inactive' ||
          ownedBusiness.is_active === false;

        return res.json({
          ok: true,
          data: {
            status: isSuspended ? 'suspended' : 'active',
            message: isSuspended
              ? 'Esta empresa está suspendida por falta de pago.'
              : 'Esta empresa está activa.',
            user_type: 'owner',
            user_is_active: true,
            is_business_owner: true,
            business_id: ownedBusiness.id,
            business_name: ownedBusiness.name,
            business_slug: ownedBusiness.slug,
            business_active: ownedBusiness.is_active,
            business_status: isSuspended ? 'suspended' : 'active',
            subscription_id: ownedBusiness.subscription_id,
            subscription_status: ownedBusiness.subscription_status,
            next_billing_at: ownedBusiness.next_billing_at,
            billing_period: ownedBusiness.billing_period,
            total_amount: parseFloat(ownedBusiness.total_amount || 0),
            amount_monthly: parseFloat(ownedBusiness.amount_monthly || 0),
            amount_annual: parseFloat(ownedBusiness.amount_annual || 0),
            discount_percentage: parseFloat(ownedBusiness.discount_percentage || 0),
            suspension_reason: null,
            suspended_at: ownedBusiness.subscription_suspended_at || null,
            has_business: true,
            is_active: !isSuspended,
            is_suspended: isSuspended
          }
        });
      }

      // ✅ Verificar si es business_owner
      const { rows: ownerRows } = await query(`
        SELECT 
          bo.id,
          bo.user_id,
          bo.email,
          bo.first_name,
          bo.last_name,
          bo.document_number
        FROM public.business_owners bo
        WHERE bo.user_id = $1 OR bo.email = $2
        LIMIT 1
      `, [userId, email]);

      const isBusinessOwner = ownerRows.length > 0;
      console.log(
        `[BUSINESS-STATUS] ${isBusinessOwner ? 'business_owner encontrado' : 'sin registro business_owner'} para ${email}`
      );

      if (!isBusinessOwner) {
        const { rows: employeeBusinessRows } = await query(`
          SELECT
            b.id AS business_id,
            b.name AS business_name,
            b.slug AS business_slug,
            b.is_active AS business_active,
            b.is_verified,
            b.schema_name,
            bu.role_id,
            r.code AS role_code
          FROM public.business_users bu
          JOIN public.businesses b ON b.id = bu.business_id
          LEFT JOIN public.roles r ON r.id = bu.role_id
          WHERE bu.user_id = $1
            AND bu.is_active = TRUE
            AND b.is_active = TRUE
            AND b.is_verified = TRUE
            AND ($2::uuid IS NULL OR bu.business_id = $2)
          ORDER BY b.name
          LIMIT 1
        `, [publicUser.id, user.businessId || null]);

        if (employeeBusinessRows.length > 0) {
          const employeeBusiness = employeeBusinessRows[0];

          console.log('[BUSINESS-STATUS] Acceso de empleado validado:', {
            userId: publicUser.id,
            email,
            businessId: employeeBusiness.business_id,
            role: employeeBusiness.role_code
          });

          return res.json({
            ok: true,
            data: {
              status: 'active',
              message: 'Tu cuenta tiene acceso activo al negocio.',
              step: 4,
              user_type: 'employee',
              user_is_active: true,
              is_business_owner: false,
              business_id: employeeBusiness.business_id,
              business_name: employeeBusiness.business_name,
              business_slug: employeeBusiness.business_slug,
              business_active: employeeBusiness.business_active,
              is_verified: employeeBusiness.is_verified,
              schema_name: employeeBusiness.schema_name,
              role: employeeBusiness.role_code || 'employee',
              role_id: employeeBusiness.role_id,
              has_business: true,
              is_active: true,
              is_pending: false,
              is_approved: true,
              is_rejected: false,
              is_provisioned: false,
              is_suspended: false
            }
          });
        }
      }

      // Buscar su solicitud de registro
      const { rows: requestRows } = await query(`
        SELECT 
          brs.id AS request_id,
          brs.slug,
          brs.business_name,
          brs.status AS request_status,
          brs.requested_at,
          brs.reviewed_at,
          brs.provisioned_at,
          brs.rejection_reason,
          brs.provisioned_business_id,
          brs.owner_email,
          brs.owner_first_name,
          brs.owner_last_name,
          brs.owner_phone,
          brs.business_type_id,
          bt.name AS business_type_name
        FROM public.business_registration_requests brs
        LEFT JOIN public.business_types bt ON brs.business_type_id = bt.id
        WHERE brs.user_id = $1 OR brs.owner_email = $2
        ORDER BY brs.created_at DESC
        LIMIT 1
      `, [userId, email]);

      // Si no tiene solicitud
      if (requestRows.length === 0) {
        return res.json({
          ok: true,
          data: {
            status: 'no_request',
            message: 'No tienes ninguna solicitud de registro.',
            step: 0,
            user_type: 'owner',
            has_business: false,
            is_active: false,
            is_pending: true,
            is_approved: false,
            is_rejected: false,
            is_provisioned: false,
            is_suspended: false,
            user_is_active: true,
            is_business_owner: isBusinessOwner
          }
        });
      }

      const request = requestRows[0];
      const provisionedBusinessId = request.provisioned_business_id;

      // Obtener negocio y suscripción si existe
      let businessData = null;
      let subscriptionData = null;

      if (provisionedBusinessId) {
        const { rows: businessRows } = await query(`
          SELECT 
            b.id,
            b.name,
            b.slug,
            b.is_active,
            b.is_verified,
            b.schema_name,
            b.created_at,
            b.updated_at
          FROM public.businesses b
          WHERE b.id = $1
        `, [provisionedBusinessId]);

        if (businessRows.length > 0) {
          businessData = businessRows[0];

          const { rows: subRows } = await query(`
            SELECT 
              s.id AS subscription_id,
              s.status AS subscription_status,
              s.billing_period,
              s.total_amount,
              s.discount_percentage,
              s.next_billing_at,
              s.activated_at,
              s.suspended_at,
              s.amount_monthly,
              s.amount_annual,
              s.billing_day,
              s.created_at AS subscription_created_at,
              s.updated_at AS subscription_updated_at
            FROM public.subscriptions s
            WHERE s.business_id = $1
            ORDER BY s.created_at DESC
            LIMIT 1
          `, [provisionedBusinessId]);

          if (subRows.length > 0) {
            subscriptionData = subRows[0];
          }
        }
      }

      // Determinar estado final para OWNER
      let status = request.request_status;
      let step = 1;
      let stepDescription = '';

      if (request.request_status === 'pending') {
        status = 'pending';
        step = 1;
        stepDescription = 'Tu solicitud está siendo revisada por nuestro equipo. Te notificaremos cuando sea aprobada.';
      } else if (request.request_status === 'rejected') {
        status = 'rejected';
        step = 0;
        stepDescription = request.rejection_reason || 'Tu solicitud ha sido rechazada. Por favor contacta a soporte.';
      } else if (request.request_status === 'approved' && !subscriptionData) {
        status = 'approved';
        step = 2;
        stepDescription = '¡Tu negocio ha sido aprobado! El equipo de IDON se pondrá en contacto para coordinar tu suscripción.';
      } else if (request.request_status === 'approved' && subscriptionData) {
        if (subscriptionData.subscription_status === 'pending_activation') {
          status = 'provisioned';
          step = 3;
          stepDescription = 'Tu suscripción está pendiente de pago. Realiza el pago para activar tu negocio.';
        } else if (subscriptionData.subscription_status === 'active') {
          status = 'active';
          step = 4;
          stepDescription = '¡Tu negocio está activo! Disfruta de todas las funcionalidades de IDON.';
        } else if (subscriptionData.subscription_status === 'suspended') {
          status = 'suspended';
          step = 3;
          stepDescription = 'Tu suscripción ha sido suspendida. Realiza el pago pendiente para reactivarla.';
        } else {
          status = 'provisioned';
          step = 3;
          stepDescription = 'Tu suscripción está en proceso. Contacta a soporte si tienes dudas.';
        }
      } else if (request.request_status === 'provisioned') {
        if (!subscriptionData) {
          status = 'approved';
          step = 2;
          stepDescription = 'Tu negocio ha sido aprobado pero no tiene suscripción. Contacta a soporte.';
        } else if (subscriptionData.subscription_status === 'pending_activation') {
          status = 'provisioned';
          step = 3;
          stepDescription = 'Tu suscripción está pendiente de pago. Realiza el pago para activar tu negocio.';
        } else if (subscriptionData.subscription_status === 'active') {
          status = 'active';
          step = 4;
          stepDescription = '¡Tu negocio está activo! Disfruta de todas las funcionalidades de IDON.';
        } else if (subscriptionData.subscription_status === 'suspended') {
          status = 'suspended';
          step = 3;
          stepDescription = 'Tu suscripción ha sido suspendida. Realiza el pago pendiente para reactivarla.';
        } else {
          status = 'provisioned';
          step = 3;
          stepDescription = 'Tu suscripción está en proceso. Contacta a soporte si tienes dudas.';
        }
      } else {
        status = request.request_status;
        step = 1;
        stepDescription = 'Estado desconocido. Contacta a soporte.';
      }

      // ✅ Devolver respuesta para OWNER
      return res.json({
        ok: true,
        data: {
          status: status,
          step: step,
          message: stepDescription,
          user_type: 'owner',
          user_is_active: true,
          is_business_owner: isBusinessOwner,
          request_id: request.request_id,
          slug: request.slug,
          business_name: businessData?.name || request.business_name,
          business_type: request.business_type_name || null,
          request_status: request.request_status,
          rejection_reason: request.rejection_reason || null,
          requested_at: request.requested_at,
          reviewed_at: request.reviewed_at || null,
          provisioned_at: request.provisioned_at || null,
          owner: {
            email: request.owner_email,
            first_name: request.owner_first_name,
            last_name: request.owner_last_name,
            phone: request.owner_phone
          },
          business_id: businessData?.id || null,
          business_active: businessData?.is_active || false,
          is_verified: businessData?.is_verified || false,
          schema_name: businessData?.schema_name || null,
          subscription_id: subscriptionData?.subscription_id || null,
          subscription_status: subscriptionData?.subscription_status || null,
          billing_period: subscriptionData?.billing_period || null,
          billing_day: subscriptionData?.billing_day || null,
          total_amount: parseFloat(subscriptionData?.total_amount || 0),
          discount_percentage: parseFloat(subscriptionData?.discount_percentage || 0),
          amount_monthly: parseFloat(subscriptionData?.amount_monthly || 0),
          amount_annual: parseFloat(subscriptionData?.amount_annual || 0),
          next_billing_at: subscriptionData?.next_billing_at || null,
          activated_at: subscriptionData?.activated_at || null,
          suspended_at: subscriptionData?.suspended_at || null,
          subscription_created_at: subscriptionData?.subscription_created_at || null,
          has_business: !!businessData,
          has_subscription: !!subscriptionData,
          is_active: status === 'active',
          is_suspended: status === 'suspended',
          is_pending: status === 'pending',
          is_approved: status === 'approved',
          is_provisioned: status === 'provisioned',
          is_rejected: status === 'rejected'
        }
      });
    }

    // ============================================================
    // CASO 2: USUARIO NO ESTÁ EN public.users → BUSCAR EN ESQUEMA (COLABORADOR)
    // ============================================================
    console.log('👤 Usuario NO está en public.users, buscando en el esquema...');

    // ✅ Obtener el schemaName del token
    const schemaName = user.schemaName;
    
    if (!schemaName) {
      return res.json({
        ok: true,
        data: {
          status: 'no_request',
          message: 'No se encontró el esquema del negocio.',
          step: 0,
          user_type: 'unknown',
          has_business: false,
          is_active: false,
          is_pending: true,
          is_approved: false,
          is_rejected: false,
          is_provisioned: false,
          is_suspended: false,
          user_is_active: false
        }
      });
    }

    // ✅ Buscar usuario en el esquema
    // IMPORTANTE: NO usar r.code porque no existe en la tabla roles del esquema
    const { rows: schemaUserRows } = await query(`
      SELECT 
        u.id,
        u.email,
        u.first_name,
        u.last_name,
        u.is_active,
        u.role_id,
        r.name AS role_name
      FROM "${schemaName}".users u
      LEFT JOIN "${schemaName}".roles r ON u.role_id = r.id
      WHERE u.id = $1 OR u.email = $2
      LIMIT 1
    `, [userId, email]);

    if (schemaUserRows.length === 0) {
      console.warn(`⚠️ Usuario ${userId} no encontrado en esquema ${schemaName}`);
      return res.json({
        ok: true,
        data: {
          status: 'user_not_found',
          message: 'Usuario no encontrado en el negocio.',
          step: 0,
          user_type: 'schema_employee',
          has_business: false,
          is_active: false,
          is_pending: false,
          is_approved: false,
          is_rejected: false,
          is_provisioned: false,
          is_suspended: false,
          user_is_active: false,
          schema_name: schemaName
        }
      });
    }

    const schemaUser = schemaUserRows[0];
    const userIsActive = schemaUser.is_active === true;

    console.log(`✅ Usuario encontrado en esquema ${schemaName}`, {
      id: schemaUser.id,
      email: schemaUser.email,
      is_active: schemaUser.is_active,
      role: schemaUser.role_name
    });

    // ✅ VALIDAR: Verificar si el usuario colaborador está activo
    if (!userIsActive) {
      return res.json({
        ok: true,
        data: {
          status: 'inactive',
          message: 'Tu cuenta de usuario está inactiva en el negocio. Contacta al administrador.',
          step: 0,
          user_type: 'schema_employee',
          has_business: false,
          is_active: false,
          is_pending: false,
          is_approved: false,
          is_rejected: false,
          is_provisioned: false,
          is_suspended: false,
          user_is_active: false,
          schema_name: schemaName,
          role: {
            id: schemaUser.role_id,
            name: schemaUser.role_name || 'Sin rol'
          }
        }
      });
    }

    // ✅ Buscar el negocio asociado al esquema
    const { rows: businessRows } = await query(`
      SELECT 
        b.id,
        b.name,
        b.slug,
        b.is_active,
        b.is_verified,
        b.schema_name,
        s.status AS subscription_status,
        s.next_billing_at,
        s.total_amount,
        s.amount_monthly,
        s.amount_annual,
        s.billing_period
      FROM public.businesses b
      LEFT JOIN public.subscriptions s ON s.business_id = b.id
      WHERE b.schema_name = $1
      LIMIT 1
    `, [schemaName]);

    if (businessRows.length === 0) {
      console.warn(`⚠️ No se encontró negocio para el esquema ${schemaName}`);
      return res.json({
        ok: true,
        data: {
          status: 'no_business',
          message: 'No se encontró el negocio asociado.',
          step: 0,
          user_type: 'schema_employee',
          has_business: false,
          is_active: false,
          is_pending: false,
          is_approved: false,
          is_rejected: false,
          is_provisioned: false,
          is_suspended: false,
          user_is_active: true,
          schema_name: schemaName,
          role: {
            id: schemaUser.role_id,
            name: schemaUser.role_name || 'Sin rol'
          }
        }
      });
    }

    const business = businessRows[0];

    console.log('🏢 Negocio encontrado:', {
      id: business.id,
      name: business.name,
      is_active: business.is_active,
      subscription_status: business.subscription_status
    });

    // ✅ Validar estado del negocio para COLABORADOR
    const isBusinessActive = business.is_active === true;
    const isSubscriptionActive = business.subscription_status === 'active';

    let status = 'pending';
    let step = 1;
    let stepDescription = '';

    if (isBusinessActive && isSubscriptionActive) {
      // ✅ NEGOCIO ACTIVO - Acceso permitido
      status = 'active';
      step = 4;
      stepDescription = '¡El negocio está activo! Disfruta de todas las funcionalidades.';
    } else if (isBusinessActive && business.subscription_status === 'suspended') {
      status = 'suspended';
      step = 3;
      stepDescription = 'La suscripción del negocio está suspendida. Contacta al administrador.';
    } else if (isBusinessActive && business.subscription_status === 'pending_activation') {
      status = 'provisioned';
      step = 3;
      stepDescription = 'La suscripción está pendiente de pago. Contacta al administrador.';
    } else if (!isBusinessActive) {
      status = 'pending';
      step = 1;
      stepDescription = 'El negocio no está activo. Contacta al administrador.';
    } else {
      status = 'pending';
      step = 1;
      stepDescription = 'El negocio está en proceso de activación.';
    }

    // ✅ Devolver respuesta para COLABORADOR
    return res.json({
      ok: true,
      data: {
        status: status,
        step: step,
        message: stepDescription,
        user_type: 'schema_employee',
        user_is_active: true,
        business_id: business.id,
        business_name: business.name,
        business_slug: business.slug,
        business_active: business.is_active,
        is_verified: business.is_verified,
        schema_name: business.schema_name,
        role: {
          id: schemaUser.role_id,
          name: schemaUser.role_name || 'Sin rol'
        },
        subscription_status: business.subscription_status,
        next_billing_at: business.next_billing_at,
        total_amount: parseFloat(business.total_amount || 0),
        amount_monthly: parseFloat(business.amount_monthly || 0),
        amount_annual: parseFloat(business.amount_annual || 0),
        billing_period: business.billing_period || null,
        has_business: true,
        has_subscription: !!business.subscription_status,
        is_active: status === 'active',
        is_suspended: status === 'suspended',
        is_pending: status === 'pending',
        is_provisioned: status === 'provisioned'
      }
    });

  } catch (error) {
    console.error('Error en /my-status:', error);
    res.status(500).json({
      ok: false,
      error: 'Error al obtener el estado del negocio',
      detail: error.message
    });
  }
});

// =====================================================
// ENDPOINT ORIGINAL: GET /api/business-status
// =====================================================
router.get('/', async (req, res, next) => {
  try {
    const user = getUserFromToken(req);
    if (!user) {
      return res.status(401).json({ ok: false, message: 'No autenticado' });
    }

    const userId = user.userId;
    const schemaName = user.schemaName;

    // Si tiene schemaName, buscar directamente en el esquema
    if (schemaName) {
      const { rows: schemaUserRows } = await query(`
        SELECT u.id, u.email, u.first_name, u.last_name, u.is_active
        FROM "${schemaName}".users u
        WHERE u.id = $1 OR u.email = $2
        LIMIT 1
      `, [userId, user.email]);

      if (schemaUserRows.length > 0) {
        const schemaUser = schemaUserRows[0];
        
        const { rows: businessRows } = await query(`
          SELECT b.id, b.name, b.slug, b.is_active, b.schema_name,
                 s.status AS subscription_status
          FROM public.businesses b
          LEFT JOIN public.subscriptions s ON s.business_id = b.id
          WHERE b.schema_name = $1
          LIMIT 1
        `, [schemaName]);

        if (businessRows.length > 0) {
          const biz = businessRows[0];
          return res.json({
            ok: true,
            status: biz.is_active && biz.subscription_status === 'active' ? 'approved' : 'suspended',
            business: {
              id: biz.id,
              name: biz.name,
              slug: biz.slug,
              type: 'Negocio',
              subscription_status: biz.subscription_status,
              role: schemaUser.role_id ? 'employee' : 'user'
            }
          });
        }
      }
    }

    // Si no tiene schemaName o no se encontró, buscar en business_users
    const { rows: bizRows } = await query(`
      SELECT
        b.id         AS business_id,
        b.name       AS business_name,
        b.slug,
        b.is_active,
        bt.name      AS business_type,
        s.status     AS subscription_status,
        s.next_billing_at,
        s.total_amount,
        s.discount_percentage,
        bu.role_id,
        r.code       AS role_code
      FROM public.business_users bu
      JOIN public.businesses b  ON bu.business_id = b.id
      JOIN public.business_types bt ON b.business_type_id = bt.id
      LEFT JOIN public.subscriptions s ON s.business_id = b.id
      LEFT JOIN public.roles r ON bu.role_id = r.id
      WHERE bu.user_id = $1
      LIMIT 1
    `, [userId]);

    if (bizRows.length > 0) {
      const biz = bizRows[0];

      if (!biz.is_active || biz.subscription_status === 'suspended') {
        return res.json({
          ok: true,
          status: 'suspended',
          message: 'Tu negocio está suspendido por falta de pago. Contacta al administrador.',
          business: {
            id:    biz.business_id,
            name:  biz.business_name,
            slug:  biz.slug,
            type:  biz.business_type,
          },
          subscription: {
            totalAmount: parseFloat(biz.total_amount || 0),
            discountPercentage: parseFloat(biz.discount_percentage || 0)
          }
        });
      }

      return res.json({
        ok: true,
        status: 'approved',
        business: {
          id:                  biz.business_id,
          name:                biz.business_name,
          slug:                biz.slug,
          type:                biz.business_type,
          subscription_status: biz.subscription_status,
          next_billing_at:     biz.next_billing_at,
          role:                biz.role_code,
        },
        subscription: {
          totalAmount: parseFloat(biz.total_amount || 0),
          discountPercentage: parseFloat(biz.discount_percentage || 0)
        }
      });
    }

    const { rows: reqRows } = await query(`
      SELECT brr.status, brr.business_name, brr.rejection_reason, bt.name AS business_type
      FROM public.business_registration_requests brr
      LEFT JOIN public.business_types bt ON brr.business_type_id = bt.id
      WHERE brr.user_id = $1
      ORDER BY brr.requested_at DESC
      LIMIT 1
    `, [userId]);

    if (reqRows.length === 0) {
      return res.json({ ok: true, status: 'no_request' });
    }

    const req_ = reqRows[0];

    if (req_.status === 'rejected') {
      return res.json({
        ok: true,
        status: 'rejected',
        message: req_.rejection_reason || 'Tu solicitud fue rechazada.',
        business: { name: req_.business_name, type: req_.business_type },
      });
    }

    return res.json({
      ok: true,
      status: 'pending',
      business: { name: req_.business_name, type: req_.business_type },
    });

  } catch (error) {
    console.error('Error en /:', error);
    next(error);
  }
});

// =====================================================
// ENDPOINT ORIGINAL: GET /api/business-status/my-businesses
// =====================================================
router.get('/my-businesses', async (req, res, next) => {
  try {
    const user = getUserFromToken(req);
    if (!user) {
      return res.status(401).json({ ok: false, message: 'No autenticado' });
    }

    const userId = user.userId;

    if (user.userType === 'schema_employee' || user.userSource === 'schema') {
      const schemaName = user.schemaName;
      const { rows } = await query(`
        SELECT b.id, b.name, b.slug,
               b.schema_name AS "schemaName",
               b.is_active   AS "isActive",
               bt.name       AS type,
               s.status      AS subscription_status,
               s.next_billing_at
        FROM public.businesses b
        JOIN public.business_types bt  ON b.business_type_id = bt.id
        LEFT JOIN public.subscriptions s ON s.business_id = b.id
        WHERE b.schema_name = $1
      `, [schemaName]);
      return res.json({ ok: true, businesses: rows });
    }

    const { rows } = await query(`
      SELECT
        b.id,
        b.name,
        b.slug,
        b.schema_name        AS "schemaName",
        b.is_active          AS "isActive",
        bt.name              AS type,
        s.status             AS subscription_status,
        s.next_billing_at,
        r.code               AS role
      FROM public.business_users bu
      JOIN public.businesses b       ON bu.business_id = b.id
      JOIN public.business_types bt  ON b.business_type_id = bt.id
      LEFT JOIN public.subscriptions s ON s.business_id = b.id
      LEFT JOIN public.roles r         ON bu.role_id = r.id
      WHERE bu.user_id = $1
      ORDER BY b.name ASC
    `, [userId]);

    res.json({ ok: true, businesses: rows });
  } catch (e) {
    console.error('Error en /my-businesses:', e);
    next(e);
  }
});

// =====================================================
// ENDPOINT: GET /api/business-status/navigation
// =====================================================
router.get('/navigation', async (req, res, next) => {
  try {
    const user = getUserFromToken(req);
    if (!user) {
      return res.status(401).json({ ok: false, message: 'No autenticado' });
    }

    const ownerIdentity = isOwnerIdentity(user);
    const userId = user.userId;
    const context = await resolveTenantContext(req);
    const businessId = context.businessId;
    const role = String(user.roleCode || user.role || user.userType || 'unknown');
    const [navigationVersion, globalNavigationVersion] = await Promise.all([
      getCacheVersion(`tenant:${businessId}:nav:version`),
      getCacheVersion(GLOBAL_NAVIGATION_VERSION_KEY),
    ]);
    const cacheKey = navigationVersion !== null && globalNavigationVersion !== null
      ? navigationCacheKey(
        businessId,
        navigationVersion,
        globalNavigationVersion,
        userId,
        role,
        ownerIdentity
      )
      : null;

    if (cacheKey) {
      const cachedNavigation = await getCache(cacheKey);
      if (cachedNavigation !== null) {
        return res.json(cachedNavigation);
      }
    }

    const sendNavigation = async response => {
      if (cacheKey) {
        await setCache(cacheKey, response, NAVIGATION_CACHE_TTL_SECONDS);
      }
      return res.json(response);
    };

    let inboxAccess = { canView: false };

    // ─── FUNCIÓN PARA CONSTRUIR PÁGINAS (SOLO FEATURES) ───
    const buildModulePages = (
      mod,
      featureRows,
      permissions,
      ownerHasFullAccess = false,
      extraReadFeatureCodes = []
    ) => {
      const basePath = `/app/${mod.code}`;

      return featureRows.flatMap(feature => {
        const rawActions = getNavigationActions(permissions, feature, ownerHasFullAccess);
        if (
          extraReadFeatureCodes.includes(feature.code) &&
          !rawActions.includes('read')
        ) rawActions.push('read');
        const pageCode = feature.code === 'inventory.recipes'
          ? 'inventory.composite_products'
          : feature.code;
        const pageConfig = getPagePermissionConfig(pageCode);
        const actions = rawActions.filter(action =>
          pageConfig.supportedActions.includes(action)
        );
        if (!actions.includes('read')) return [];
        return [{
          id: feature.id,
            code: pageCode,
          name: feature.name || feature.code,
          icon_code: feature.icon_code,
            path: `${basePath}/${pageCode}`,
          supportedActions: pageConfig.supportedActions,
          specialActions: pageConfig.specialActions,
          permissions: {
            canView: actions.includes('read'),
            canCreate: actions.includes('create'),
            canEdit: actions.includes('update'),
            canDelete: actions.includes('delete'),
          },
        }];
      });
    };

    // ── Empleados de esquema (nivel 3) ──────────────────────────────────────
    if (isTenantEmployeeIdentity(user)) {
      const schemaName = context.schemaName;

      let roleId = null, roleName = 'employee', rolePermissions = [];
      try {
        const { rows: tenantUser } = await query(`
          SELECT u.role_id, r.name AS role_name, r.permissions
          FROM "${schemaName}".users u
          LEFT JOIN "${schemaName}".roles r ON u.role_id = r.id
          WHERE u.id = $1
          LIMIT 1
        `, [userId]);
        if (tenantUser.length > 0) {
          roleId   = tenantUser[0].role_id;
          roleName = tenantUser[0].role_name || 'employee';
          rolePermissions = tenantUser[0].permissions;
        }
      } catch (e) {}

      const { rows: businessMemberships } = await query(
        `SELECT bu.is_owner AS "isOwner",
                r.code AS "roleCode",
                r.name AS "roleName"
         FROM public.business_users bu
         LEFT JOIN public.roles r ON r.id = bu.role_id
         WHERE bu.business_id = $1 AND bu.user_id = $2 AND bu.is_active = TRUE
         LIMIT 1`,
        [context.businessId, userId]
      );
      const businessMembership = businessMemberships[0];
      const notificationAdminAccess = ownerIdentity ||
        businessMembership?.isOwner === true ||
        isBusinessAdminRole(businessMembership?.roleCode) ||
        isBusinessAdminRole(businessMembership?.roleName) ||
        isBusinessAdminRole(roleName);
      const cashierTreasuryReadDenied = [
        businessMembership?.roleCode,
        businessMembership?.roleName,
        roleName,
      ].some(isCashierRole);

      const allModules = await loadNavigationModules(null, schemaName);
      if (hasNavigationFeature(allModules, 'inbox', 'inbox.view')) {
        inboxAccess = await getInboxRoleCapabilities({
          businessId,
          schemaName,
          userId,
        });
      }

      const menuModules = [];
      for (const mod of allModules) {
        const bizFeatures = mod.features;

        const notificationFullAccess = mod.code === 'notifications' && notificationAdminAccess;
        const inboxFullAccess = mod.code === 'inbox' && inboxAccess.canView;
        let allowedFeatures = notificationFullAccess
          ? bizFeatures
          : getNavigationFeatures(
            bizFeatures,
            rolePermissions,
            ownerIdentity || inboxFullAccess
          );
        if (mod.code === 'inbox') {
          allowedFeatures = allowedFeatures.filter(feature =>
            feature.code !== 'inbox.view' || inboxAccess.canView
          );
        }
        const treasuryAdminReadFeatures = notificationAdminAccess && mod.code === 'accounting'
          ? ['treasury.reconcile_business']
          : [];
        if (treasuryAdminReadFeatures.length) {
          const consolidationFeature = bizFeatures.find(feature =>
            feature.code === 'treasury.reconcile_business'
          );
          if (consolidationFeature && !allowedFeatures.some(feature =>
            feature.code === consolidationFeature.code
          )) {
            allowedFeatures = [...allowedFeatures, consolidationFeature];
          }
        }
        if (cashierTreasuryReadDenied) {
          allowedFeatures = allowedFeatures.filter(feature =>
            feature.code !== 'treasury.reconcile_business'
          );
        }

        const pages = buildModulePages(
          mod,
          allowedFeatures,
          rolePermissions,
          ownerIdentity || notificationFullAccess || inboxFullAccess,
          treasuryAdminReadFeatures
        );
        // ✅ SOLO agregar módulo si tiene páginas (features)
        if (pages.length > 0) {
          menuModules.push({
            id: mod.id, 
            code: mod.code, 
            name: mod.name, 
            icon: mod.icon,
            icon_code: mod.icon_code,
            features: allowedFeatures.map(f => f.code),
            pages,
          });
        }
      }

      return sendNavigation({
        ok: true,
        data: {
          role: { id: roleId, code: roleName.toLowerCase(), name: roleName },
          modules: menuModules,
        },
      });
    }

    // ── Dueño / empleado público (nivel 1 y 2) ──────────────────────────────
    let userBiz;
    let userRolePermissions = [];

    const ownerMembershipFilter = ownerIdentity
      ? 'AND bu.is_owner = TRUE AND bu.is_active = TRUE'
      : '';
    const { rows } = await query(`
      SELECT bu.business_id, bu.is_owner,
             r.id AS role_id, r.code AS role_code, r.name AS role_name, r.permissions
      FROM public.business_users bu
      LEFT JOIN public.roles r ON bu.role_id = r.id
      WHERE bu.user_id = $1 AND bu.business_id = $2 ${ownerMembershipFilter}
      LIMIT 1
    `, [userId, businessId]);
    userBiz = rows;
    if (rows.length > 0) {
      userRolePermissions = rows[0].permissions;
    }

    console.log('[NAV] business_id usado:', userBiz[0]?.business_id);

    if (userBiz.length === 0) {
      return sendNavigation({ ok: true, data: { role: null, modules: [] } });
    }

    const { business_id, is_owner, role_id, role_code, role_name } = userBiz[0];
    const tenantSchema = quoteTenantSchema(context.schemaName);
    let tenantRoleName = null;

    if (tenantSchema) {
      try {
        const { rows: tenantRoleRows } = await query(
          `SELECT r.name AS role_name, r.permissions
           FROM ${tenantSchema}.users u
           JOIN ${tenantSchema}.roles r ON r.id = u.role_id
           WHERE u.id = $1
           LIMIT 1`,
          [userId]
        );

        if (tenantRoleRows.length > 0) {
          userRolePermissions = tenantRoleRows[0].permissions;
          tenantRoleName = tenantRoleRows[0].role_name;
          console.log('[NAV] Permisos cargados desde el rol del tenant');
        }
      } catch (error) {
        console.warn('[NAV] No se pudieron cargar permisos del tenant:', error.message);
      }
    }

    // ─── OBTENER MÓDULOS ACTIVOS ──────────────────────────────────────────
    const modules = await loadNavigationModules(business_id);
    if (hasNavigationFeature(modules, 'inbox', 'inbox.view')) {
      inboxAccess = await getInboxRoleCapabilities({
        businessId,
        schemaName: context.schemaName,
        userId,
      });
    }
    const notificationAdminAccess = ownerIdentity ||
      is_owner === true ||
      isBusinessAdminRole(role_code) ||
      isBusinessAdminRole(role_name) ||
      isBusinessAdminRole(tenantRoleName);
    const cashierTreasuryReadDenied = [
      role_code,
      role_name,
      tenantRoleName,
    ].some(isCashierRole);

    console.log('[NAV] Módulos activos:', modules.map(m => m.code));

    const menuModules = [];
    for (const mod of modules) {
      const featureRows = mod.features;

      console.log(`[NAV] Módulo ${mod.code} → features: [${featureRows.map(f => f.code).join(', ')}]`);

      const notificationFullAccess = mod.code === 'notifications' && notificationAdminAccess;
      const inboxFullAccess = mod.code === 'inbox' && inboxAccess.canView;
      let allowedFeatures = notificationFullAccess
        ? featureRows
        : getNavigationFeatures(
          featureRows,
          userRolePermissions,
          ownerIdentity || inboxFullAccess
        );
      if (mod.code === 'inbox') {
        allowedFeatures = allowedFeatures.filter(feature =>
          feature.code !== 'inbox.view' || inboxAccess.canView
        );
      }
      const treasuryAdminReadFeatures = notificationAdminAccess && mod.code === 'accounting'
        ? ['treasury.reconcile_business']
        : [];
      if (treasuryAdminReadFeatures.length) {
        const consolidationFeature = featureRows.find(feature =>
          feature.code === 'treasury.reconcile_business'
        );
        if (consolidationFeature && !allowedFeatures.some(feature =>
          feature.code === consolidationFeature.code
        )) {
          allowedFeatures = [...allowedFeatures, consolidationFeature];
        }
      }
      if (cashierTreasuryReadDenied) {
        allowedFeatures = allowedFeatures.filter(feature =>
          feature.code !== 'treasury.reconcile_business'
        );
      }

      const pages = buildModulePages(
        mod,
        allowedFeatures,
        userRolePermissions,
        ownerIdentity || notificationFullAccess || inboxFullAccess,
        treasuryAdminReadFeatures
      );
      // ✅ SOLO agregar módulo si tiene páginas (features)
      if (pages.length > 0) {
        menuModules.push({
          id: mod.id, 
          code: mod.code, 
          name: mod.name,
          icon: mod.icon, 
          icon_code: mod.icon_code,
          features: allowedFeatures.map(f => f.code), 
          pages,
        });
      }
    }

    console.log('[NAV] Módulos finales:', menuModules.map(m => m.code));

    return sendNavigation({
      ok: true,
      data: {
        role: {
          id: role_id,
          code: ownerIdentity ? 'owner' : role_code,
          name: ownerIdentity ? 'Dueño' : role_name,
        },
        modules: menuModules,
      },
    });
  } catch (e) {
    console.error('Error en /navigation:', e);
    next(e);
  }
});

export default router;