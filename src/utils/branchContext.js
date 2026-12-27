import { query } from '../config/database.js';
import { quoteTenantSchema } from './tenantSchema.js';

const branchContextValidationKey = Symbol('branchContextValidation');

export async function validateBranchContext({
  userId,
  businessId,
  schemaName,
  branchId,
  emissionPointId = null,
  userType,
  checkAvailability = false,
  dbQuery = query,
}) {
  const tenantSchema = quoteTenantSchema(schemaName);
  if (
    !tenantSchema ||
    !userId ||
    !businessId ||
    !Number.isSafeInteger(branchId) ||
    branchId <= 0 ||
    (emissionPointId !== null &&
      (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0))
  ) {
    return { valid: false, reason: 'branch' };
  }

  const { rows } = await dbQuery(
    `SELECT b.id,
            CASE
              WHEN $6::integer IS NULL THEN TRUE
              ELSE (
                EXISTS (
                  SELECT 1
                  FROM ${tenantSchema}.emission_points ep
                  WHERE ep.id = $6
                    AND ep.branch_id = b.id
                    AND ep.active = TRUE
                )
                AND (
                  $7::boolean = FALSE
                  OR NOT EXISTS (
                    SELECT 1
                    FROM ${tenantSchema}.cash_register_sessions crs
                    WHERE crs.emission_point_id = $6
                      AND crs.status = 'open'
                      AND crs.opened_by <> $2
                  )
                )
              )
            END AS emission_point_available
     FROM ${tenantSchema}.branches b
     WHERE b.id = $1
       AND b.active = TRUE
       AND EXISTS (
         SELECT 1
         FROM public.businesses business
         WHERE business.id = $3
           AND business.is_active = TRUE
           AND business.schema_name = $4
       )
       AND (
         EXISTS (
           SELECT 1
           FROM public.business_users bu
           WHERE bu.business_id = $3
             AND bu.user_id = $2
             AND bu.is_active = TRUE
         )
         OR (
           $5::boolean = TRUE
           AND EXISTS (
             SELECT 1
             FROM ${tenantSchema}.users tenant_user
             WHERE tenant_user.id = $2
               AND tenant_user.is_active = TRUE
           )
         )
       )
       AND (
         EXISTS (
           SELECT 1
           FROM ${tenantSchema}.user_branch_assignments uba
           WHERE uba.user_id = $2
             AND uba.branch_id = b.id
         )
         OR EXISTS (
           SELECT 1
           FROM public.business_users owner_membership
           WHERE owner_membership.user_id = $2
             AND owner_membership.business_id = $3
             AND owner_membership.is_owner = TRUE
             AND owner_membership.is_active = TRUE
         )
       )
     LIMIT 1`,
    [
      branchId,
      userId,
      businessId,
      schemaName,
      userType === 'schema_employee',
      emissionPointId,
      checkAvailability,
    ]
  );

  if (!rows.length) return { valid: false, reason: 'branch' };
  if (emissionPointId !== null && rows[0].emission_point_available !== true) {
    return { valid: false, reason: 'emission_point' };
  }

  return {
    valid: true,
    branchId: rows[0].id,
    emissionPointId,
  };
}

export async function revalidateBranchContext(
  req,
  context,
  validateContext = validateBranchContext
) {
  if (req[branchContextValidationKey]) return req[branchContextValidationKey];

  const rawBranchId = req.user?.branchId;
  if (rawBranchId == null) {
    const result = { valid: true, hasBranch: false };
    Object.defineProperty(req, branchContextValidationKey, { value: result });
    return result;
  }

  const branchId = Number(rawBranchId);
  const rawEmissionPointId = req.user?.emissionPointId;
  const emissionPointId = rawEmissionPointId == null
    ? null
    : Number(rawEmissionPointId);

  const result = !Number.isSafeInteger(branchId) ||
    branchId <= 0 ||
    (emissionPointId !== null &&
      (!Number.isSafeInteger(emissionPointId) || emissionPointId <= 0))
    ? { valid: false, hasBranch: true, reason: 'branch' }
    : {
      ...await validateContext({
        userId: req.user?.userId || req.user?.id,
        businessId: context.businessId,
        schemaName: context.schemaName,
        branchId,
        emissionPointId,
        userType: req.user?.userType,
      }),
      hasBranch: true,
    };

  Object.defineProperty(req, branchContextValidationKey, { value: result });
  return result;
}

export function clearBranchContext(req) {
  req.branchId = null;
  req.emissionPointId = null;
  if (req.user) {
    req.user.branchId = null;
    req.user.emissionPointId = null;
  }
}

export async function ensureRefreshBranchContext(
  context,
  validateContext = validateBranchContext
) {
  if (!context.branchId) {
    if (context.emissionPointId) {
      const error = new Error('Emission point context requires a branch');
      error.code = 'STALE_REFRESH_CONTEXT';
      throw error;
    }
    return;
  }

  const result = await validateContext({ ...context, checkAvailability: true });
  if (!result.valid) {
    const error = new Error('Refresh branch context is no longer valid');
    error.code = 'STALE_REFRESH_CONTEXT';
    throw error;
  }
}
