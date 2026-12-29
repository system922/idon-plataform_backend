import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { query } from '../config/database.js';
import { errorResponse, successResponse } from '../utils/response.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { runInTransaction } from '../utils/transaction.js';
import { incrementCacheVersion } from '../utils/cacheHelper.js';
import { disconnectUserSockets } from '../socket.js';
import { recordSecurityEvent } from '../services/securityEventService.js';
import { resolveBranchScope } from '../utils/branchScope.js';

const navigationVersionKey = businessId => `tenant:${businessId}:nav:version`;
const businessStatusVersionKey = businessId => `tenant:${businessId}:business-status:version`;

function getContext(req, res) {
  const schema = quoteTenantSchema(req.schemaName);
  if (!schema || !req.businessId) {
    res.status(400).json(errorResponse('Business context required', 400));
    return null;
  }
  return { schema, businessId: req.businessId };
}

function parseBranchIds(branchIds, { allowEmpty = false } = {}) {
  if (!Array.isArray(branchIds)) return null;
  const ids = [...new Set(branchIds.map(Number))];
  if (
    (!allowEmpty && ids.length === 0) ||
    ids.some(id => !Number.isSafeInteger(id) || id <= 0)
  ) {
    return null;
  }

  return ids;
}

async function validateActiveBranches(client, schema, branchIds) {
  if (branchIds.length === 0) return true;
  const { rows } = await client.query(
    `SELECT id
     FROM ${schema}.branches
     WHERE active = TRUE AND id = ANY($1::int[])`,
    [branchIds]
  );
  return rows.length === branchIds.length;
}

export async function listBusinessUsers(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  try {
    const { rows } = await query(
      `SELECT
         u.id,
         u.email,
         u.first_name,
         u.last_name,
         u.is_active AS tenant_active,
         pu.is_active AS account_active,
         COALESCE(bu.is_active, u.is_active) AS business_active,
         CASE
           WHEN bu.is_owner = TRUE
             AND (
               LOWER(COALESCE(pr.code, pr.name, tr.name, '')) = 'owner'
               OR LOWER(COALESCE(tr.name, '')) = 'owner'
             )
           THEN TRUE
           ELSE FALSE
         END AS is_owner,
         LOWER(tr.name) AS role_code,
         tr.name AS tenant_role,
         COALESCE(
           jsonb_agg(DISTINCT jsonb_build_object(
             'id', b.id,
             'code', b.code,
             'name', b.name,
             'active', b.active
           )) FILTER (WHERE b.id IS NOT NULL),
           '[]'::jsonb
         ) AS branches
       FROM ${context.schema}.users u
       LEFT JOIN public.users pu ON pu.id = u.id
       LEFT JOIN public.business_users bu
         ON bu.user_id = u.id AND bu.business_id = $1
       LEFT JOIN public.roles pr ON pr.id = bu.role_id
       LEFT JOIN ${context.schema}.roles tr ON tr.id = u.role_id
       LEFT JOIN ${context.schema}.user_branch_assignments uba ON uba.user_id = u.id
       LEFT JOIN ${context.schema}.branches b ON b.id = uba.branch_id
       GROUP BY u.id, pu.is_active, bu.is_active, bu.is_owner, pr.code, pr.name, tr.name
       ORDER BY u.first_name, u.last_name, u.email`,
      [context.businessId]
    );
    res.json(successResponse(rows, 'Business users listed'));
  } catch (error) {
    next(error);
  }
}

