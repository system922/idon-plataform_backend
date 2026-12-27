import * as roleService from '../services/roleService.js';
import { incrementCacheVersion } from '../utils/cacheHelper.js';
import { validatePermissions } from '../utils/permissions.js';
import { randomUUID } from 'node:crypto';
import { recordSecurityEvent } from '../services/securityEventService.js';

const navigationVersionKey = businessId => `tenant:${businessId}:nav:version`;

async function recordRoleChange(req, role, action, previousRole = null) {
  await recordSecurityEvent({
    req,
    eventType: 'USER_ACCESS_CHANGED',
    subtype: 'ROLE_OR_PERMISSION_CHANGED',
    severity: 'WARNING',
    businessId: req.businessId,
    schemaName: req.schemaName,
    module: 'core',
    feature: 'core.roles',
    action,
    idempotencyKey: `security:role-access:${role.id}:${randomUUID()}`,
    details: {
      targetRoleId: role.id,
      roleName: role.name,
      oldRoleId: previousRole?.id || null,
      newRoleId: role.id,
      changedFields: action === 'create'
        ? ['role_created', 'permissions']
        : action === 'delete'
          ? ['role_deleted', 'permissions']
          : ['permissions'],
      actorId: req.user?.userId || req.user?.id,
      businessId: req.businessId,
    },
    notification: {
      title: 'Cambio de rol o permisos',
      message: 'Se modificó la configuración de un rol del negocio.',
      requiredPermissionGroups: [['core.audit_log', 'core.roles']],
    },
  });
}

async function invalidateRoleCaches(req) {
  if (!req.businessId) return;
  await incrementCacheVersion(navigationVersionKey(req.businessId));
}

const getSchema = (req, res) => {
  if (!req.schema) { res.status(400).json({ error: 'Business context required' }); return null; }
  return req.schema;
};

export const getAll = async (req, res) => {
  try {
    const schema = getSchema(req, res); if (!schema) return;
    res.json({ roles: await roleService.getAll(schema) });
  } catch (err) { res.status(500).json({ error: err.message }); }
};

export const getById = async (req, res) => {
  try {
    const schema = getSchema(req, res); if (!schema) return;
    const role = await roleService.getById(schema, req.params.id);
    if (!role) return res.status(404).json({ error: 'Rol no encontrado' });
    res.json({ role });
  } catch (err) { res.status(500).json({ error: err.message }); }
};

export const create = async (req, res) => {
  try {
    const schema = getSchema(req, res); if (!schema) return;
    const { name, description, permissions } = req.body;
    const validation = validatePermissions(permissions);
    if (!name || !validation.valid) {
      return res.status(400).json({
        error: validation.error || 'Nombre y permisos requeridos',
      });
    }
    const role = await roleService.create(schema, {
      name,
      description,
      permissions: validation.permissions,
    });
    await recordRoleChange(req, role, 'create');
    await invalidateRoleCaches(req);
    res.status(201).json({ role });
  } catch (err) { res.status(500).json({ error: err.message }); }
};

export const update = async (req, res) => {
  try {
    const schema = getSchema(req, res); if (!schema) return;
    const { name, description, permissions } = req.body;
    const validation = validatePermissions(permissions);
    if (!name || !validation.valid) {
      return res.status(400).json({
        error: validation.error || 'Nombre y permisos requeridos',
      });
    }
    const previousRole = await roleService.getById(schema, req.params.id);
    if (!previousRole) return res.status(404).json({ error: 'Rol no encontrado' });
    const role = await roleService.update(schema, req.params.id, {
      name,
      description,
      permissions: validation.permissions,
    });
    await recordRoleChange(req, role, 'update', previousRole);
    await invalidateRoleCaches(req);
    res.json({ role });
  } catch (err) { res.status(500).json({ error: err.message }); }
};

export const remove = async (req, res) => {
  try {
    const schema = getSchema(req, res); if (!schema) return;
    const previousRole = await roleService.getById(schema, req.params.id);
    if (!previousRole) return res.status(404).json({ error: 'Rol no encontrado' });
    await roleService.remove(schema, req.params.id);
    await recordRoleChange(req, previousRole, 'delete', previousRole);
    await invalidateRoleCaches(req);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
};