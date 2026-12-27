import { query } from '../config/database.js';
import { quoteTenantSchema } from './tenantSchema.js';

const BUSINESS_WIDE_ROLE_CODES = new Set([
  'admin',
  'administrator',
  'administrador',
  'business_admin',
  'business-administrator',
  'admin_business',
]);

function positiveId(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function hasBusinessWideSalesAccess(user) {
  if (
    user?.isOwner === true ||
    user?.is_owner === true ||
    String(user?.userType || '').toLowerCase() === 'owner'
  ) {
    return true;
  }

  const roleCodes = [user?.roleCode, user?.role]
    .filter(value => typeof value === 'string')
    .map(value => value.trim().toLowerCase());
  return roleCodes.some(roleCode => BUSINESS_WIDE_ROLE_CODES.has(roleCode));
}

export async function resolveSalesReadScope(req, schemaName, dbQuery = query) {
  if (hasBusinessWideSalesAccess(req.user) || req.accountingSriRead === true) {
    const rawBranchId = req.query?.branch_id ?? req.query?.branchId;
    const rawEmissionPointId =
      req.query?.emission_point_id ?? req.query?.emissionPointId;
    const branchId = positiveId(rawBranchId);
    const emissionPointId = positiveId(rawEmissionPointId);

    return {
      allowed: branchId !== undefined && emissionPointId !== undefined,
      branchId,
      emissionPointId,
      businessWide: true,
      accountingSriRead: req.accountingSriRead === true,
    };
  }

  const schema = quoteTenantSchema(schemaName);
  const userId = req.user?.userId || req.user?.id;
  if (!schema || !userId) {
    return { allowed: false, branchId: null, emissionPointId: null, businessWide: false };
  }

  const requestedBranchId = positiveId(
    req.headers?.['x-branch-id'] ??
    req.headers?.['x-branchId'] ??
    req.branchId ??
    req.user?.branchId
  );
  const requestedEmissionPointId = positiveId(
    req.headers?.['x-emission-point-id'] ??
    req.headers?.['x-emissionPointId'] ??
    req.emissionPointId ??
    req.user?.emissionPointId
  );
  const sessionConditions = [
    'crs.opened_by = $1',
    "crs.status = 'open'",
  ];
  const sessionParams = [userId];
  if (requestedBranchId != null) {
    sessionParams.push(requestedBranchId);
    sessionConditions.push(`crs.branch_id = $${sessionParams.length}`);
  }
  if (requestedEmissionPointId != null) {
    sessionParams.push(requestedEmissionPointId);
    sessionConditions.push(`crs.emission_point_id = $${sessionParams.length}`);
  }
  const { rows: sessions } = await dbQuery(
    `SELECT crs.branch_id, crs.emission_point_id
     FROM ${schema}.cash_register_sessions crs
     JOIN ${schema}.branches b
       ON b.id = crs.branch_id
      AND b.active = TRUE
     JOIN ${schema}.emission_points ep
       ON ep.id = crs.emission_point_id
      AND ep.branch_id = crs.branch_id
      AND ep.active = TRUE
     WHERE ${sessionConditions.join(' AND ')}
     ORDER BY crs.opened_at DESC
     LIMIT 1`,
    sessionParams
  );

  const session = sessions[0];
  if (!session && (requestedBranchId != null || requestedEmissionPointId != null)) {
    return { allowed: false, branchId: null, emissionPointId: null, businessWide: false };
  }
  const branchId = positiveId(
    session?.branch_id ?? requestedBranchId
  );
  const emissionPointId = positiveId(
    session?.emission_point_id ?? requestedEmissionPointId
  );
  if (branchId === undefined || emissionPointId === undefined ||
      branchId === null || emissionPointId === null) {
    return { allowed: false, branchId: null, emissionPointId: null, businessWide: false };
  }

  const { rows: points } = await dbQuery(
    `SELECT ep.id
     FROM ${schema}.emission_points ep
     JOIN ${schema}.branches b
       ON b.id = ep.branch_id
      AND b.active = TRUE
     WHERE ep.id = $1
       AND ep.branch_id = $2
       AND ep.active = TRUE
     LIMIT 1`,
    [emissionPointId, branchId]
  );
  if (!points.length) {
    return { allowed: false, branchId: null, emissionPointId: null, businessWide: false };
  }

  return { allowed: true, branchId, emissionPointId, businessWide: false };
}

export function appendSalesScopeConditions(scope, tableAlias, conditions, params) {
  if (!scope?.allowed) return false;
  if (scope.branchId != null) {
    params.push(scope.branchId);
    conditions.push(`${tableAlias}.branch_id = $${params.length}`);
  }
  if (scope.emissionPointId != null) {
    params.push(scope.emissionPointId);
    conditions.push(`${tableAlias}.emission_point_id = $${params.length}`);
  }
  return true;
}