export async function createBusinessUser(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const email = typeof req.body.email === 'string'
    ? req.body.email.trim().toLowerCase()
    : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const firstName = typeof req.body.first_name === 'string' ? req.body.first_name.trim() : '';
  const lastName = typeof req.body.last_name === 'string' ? req.body.last_name.trim() : '';
  const roleCode = typeof req.body.roleCode === 'string'
    ? req.body.roleCode.trim().toLowerCase()
    : '';
  const branchIds = parseBranchIds(req.body.branchIds);

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json(errorResponse('A valid email is required', 400));
  }
  if (password.length < 8) {
    return res.status(400).json(errorResponse('Password must contain at least 8 characters', 400));
  }
  if (!firstName || !lastName || !roleCode || !branchIds) {
    return res.status(400).json(errorResponse(
      'first_name, last_name, roleCode and a non-empty branchIds array are required',
      400
    ));
  }
  if (roleCode === 'owner') {
    return res.status(400).json(errorResponse('This endpoint cannot assign the owner role', 400));
  }

  const userId = randomUUID();

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = await runInTransaction(async client => {
      const { rows: tenantRoleRows } = await client.query(
        `SELECT id
         FROM ${context.schema}.roles
         WHERE LOWER(name) = LOWER($1)
         LIMIT 1`,
        [roleCode]
      );
      if (tenantRoleRows.length === 0) {
        return { error: 'Role is not configured in this business' };
      }

      if (!await validateActiveBranches(client, context.schema, branchIds)) {
        return { error: 'One or more branches are invalid or inactive' };
      }

      await client.query(
        `INSERT INTO ${context.schema}.users
           (id, email, password_hash, first_name, last_name, role_id, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE)`,
        [userId, email, passwordHash, firstName, lastName, tenantRoleRows[0].id]
      );

      for (const branchId of branchIds) {
        await client.query(
          `INSERT INTO ${context.schema}.user_branch_assignments (user_id, branch_id)
           VALUES ($1, $2)`,
          [userId, branchId]
        );
      }

      await recordSecurityEvent({
        client,
        req,
        eventType: 'USER_ACCESS_CHANGED',
        subtype: 'ROLE_OR_PERMISSION_CHANGED',
        severity: 'WARNING',
        businessId: context.businessId,
        schemaName: req.schemaName,
        module: 'core',
        feature: 'core.users',
        action: 'create',
        idempotencyKey: `security:user-access:${userId}:${randomUUID()}`,
        details: {
          targetUserId: userId,
          oldRoleId: null,
          newRoleId: tenantRoleRows[0].id,
          changedFields: ['role_id', 'branch_assignments'],
          actorId: req.user?.userId || req.user?.id,
          businessId: context.businessId,
          branchIds,
        },
        notification: {
          title: 'Cambio de rol o permisos',
          message: 'Se creó un usuario o se modificó su acceso al negocio.',
          requiredPermissionGroups: [['core.audit_log', 'core.roles']],
        },
      });

      return { created: true };
    });

    if (result.error) {
      return res.status(400).json(errorResponse(result.error, 400));
    }

    await Promise.all([
      incrementCacheVersion(navigationVersionKey(context.businessId)),
      incrementCacheVersion(businessStatusVersionKey(context.businessId)),
    ]);

    res.status(201).json(successResponse({
      id: userId,
      email,
      first_name: firstName,
      last_name: lastName,
      roleCode,
      branchIds
    }, 'Business user created'));
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json(errorResponse('A user with this email already exists', 409));
    }
    if (error.code === '23503') {
      return res.status(400).json(errorResponse('Invalid role or branch reference', 400));
    }
    next(error);
  }
}

