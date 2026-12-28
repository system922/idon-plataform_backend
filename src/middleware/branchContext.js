import { resolveTenantContext } from '../utils/tenantHelper.js';
import {
  clearBranchContext,
  revalidateBranchContext,
} from '../utils/branchContext.js';
import { errorResponse } from '../utils/response.js';
import { recordSecurityEvent } from '../services/securityEventService.js';
import logger from '../utils/logger.js';

async function recordBranchDenial(req, subtype, reason) {
  try {
    await recordSecurityEvent({
      req,
      eventType: 'ACCESS_DENIED',
      subtype,
      severity: 'WARNING',
      businessId: req.businessId,
      schemaName: req.schemaName,
      module: 'branch',
      feature: 'branch.access',
      statusCode: 403,
      details: {
        reason,
        branchId: req.user?.branchId || null,
        emissionPointId: req.user?.emissionPointId || null,
      },
      notification: {
        title: 'Acceso no autorizado',
        message: 'Se detectó un intento de acceso fuera de la sucursal permitida.',
        requiredPermissionGroups: [['core.audit_log']],
      },
    });
  } catch (error) {
    logger.error({ err: error, subtype }, 'No se pudo registrar el rechazo de sucursal');
  }
}

export function createBranchContextMiddleware({
  resolveContext = resolveTenantContext,
  validateContext,
} = {}) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json(errorResponse('Authentication required', 401));
    }

    const isOwner =
      req.user.isOwner === true ||
      [req.user.roleCode, req.user.role, req.user.userType]
        .some(role => typeof role === 'string' && role.toLowerCase() === 'owner');
    if (isOwner) {
      clearBranchContext(req);
      return next();
    }

    if (req.method === 'GET' && req.path === '/session/active') {
      return next();
    }

    if (req.user.branchId == null) {
      clearBranchContext(req);
      await recordBranchDenial(req, 'BRANCH_CONTEXT_MISSING', 'Valid branch context required');
      return res.status(403).json(errorResponse('Valid branch context required', 403));
    }

    try {
      const context = await resolveContext(req);
      const validation = await revalidateBranchContext(req, context, validateContext);
      if (!validation.valid || !validation.hasBranch) {
        clearBranchContext(req);
        await recordBranchDenial(req, 'BRANCH_ACCESS_DENIED', 'Branch or emission point access denied');
        return res.status(403).json(errorResponse(
          'Branch or emission point access denied',
          403
        ));
      }

      req.branchId = Number(req.user.branchId);
      req.emissionPointId = req.user.emissionPointId == null
        ? null
        : Number(req.user.emissionPointId);
      return next();
    } catch (error) {
      if (error.status) {
        if (error.status === 403) {
          await recordBranchDenial(req, 'BRANCH_ACCESS_DENIED', error.message);
        }
        return res.status(error.status).json(errorResponse(error.message, error.status));
      }
      return next(error);
    }
  };
}

export const branchContextMiddleware = createBranchContextMiddleware();
