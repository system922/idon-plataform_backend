import { query } from '../config/database.js';
import { resolveTenantContext } from '../utils/tenantHelper.js';
import { hasFeatureAction } from '../utils/permissions.js';
import { errorResponse } from '../utils/response.js';
import { recordSecurityEvent } from '../services/securityEventService.js';
import { loadCurrentRole } from './requireFeatureAction.js';

const PRINT_FEATURE_CODES = ['pos.receipt_print'];

export async function requirePrintAccess(req, res, next) {
  try {
    const context = await resolveTenantContext(req);
    const role = await loadCurrentRole(req);
    if (!role) {
      return res.status(403).json(errorResponse('Impresión no autorizada', 403));
    }

    const { rows: features } = await query(
      `SELECT f.id::TEXT AS id, f.code
       FROM public.business_features bf
       JOIN public.features f ON f.id = bf.feature_id
       JOIN public.business_modules bm
         ON bm.business_id = bf.business_id
        AND bm.module_id = f.module_id
        AND bm.is_active = TRUE
       JOIN public.modules m
         ON m.id = f.module_id
        AND m.is_active = TRUE
       WHERE bf.business_id = $1::UUID
         AND bf.is_active = TRUE
         AND f.is_active = TRUE
         AND f.code = ANY($2::TEXT[])`,
      [context.businessId, PRINT_FEATURE_CODES]
    );

    const allowed = features.some(feature =>
      hasFeatureAction(role.permissions, feature.id, 'read') ||
      hasFeatureAction(role.permissions, feature.id, 'create') ||
      hasFeatureAction(role.permissions, feature.id, 'update') ||
      hasFeatureAction(role.permissions, feature.code, 'read') ||
      hasFeatureAction(role.permissions, feature.code, 'create') ||
      hasFeatureAction(role.permissions, feature.code, 'update')
    );
    if (!allowed) {
      await recordSecurityEvent({
        req,
        eventType: 'ACCESS_DENIED',
        subtype: 'PRINT_ACCESS_DENIED',
        severity: 'WARNING',
        businessId: context.businessId,
        schemaName: context.schemaName,
        module: 'pos',
        feature: 'pos.receipt_print',
        action: req.method?.toLowerCase() || null,
        statusCode: 403,
        details: { reason: 'El usuario no tiene permiso para imprimir documentos POS' },
      });
      return res.status(403).json(errorResponse('Impresión no autorizada', 403));
    }
    return next();
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json(errorResponse(error.message, error.status));
    }
    return res.status(500).json(errorResponse('No se pudo validar el permiso de impresión', 500));
  }
}