export async function updateUserBranches(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const userId = req.params.id;
  const branchIds = parseBranchIds(req.body.branchIds, { allowEmpty: true });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
    return res.status(400).json(errorResponse('Valid user id is required', 400));
  }
  if (!branchIds) {
    return res.status(400).json(errorResponse('branchIds must be an array of positive integer ids', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      const dbQuery = client.query.bind(client);
      const branchScope = await resolveBranchScope(
        req.schemaName,
        req.user,
        req.branchId ?? req.user?.branchId,
        dbQuery
      );
      if (
        !branchScope.businessWide &&
        (
          branchIds.length === 0 ||
          branchIds.some(branchId => !branchScope.branchIds.includes(branchId))
        )
      ) {
        return { outOfScope: true };
      }
      const { rows: memberRows } = await client.query(
        `SELECT bu.is_owner,
                LOWER(COALESCE(pr.code, pr.name, '')) AS public_role_code
         FROM public.business_users bu
         LEFT JOIN public.roles pr ON pr.id = bu.role_id
         WHERE bu.business_id = $1
           AND bu.user_id = $2
         LIMIT 1`,
        [context.businessId, userId]
      );
      if (
        memberRows.length > 0 &&
        memberRows[0].is_owner &&
        memberRows[0].public_role_code === 'owner'
      ) {
        return { ownerUser: true };
      }

      const { rows: tenantUserRows } = await client.query(
        `SELECT
           u.id,
           u.email,
           u.password_hash,
           u.first_name,
           u.last_name,
           u.is_active,
           tr.name AS tenant_role_name
         FROM ${context.schema}.users u
         LEFT JOIN ${context.schema}.roles tr ON tr.id = u.role_id
         WHERE u.id = $1
         LIMIT 1`,
        [userId]
      );
      if (tenantUserRows.length === 0) return { notFound: true };

      const tenantUser = tenantUserRows[0];
      if (String(tenantUser.tenant_role_name || '').toLowerCase() === 'owner') {
        return { ownerUser: true };
      }

      if (!branchScope.businessWide) {
        const { rows: assignedBranches } = await client.query(
          `SELECT branch_id AS "branchId"
           FROM ${context.schema}.user_branch_assignments
           WHERE user_id = $1`,
          [userId]
        );
        const accessibleBranchIds = new Set(branchScope.branchIds.map(Number));
        if (
          assignedBranches.length === 0 ||
          assignedBranches.some(row => !accessibleBranchIds.has(Number(row.branchId)))
        ) {
          return { outOfScope: true };
        }
      }

      if (!await validateActiveBranches(client, context.schema, branchIds)) {
        return { invalidBranches: true };
      }

      const { rows: previousAssignments } = await client.query(
        `SELECT branch_id AS "branchId"
         FROM ${context.schema}.user_branch_assignments
         WHERE user_id = $1
         ORDER BY branch_id`,
        [userId]
      );
      await client.query(
        `DELETE FROM ${context.schema}.user_branch_assignments WHERE user_id = $1`,
        [userId]
      );
      for (const branchId of branchIds) {
        await client.query(
          `INSERT INTO ${context.schema}.user_branch_assignments (user_id, branch_id)
           VALUES ($1, $2)`,
          [userId, branchId]
        );
      }

      const previousBranchIds = previousAssignments.map(row => Number(row.branchId));
      if (JSON.stringify(previousBranchIds) !== JSON.stringify([...branchIds].sort((a, b) => a - b))) {
        await recordSecurityEvent({
          client,
          req,
          eventType: 'USER_ACCESS_CHANGED',
          subtype: 'ROLE_OR_PERMISSION_CHANGED',
          severity: 'WARNING',
          businessId: context.businessId,
          schemaName: req.schemaName,
          module: 'core',
          feature: 'core.users',
          action: 'update',
          idempotencyKey: `security:user-access:${userId}:${randomUUID()}`,
          details: {
            targetUserId: userId,
            oldRoleId: null,
            newRoleId: null,
            changedFields: ['branch_assignments'],
            actorId: req.user?.userId || req.user?.id,
            businessId: context.businessId,
            previousBranchIds,
            branchIds,
          },
          notification: {
            title: 'Cambio de rol o permisos',
            message: 'Se modificaron las sucursales asignadas a un usuario.',
            requiredPermissionGroups: [['core.audit_log', 'core.roles']],
          },
        });
      }

      return { updated: true };
    });

    if (result.notFound) {
      return res.status(404).json(errorResponse('Business user not found', 404));
    }
    if (result.ownerUser) {
      return res.status(400).json(errorResponse('Owner users cannot be assigned to branches', 400));
    }
    if (result.outOfScope) {
      return res.status(404).json(errorResponse('Business user not found', 404));
    }
    if (result.invalidBranches) {
      return res.status(400).json(errorResponse('One or more branches are invalid or inactive', 400));
    }

    disconnectUserSockets(userId, context.businessId);
    res.json(successResponse({ userId, branchIds }, 'User branches updated'));
  } catch (error) {
    if (error.code === '23503') {
      return res.status(400).json(errorResponse('Invalid user or branch reference', 400));
    }
    if (error.code === '23505') {
      return res.status(409).json(errorResponse('User branch assignment already exists', 409));
    }
    next(error);
  }
}
