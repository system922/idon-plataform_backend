import { query } from '../config/database.js';
import { createInactiveUserError } from './authState.js';
import logger from './logger.js';
import { recordSecurityEvent } from '../services/securityEventService.js';

const tenantContextKey = Symbol('validatedTenantContext');
const schemaNamePattern = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function contextError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

async function recordTenantDenial(req, subtype, message, context = {}, dbQuery = query) {
  try {
    await recordSecurityEvent({
      req,
      queryFn: dbQuery,
      eventType: 'ACCESS_DENIED',
      subtype,
      severity: 'WARNING',
      businessId: context.businessId || null,
      schemaName: context.schemaName || null,
      module: 'tenant',
      feature: 'tenant.access',
      action: req.method?.toLowerCase() || null,
      statusCode: 403,
      details: { reason: message },
      notification: context.businessId && context.schemaName ? {
        title: 'Acceso no autorizado',
        message: 'Se detectó un intento de acceso sin membresía activa al negocio.',
        requiredPermissionGroups: [['core.audit_log']],
      } : null,
    });
  } catch (error) {
    logger.error({ err: error, subtype }, 'No se pudo registrar el rechazo de tenant');
  }
}

export async function resolveTenantContext(req, dbQuery = query) {
  if (req[tenantContextKey]) {
    const context = req[tenantContextKey];
    req.businessId = context.businessId;
    req.schemaName = context.schemaName;
    req.schema = context.schemaName;
    return context;
  }

  const userId = req.user?.userId;
  const ownerIdentity = req.user?.isOwner === true ||
    [req.user?.roleCode, req.user?.role, req.user?.userType]
      .some(role => typeof role === 'string' && role.toLowerCase() === 'owner');
  const inboxPath = req.originalUrl?.split('?')[0] || '';
  const inboxOwnerBusinessId = (inboxPath === '/api/inbox' ||
    inboxPath.startsWith('/api/inbox/')) &&
    ownerIdentity
    ? req.query?.businessId
    : null;
  const requestedBusinessId = req.headers['x-business-id'];
  const tokenBusinessId = req.user?.businessId;
  const ownerBusinessSelection = ownerIdentity &&
    req.headers['x-owner-context'] === 'true' &&
    requestedBusinessId;
  const headerMatchesToken = requestedBusinessId &&
    tokenBusinessId &&
    String(requestedBusinessId) === String(tokenBusinessId);
  const headerMatchesInboxBusiness = requestedBusinessId &&
    inboxOwnerBusinessId &&
    String(requestedBusinessId) === String(inboxOwnerBusinessId);
  if (
    requestedBusinessId &&
    !headerMatchesToken &&
    !headerMatchesInboxBusiness &&
    !ownerBusinessSelection
  ) {
    await recordTenantDenial(
      req,
      'TENANT_CONTEXT_MISMATCH',
      'Business context must match the verified session',
      { businessId: tokenBusinessId || null },
      dbQuery
    );
    throw contextError(403, 'Business context must match the verified session');
  }
  const tenantEmployeeIdentity = !ownerIdentity && (
    ['schema_employee', 'employee', 'business_user'].includes(req.user?.userType) ||
    req.user?.userSource === 'schema'
  );
  const businessId = inboxOwnerBusinessId ||
    ownerBusinessSelection ||
    tokenBusinessId;
  const ownerContextRequested = ownerIdentity && Boolean(businessId);
  if (!userId || !businessId) {
    await recordTenantDenial(
      req,
      'TENANT_CONTEXT_MISSING',
      'Authenticated business access required',
      {},
      dbQuery
    );
    throw contextError(403, 'Authenticated business access required');
  }

  const ownerMembership = ownerContextRequested
    ? ' AND bu.is_owner = TRUE'
    : '';
  const { rows } = await dbQuery(
    `SELECT b.schema_name
     FROM public.businesses b
     JOIN public.business_users bu
       ON bu.business_id = b.id
      AND bu.user_id = $2
      AND bu.is_active = TRUE${ownerMembership}
     WHERE b.id = $1
       AND b.is_active = TRUE
     LIMIT 1`,
    [businessId, userId]
  );
  let schemaName = rows[0]?.schema_name;
  let attemptedSchemaName = schemaName;

  if (!attemptedSchemaName && businessId) {
    const { rows: businessRows } = await dbQuery(
      `SELECT schema_name
       FROM public.businesses
       WHERE id = $1 AND is_active = TRUE
       LIMIT 1`,
      [businessId]
    );
    const candidateSchema = businessRows[0]?.schema_name;
    if (typeof candidateSchema === 'string' && schemaNamePattern.test(candidateSchema)) {
      attemptedSchemaName = candidateSchema;
    }
  }

  if (!schemaName && !ownerContextRequested) {
    const { rows: inactiveMemberships } = await dbQuery(
      `SELECT 1
       FROM public.business_users bu
       LEFT JOIN public.users pu ON pu.id = bu.user_id
       WHERE bu.business_id = $1
         AND bu.is_active = FALSE
         AND (bu.user_id = $2 OR LOWER(pu.email) = LOWER($3))
       LIMIT 1`,
      [businessId, userId, req.user?.email || null]
    );
    if (inactiveMemberships.length > 0) {
      await recordTenantDenial(
        req,
        'INACTIVE_TENANT_MEMBERSHIP',
        'Tenant membership is inactive',
        { businessId, schemaName: attemptedSchemaName },
        dbQuery
      );
      throw createInactiveUserError();
    }
  }

  if (!schemaName && !ownerContextRequested && tenantEmployeeIdentity) {
    const { rows: businesses } = await dbQuery(
      `SELECT schema_name
       FROM public.businesses
       WHERE id = $1 AND is_active = TRUE
       LIMIT 1`,
      [businessId]
    );
    const legacySchemaName = businesses[0]?.schema_name;

    if (
      typeof legacySchemaName === 'string' &&
      schemaNamePattern.test(legacySchemaName) &&
      (!req.user.schemaName || req.user.schemaName === legacySchemaName)
    ) {
      const { rows: schemaUsers } = await dbQuery(
        `SELECT is_active
         FROM "${legacySchemaName}".users
         WHERE id = $1
         LIMIT 1`,
        [userId]
      );
      if (schemaUsers.length > 0 && schemaUsers[0].is_active !== true) {
        throw createInactiveUserError();
      }
      if (schemaUsers.length > 0) schemaName = legacySchemaName;
    }
  }

  if (typeof schemaName !== 'string' || !schemaNamePattern.test(schemaName)) {
    await recordTenantDenial(
      req,
      'TENANT_MEMBERSHIP_DENIED',
      'Business access denied or tenant schema is invalid',
      { businessId, schemaName: attemptedSchemaName },
      dbQuery
    );
    throw contextError(403, 'Business access denied or tenant schema is invalid');
  }

  if (!ownerIdentity) {
    const { rows: tenantUsers } = await dbQuery(
      `SELECT is_active
       FROM "${schemaName}".users
       WHERE id = $1
       LIMIT 1`,
      [userId]
    );
    if (tenantUsers.length === 0 || tenantUsers[0].is_active !== true) {
      await recordTenantDenial(
        req,
        'INACTIVE_TENANT_USER',
        'Business user is inactive',
        { businessId, schemaName },
        dbQuery
      );
      throw createInactiveUserError();
    }
  }

  const context = { businessId, schemaName };
  req.businessId = businessId;
  req.schemaName = schemaName;
  req.schema = schemaName;
  Object.defineProperty(req, tenantContextKey, { value: context });

  return context;
}

/**
 * Resolves the tenant schema only after validating the token's active business membership.
 */
export async function getSchemaName(req, dbQuery = query) {
  const context = await resolveTenantContext(req, dbQuery);
  return context.schemaName;
}
