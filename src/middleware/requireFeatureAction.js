import { query } from '../config/database.js';
import { resolveTenantContext } from '../utils/tenantHelper.js';
import {
  hasFeatureAction,
  PERMISSION_ACTIONS,
} from '../utils/permissions.js';
import { errorResponse } from '../utils/response.js';
import { recordSecurityEvent } from '../services/securityEventService.js';
import logger from '../utils/logger.js';

const forbidden = (res, message = 'Permission denied') =>
  res.status(403).json(errorResponse(message, 403));

function isAdministratorRole(role) {
  const identity = String(role || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .trim();
  return /(^|\s)(admin|administrator|administrador)(\s|$)/.test(identity);
}

async function denyFeatureAccess(req, res, featureRefs, action, reason) {
  try {
    await recordSecurityEvent({
      req,
      eventType: 'ACCESS_DENIED',
      subtype: 'UNAUTHORIZED_ACCESS',
      severity: 'WARNING',
      businessId: req.businessId,
      schemaName: req.schemaName,
      module: 'feature',
      feature: featureRefs.join(','),
      action,
      statusCode: 403,
      details: { reason },
      escalationThreshold: 3,
      notificationThreshold: 1,
      notification: {
        title: 'Acceso no autorizado',
        message: 'Se detectó un intento de acceso sin permiso a una funcionalidad.',
        requiredPermissionGroups: [['core.audit_log']],
      },
    });
  } catch (error) {
    logger.error({ err: error, featureRefs, action }, 'No se pudo registrar el acceso denegado');
  }
  return forbidden(res, reason);
}

export async function loadCurrentRole(req) {
  const context = await resolveTenantContext(req);
  const userId = req.user?.userId || req.user?.id;
  if (!userId) return null;

  const { rows: memberships } = await query(
    `SELECT bu.is_owner, r.code AS role_code, r.name AS role_name, r.permissions
     FROM public.business_users bu
     LEFT JOIN public.roles r ON r.id = bu.role_id
     WHERE bu.business_id = $1 AND bu.user_id = $2 AND bu.is_active = TRUE
     LIMIT 1`,
    [context.businessId, userId]
  );
  const membership = memberships[0] || null;

  if (membership?.is_owner === true) {
    return {
      permissions: membership.permissions,
      roleCode: 'owner',
      roleName: membership.role_name || 'Owner',
      isOwner: true,
    };
  }

  const { rows: tenantUsers } = await query(
    `SELECT r.name AS role_name, r.permissions
     FROM "${context.schemaName}".users u
     LEFT JOIN "${context.schemaName}".roles r ON r.id = u.role_id
     WHERE u.id = $1
     LIMIT 1`,
    [userId]
  );
  const tenantRole = tenantUsers[0] || null;
  const roleName = tenantRole?.role_name || membership?.role_name || '';
  const roleCode = tenantRole?.role_name
    ? tenantRole.role_name.toLowerCase()
    : membership?.role_code || roleName.toLowerCase();
  return {
    permissions: tenantRole ? tenantRole.permissions : membership?.permissions,
    roleCode,
    roleName,
    isOwner: membership?.is_owner === true,
  };
}

export function requireAnyFeatureAction(
  featureRefs,
  action,
  {
    optional = false,
    requireAccountingSriScopeRequest = false,
    administratorBypass = false,
  } = {}
) {
  if (
    !Array.isArray(featureRefs) ||
    featureRefs.length === 0 ||
    featureRefs.some(ref => typeof ref !== 'string' || !ref) ||
    !PERMISSION_ACTIONS.includes(action)
  ) {
    throw new TypeError('A valid feature reference and permission action are required');
  }

  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json(errorResponse('Authentication required', 401));
    }

    try {
      const context = await resolveTenantContext(req);
      const role = await loadCurrentRole(req);
      if (!role) {
        return optional
          ? next()
          : denyFeatureAccess(req, res, featureRefs, action, 'Permission denied');
      }

      const { rows: activeFeatures } = await query(
        `SELECT f.id::text AS id, f.code
         FROM public.business_features bf
         JOIN public.features f ON f.id = bf.feature_id
         JOIN public.modules m ON m.id = f.module_id AND m.is_active = TRUE
         JOIN public.business_modules bm
           ON bm.business_id = bf.business_id
          AND bm.module_id = f.module_id
          AND bm.is_active = TRUE
         WHERE bf.business_id = $1
           AND bf.is_active = TRUE
           AND f.is_active = TRUE
           AND (f.id::text = ANY($2::text[]) OR f.code = ANY($2::text[]))`,
        [context.businessId, featureRefs]
      );
      if (activeFeatures.length === 0) {
        return optional
          ? next()
          : denyFeatureAccess(req, res, featureRefs, action, 'Feature not enabled');
      }

      const accountingSriFeatureRequested = action === 'read' &&
        featureRefs.includes('accounting.sri') &&
        (!requireAccountingSriScopeRequest || req.query?.accounting_sri_scope === '1');
      const hasAccountingSriRead = accountingSriFeatureRequested &&
        activeFeatures.some(feature =>
          feature.code === 'accounting.sri' &&
          (hasFeatureAction(role.permissions, feature.id, 'read') ||
            hasFeatureAction(role.permissions, feature.code, 'read'))
        );
      if (hasAccountingSriRead) req.accountingSriRead = true;

      const isAdministrator = isAdministratorRole(role.roleCode || role.roleName);
      if (role.isOwner || (administratorBypass && isAdministrator)) return next();

      const allowed = activeFeatures.some(feature =>
        hasFeatureAction(role.permissions, feature.id, action) ||
        hasFeatureAction(role.permissions, feature.code, action)
      );
      if (!allowed) {
        return optional
          ? next()
          : denyFeatureAccess(req, res, featureRefs, action, 'Permission denied');
      }

      return next();
    } catch (error) {
      if (error.status) {
        return res.status(error.status).json(errorResponse(error.message, error.status));
      }
      return next(error);
    }
  };
}

export function requireFeatureAction(featureRef, action, options) {
  return requireAnyFeatureAction([featureRef], action, options);
}

export function requireEinvoicingPageRead(featureRef) {
  return requireAnyFeatureAction([featureRef, 'accounting.sri'], 'read');
}

export function optionalAccountingSriReadScope({ requireExplicitRequest = false } = {}) {
  return requireAnyFeatureAction(['accounting.sri'], 'read', {
    optional: true,
    requireAccountingSriScopeRequest: requireExplicitRequest,
  });
}

export async function requireTenantRoleAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json(errorResponse('Authentication required', 401));
  }

  try {
    const role = await loadCurrentRole(req);
    const identity = String(role?.roleCode || role?.roleName || '').toLowerCase();
    if (!role || (!role.isOwner && identity !== 'admin' && identity !== 'owner')) {
      return denyFeatureAccess(
        req,
        res,
        ['core.roles'],
        'update',
        'Owner or admin role required'
      );
    }
    return next();
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json(errorResponse(error.message, error.status));
    }
    return next(error);
  }
}
