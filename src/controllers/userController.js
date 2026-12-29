import bcrypt from 'bcrypt';
import * as userModel from '../models/User.js';
import { query } from '../config/database.js';
import { invalidateAllUserRefreshTokens } from '../services/authService.js';
import { disconnectUserSockets } from '../socket.js';
import { incrementCacheVersion } from '../utils/cacheHelper.js';
import { runInTransaction } from '../utils/transaction.js';
import { recordSecurityEvent } from '../services/securityEventService.js';
import { randomUUID } from 'node:crypto';
import { resolveBranchScope } from '../utils/branchScope.js';

const navigationVersionKey = businessId => `tenant:${businessId}:nav:version`;
const businessStatusVersionKey = businessId => `tenant:${businessId}:business-status:version`;

async function invalidateUserCaches(businessId) {
  if (!businessId) return;
  await Promise.all([
    incrementCacheVersion(navigationVersionKey(businessId)),
    incrementCacheVersion(businessStatusVersionKey(businessId)),
  ]);
}

async function revokeUserSessions(userId, businessId) {
  await invalidateAllUserRefreshTokens(userId, 'schema');
  disconnectUserSockets(userId, businessId);
}

async function getUserManagementScope(req, schema, dbQuery = query) {
  return resolveBranchScope(
    schema,
    req.user,
    req.branchId ?? req.user?.branchId,
    dbQuery
  );
}

// LISTAR USUARIOS
export async function getUsers(req, res) {
  try {
    const schema = req.schema;
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await getUserManagementScope(req, schema);
    const branchIds = scope.businessWide ? null : scope.branchIds;
    const [users, branches] = await Promise.all([
      userModel.findAllUsers(schema, query, branchIds),
      userModel.findAllBranches(schema, query, branchIds),
    ]);
    res.json({ users, branches });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
}

// UNO
export async function getUser(req, res) {
  try {
    const schema = req.schema;
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { id } = req.params;
    const user = await userModel.findUserById(schema, id);
    if (!user) return res.status(404).json({ error: 'No encontrado' });
    const scope = await getUserManagementScope(req, schema);
    if (!scope.businessWide &&
        !await userModel.isUserWithinBranchScope(schema, id, scope.branchIds)) {
      return res.status(404).json({ error: 'No encontrado' });
    }
    res.json(user);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
}

// CREAR - SIN validación (ya la hace el middleware)
export async function createUser(req, res) {
  try {
    const schema = req.schema;
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { email, password, first_name, last_name, role_id, is_active } = req.body;
    
    if (!email || !password || !role_id) {
      return res.status(400).json({ error: 'Email, contraseña y rol son requeridos' });
    }

    const password_hash = await bcrypt.hash(password, 12);

    const user = await runInTransaction(async client => {
      const dbQuery = client.query.bind(client);
      const scope = await getUserManagementScope(req, schema, dbQuery);
      const created = await userModel.createUser(schema, {
        email,
        password_hash,
        first_name: first_name || '',
        last_name: last_name || '',
        role_id,
        is_active: typeof is_active === 'boolean' ? is_active : true,
      }, dbQuery);
      if (!scope.businessWide) {
        const branchIds = scope.branchId == null
          ? scope.branchIds
          : [scope.branchId];
        for (const branchId of branchIds) {
          await dbQuery(
            `INSERT INTO "${schema}".user_branch_assignments (user_id, branch_id)
             VALUES ($1, $2)`,
            [created.id, branchId]
          );
        }
      }
      await recordSecurityEvent({
        client,
        req,
        eventType: 'USER_ACCESS_CHANGED',
        subtype: 'ROLE_OR_PERMISSION_CHANGED',
        severity: 'WARNING',
        businessId: req.businessId,
        schemaName: schema,
        module: 'core',
        feature: 'core.users',
        action: 'create',
        idempotencyKey: `security:user-access:${created.id}:${randomUUID()}`,
        details: {
          targetUserId: created.id,
          oldRoleId: null,
          newRoleId: created.role_id,
          changedFields: scope.businessWide
            ? ['role_id', 'is_active']
            : ['role_id', 'is_active', 'branch_assignments'],
          actorId: req.user?.userId || req.user?.id,
          businessId: req.businessId,
        },
        notification: {
          title: 'Cambio de rol o permisos',
          message: 'Se creó un usuario o se modificó su acceso al negocio.',
          requiredPermissionGroups: [['core.audit_log', 'core.roles']],
        },
      });
      return created;
    });
    await invalidateUserCaches(req.businessId);
    
    res.status(201).json({ user });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'El correo ya existe' });
    res.status(err.status || 500).json({ error: err.message });
  }
}

