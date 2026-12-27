import { query } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { errorResponse } from '../utils/response.js';

export function createCashContextMiddleware({ dbQuery = query } = {}) {
  return async (req, res, next) => {
    const userId = req.user?.userId || req.user?.id;
    const schemaName = req.schemaName || req.user?.schemaName;
    const schema = quoteTenantSchema(schemaName);
    if (!schema) {
      return res.status(400).json(errorResponse('Business context required', 400));
    }
    if (!userId) {
      return res.status(401).json(errorResponse('Authenticated user required', 401));
    }

    try {
        const requestedSessionId = typeof req.body?.session_id === 'string'
          ? req.body.session_id
          : null;
        const validRequestedSessionId = requestedSessionId &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedSessionId)
          ? requestedSessionId
          : null;
      const roleNames = [
        req.user?.roleCode,
        req.user?.roleName,
        req.user?.role,
        req.user?.userType
      ].filter(Boolean).map(value => String(value).trim().toLowerCase());
      const isAdminClose = req.method === 'POST' &&
        validRequestedSessionId &&
        (req.body?.admin_close === true ||
          req.path === '/closing' ||
          req.path?.endsWith('/closing')) &&
        (req.user?.isOwner === true ||
          roleNames.some(role => ['owner', 'admin', 'administrator', 'administrador'].includes(role)));
      const hasExplicitSession = validRequestedSessionId && isAdminClose;
      const session = await dbQuery(
        hasExplicitSession
          ? `SELECT crs.id, crs.journey_id, crs.opened_by, crs.opening_amount, crs.opened_at,
                crs.branch_id, crs.emission_point_id,
                b.name AS branch_name,
                ep.code AS emission_point_code,
                ep.description AS emission_point_description
         FROM ${schema}.cash_register_sessions crs
         JOIN ${schema}.branches b ON b.id = crs.branch_id
         JOIN ${schema}.emission_points ep
           ON ep.id = crs.emission_point_id
          AND ep.branch_id = crs.branch_id
         WHERE ($3::boolean = TRUE OR crs.opened_by = $1)
           AND b.active = TRUE
           AND ep.active = TRUE
           AND crs.status = 'open'
           AND ($2::uuid IS NULL OR crs.id = $2)
         ORDER BY crs.opened_at DESC
           LIMIT 1
        `
          : `SELECT crs.id, crs.journey_id, crs.opened_by, crs.opening_amount, crs.opened_at,
                crs.branch_id, crs.emission_point_id,
                b.name AS branch_name,
                ep.code AS emission_point_code,
                ep.description AS emission_point_description
         FROM ${schema}.cash_register_sessions crs
         JOIN ${schema}.branches b ON b.id = crs.branch_id
         JOIN ${schema}.emission_points ep
           ON ep.id = crs.emission_point_id
          AND ep.branch_id = crs.branch_id
         WHERE crs.opened_by = $1
           AND b.active = TRUE
           AND ep.active = TRUE
           AND crs.status = 'open'
         ORDER BY crs.opened_at DESC
         LIMIT 1`,
        hasExplicitSession
          ? [userId, validRequestedSessionId, isAdminClose]
          : [userId]
      );
      if (!session.rows.length) {
        const today = new Date().toLocaleDateString('en-CA', {
          timeZone: 'America/Guayaquil'
        });
        const closedToday = await dbQuery(
          `SELECT crs.id
           FROM ${schema}.cash_register_sessions crs
           WHERE crs.opened_by = $1
             AND crs.status = 'closed'
             AND (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date = $2::date
           LIMIT 1`,
          [userId, today]
        );
        if (closedToday.rows.length) {
          return res.status(409).json(errorResponse(
            'Ya registraste el cierre de caja de hoy. No puedes vender hasta mañana.',
            409,
            'CASH_CLOSED_TODAY'
          ));
        }
        return res.status(409).json(errorResponse(
          'No hay caja abierta. Debes aperturar caja antes de vender.',
          409
        ));
      }

      const activeSession = session.rows[0];
      req.cashSessionId = activeSession.id;
      req.cashSession = activeSession;
      req.branchId = activeSession.branch_id;
      req.emissionPointId = activeSession.emission_point_id;
      req.user.branchId = activeSession.branch_id;
      req.user.emissionPointId = activeSession.emission_point_id;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

export const cashContextMiddleware = createCashContextMiddleware();
