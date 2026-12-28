import { verifyToken } from '../services/authService.js';
import { resolveTenantContext } from '../utils/tenantHelper.js';
import { errorResponse } from '../utils/response.js';
import logger from '../utils/logger.js';
import { recordSecurityEvent } from '../services/securityEventService.js';
import { getAccessToken } from '../utils/authCookies.js';
import {
  clearBranchContext,
  revalidateBranchContext,
} from '../utils/branchContext.js';

const hasOwnerIdentity = decoded =>
  decoded.isOwner === true ||
  decoded.is_owner === true ||
  [decoded.roleCode, decoded.role, decoded.userType]
    .some(value => typeof value === 'string' && value.toLowerCase() === 'owner');

const isOwnerBusinessWideRequest = req => {
  const path = req.originalUrl?.split('?')[0] || '';
  const inboxOwnerContext = req.user?.isOwner === true &&
    (path === '/api/inbox' || path.startsWith('/api/inbox/')) &&
    typeof req.query?.businessId === 'string';
  return req.user?.isOwner === true && (
    req.headers['x-owner-context'] === 'true' || inboxOwnerContext
  );
};

async function recordDeniedRequest(req, eventType, details = {}, context = {}) {
  try {
    await recordSecurityEvent({
      req,
      eventType,
      subtype: details.subtype || eventType,
      severity: 'WARNING',
      businessId: context.businessId || null,
      schemaName: context.schemaName || null,
      module: context.module || null,
      feature: context.feature || null,
      action: req.method?.toLowerCase() || null,
      statusCode: context.statusCode || 403,
      details,
      notification: context.notification || null,
    });
  } catch (error) {
    logger.error({ err: error, eventType }, 'No se pudo registrar el rechazo de seguridad');
  }
}

export {
  branchContextMiddleware,
  createBranchContextMiddleware,
} from './branchContext.js';

export const authMiddleware = async (req, res, next) => {
  // ✅ Excluir rutas de autenticación que NO necesitan token
  if (req.path === '/refresh' || req.path === '/login' || req.path === '/register') {
    return next();
  }

  try {
    const token = getAccessToken(req);
    if (!token) {
      await recordDeniedRequest(req, 'AUTH_TOKEN_INVALID', {
        subtype: 'MISSING_AUTHENTICATION',
      }, { statusCode: 401 });
      return res.status(401).json(errorResponse('Authorization token required', 401));
    }

    const decoded = verifyToken(token);

    const userId = decoded.userId || decoded.id;
    req.auth = decoded;
    req.user = {
      id:         userId,
      userId,
      businessId: decoded.businessId || decoded.business_id || null,
      branchId:   decoded.branchId,
      emissionPointId: decoded.emissionPointId,
      schemaName: decoded.schemaName || null,
      roleCode:   decoded.roleCode,
      role:       decoded.role,
      userType:   decoded.userType,
      userSource: decoded.userSource,
      isOwner:    hasOwnerIdentity(decoded),
      email:      decoded.email,
      firstName:  decoded.firstName,
      lastName:   decoded.lastName,
    };

    next();
  } catch (error) {
    await recordDeniedRequest(req, 'AUTH_TOKEN_INVALID', {
      subtype: 'INVALID_TOKEN',
    }, { statusCode: 401 });
    res.status(401).json(errorResponse(error.message, 401));
  }
};

export const optionalAuthMiddleware = (req, res, next) => {
  try {
    const token = getAccessToken(req);
    if (token) {
      const decoded = verifyToken(token);
      const userId = decoded.userId || decoded.id;
      req.auth = decoded;
      req.user = {
        id:         userId,
        userId,
        businessId: decoded.businessId || decoded.business_id || null,
        branchId:   decoded.branchId,
        emissionPointId: decoded.emissionPointId,
        schemaName: decoded.schemaName || null,
        roleCode:   decoded.roleCode,
        role:       decoded.role,
        userType:   decoded.userType,
        userSource: decoded.userSource,
        isOwner:    hasOwnerIdentity(decoded),
        email:      decoded.email,
        firstName:  decoded.firstName,
        lastName:   decoded.lastName,
      };
    }
    next();
  } catch {
    next();
  }
};

export const adminMiddleware = async (req, res, next) => {
  if (!req.user) {
    await recordDeniedRequest(req, 'ACCESS_DENIED', {
      subtype: 'ADMIN_AUTHENTICATION_REQUIRED',
    }, { module: 'internal', feature: 'api.internal', statusCode: 401 });
    return res.status(401).json(errorResponse('Authentication required', 401));
  }

  const isPlatformAdmin = req.user.userType === 'admin_idon';

  if (!isPlatformAdmin) {
    await recordDeniedRequest(req, 'ACCESS_DENIED', {
      subtype: 'ADMIN_ONLY_ROUTE',
    }, { module: 'internal', feature: 'api.internal', statusCode: 403 });
    return res.status(403).json(errorResponse('Admin access required', 403));
  }

  next();
};

export const businessContextMiddleware = (req, res, next) => {
  // Admin platform routes never require a business context
  if (req.path.startsWith('/admin') || req.originalUrl.includes('/api/admin')) {
    return next();
  }

  if (!req.user) {
    return res.status(401).json(errorResponse('Authentication required', 401));
  }

  resolveTenantContext(req)
    .then(async context => {
      const isCashAuditRoute =
        (req.originalUrl?.split('?')[0] || '').includes('/pos/cash-register/audit/');
      if (
        isOwnerBusinessWideRequest(req) ||
        (isCashAuditRoute && (
          req.user?.isOwner === true ||
          req.user?.userType === 'owner' ||
          ['admin', 'administrator', 'administrador']
            .includes(String(req.user?.roleCode || req.user?.role || '').toLowerCase())
        ))
      ) {
        clearBranchContext(req);
        return next();
      }

      const validation = await revalidateBranchContext(req, context);
      if (!validation.valid) {
        clearBranchContext(req);
        await recordDeniedRequest(req, 'ACCESS_DENIED', {
          subtype: 'BRANCH_ACCESS_DENIED',
          branchId: req.user?.branchId || null,
        }, {
          businessId: context.businessId,
          schemaName: context.schemaName,
          module: 'branch',
          feature: 'branch.access',
          notification: {
            title: 'Acceso no autorizado',
            message: 'Se detectó un intento de acceso fuera de la sucursal permitida.',
            requiredPermissionGroups: [['core.audit_log']],
          },
        });
        return res.status(403).json(errorResponse(
          'Branch or emission point access denied',
          403
        ));
      }
      return next();
    })
    .catch(error => {
      if (error.status) {
        const response = errorResponse(error.message, error.status);
        if (error.code) response.code = error.code;
        return res.status(error.status).json(response);
      }
      return next(error);
    });
};