// ACTUALIZAR - SIN validación (ya la hace el middleware)
export async function updateUser(req, res) {
  try {
    const schema = req.schema;
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { id } = req.params;
    const { first_name, last_name, password, role_id, is_active, email } = req.body;

    let password_hash;
    if (password) password_hash = await bcrypt.hash(password, 12);

    const result = await runInTransaction(async client => {
      const dbQuery = client.query.bind(client);
      const scope = await getUserManagementScope(req, schema, dbQuery);
      const previous = await userModel.findUserById(schema, id, dbQuery);
      if (!previous || (
        !scope.businessWide &&
        !await userModel.isUserWithinBranchScope(schema, id, scope.branchIds, dbQuery)
      )) {
        return { user: null };
      }
      const user = await userModel.updateUser(schema, id, {
        first_name,
        last_name,
        email,
        role_id,
        is_active,
        password: password_hash,
      }, dbQuery);
      const changedFields = [];
      if (role_id !== undefined && String(previous.role_id) !== String(user.role_id)) {
        changedFields.push('role_id');
      }
      if (is_active !== undefined && Boolean(previous.is_active) !== Boolean(user.is_active)) {
        changedFields.push('is_active');
      }
      if (changedFields.length) {
        await recordSecurityEvent({
          client,
          req,
          eventType: 'USER_ACCESS_CHANGED',
          subtype: 'ROLE_OR_PERMISSION_CHANGED',
          severity: 'WARNING',
          businessId: req.businessId,
          schemaName: schema,
          module: 'core',
          feature: 'core.users',
          action: 'update',
          idempotencyKey: `security:user-access:${user.id}:${randomUUID()}`,
          details: {
            targetUserId: user.id,
            oldRoleId: previous.role_id,
            newRoleId: user.role_id,
            changedFields,
            actorId: req.user?.userId || req.user?.id,
            businessId: req.businessId,
          },
          notification: {
            title: 'Cambio de rol o permisos',
            message: 'Se modificó el rol o estado de acceso de un usuario.',
            requiredPermissionGroups: [['core.audit_log', 'core.roles']],
          },
        });
      }
      return { user, accessRevoked: user.is_active === false };
    });
    const { user } = result;
    if (!user) return res.status(404).json({ error: 'No encontrado' });
    if (result.accessRevoked) {
      await revokeUserSessions(id, req.businessId);
    }
    await invalidateUserCaches(req.businessId);
    res.json({ user });
  } catch (err) {
    console.error('Error en updateUser:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
}

// ELIMINAR
export async function deleteUser(req, res) {
  try {
    const schema = req.schema;
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { id } = req.params;
    const deleted = await runInTransaction(async client => {
      const dbQuery = client.query.bind(client);
      const scope = await getUserManagementScope(req, schema, dbQuery);
      const previous = await userModel.findUserById(schema, id, dbQuery);
      if (!previous || (
        !scope.businessWide &&
        !await userModel.isUserWithinBranchScope(schema, id, scope.branchIds, dbQuery)
      )) {
        return null;
      }
      const result = await userModel.deleteUser(schema, id, dbQuery);
      if (!result) return null;
      await recordSecurityEvent({
        client,
        req,
        eventType: 'USER_ACCESS_CHANGED',
        subtype: 'ROLE_OR_PERMISSION_CHANGED',
        severity: 'WARNING',
        businessId: req.businessId,
        schemaName: schema,
        module: 'core',
        feature: 'core.users',
        action: 'delete',
        idempotencyKey: `security:user-access:${result.id}:${randomUUID()}`,
        details: {
          targetUserId: result.id,
          oldRoleId: previous.role_id,
          newRoleId: null,
          changedFields: ['is_active'],
          actorId: req.user?.userId || req.user?.id,
          businessId: req.businessId,
        },
        notification: {
          title: 'Cambio de rol o permisos',
          message: 'Se desactivó el acceso de un usuario al negocio.',
          requiredPermissionGroups: [['core.audit_log', 'core.roles']],
        },
      });
      return result;
    });
    if (!deleted) return res.status(404).json({ error: 'No encontrado' });
    await revokeUserSessions(id, req.businessId);
    await invalidateUserCaches(req.businessId);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
}