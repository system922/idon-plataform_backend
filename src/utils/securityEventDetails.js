import { quoteTenantSchema } from './tenantSchema.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const FIELD_LABELS = {
  branch_assignments: 'Sucursales asignadas',
  description: 'Descripción',
  email: 'Correo',
  features: 'Funcionalidades',
  is_active: 'Estado',
  modules: 'Módulos',
  name: 'Nombre',
  permissions: 'Permisos',
  role_created: 'Rol creado',
  role_deleted: 'Rol eliminado',
  role_id: 'Rol',
};

function displayName(user) {
  return [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim();
}

function fieldLabel(value) {
  const field = String(value || '');
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  return field
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, character => character.toUpperCase());
}

export async function enrichSecurityEventDetails({
  details,
  businessId,
  schemaName,
  actorUserId,
  actorName,
  actorEmail,
  dbQuery,
}) {
  const enriched = details && typeof details === 'object' && !Array.isArray(details)
    ? { ...details }
    : {};
  if (typeof dbQuery !== 'function') return enriched;

  const schema = quoteTenantSchema(schemaName);
  const targetUserId = enriched.targetUserId;
  const actorId = enriched.actorId || actorUserId;
  if (typeof actorId === 'string' && UUID_PATTERN.test(actorId)) {
    enriched.actorId = enriched.actorId || actorId;
  }
  const userIds = [...new Set([actorId, targetUserId]
    .filter(id => typeof id === 'string' && UUID_PATTERN.test(id)))];
  const roleIds = [...new Set([
    enriched.oldRoleId,
    enriched.newRoleId,
    enriched.targetRoleId,
    enriched.affectedRoleId,
    enriched.roleId,
  ].filter(id => id != null && /^[a-z0-9-]{1,80}$/i.test(String(id))).map(String))];

  if (schema && userIds.length) {
    const { rows } = await dbQuery(
      `SELECT id::TEXT AS id,
              first_name AS "firstName",
              last_name AS "lastName",
              email
       FROM ${schema}.users
       WHERE id = ANY($1::UUID[])`,
      [userIds]
    );
    const users = new Map(rows.map(user => [user.id, user]));
    const actor = users.get(String(actorId));
    const target = users.get(String(targetUserId));
    enriched.actorName = enriched.actorName || displayName(actor) || actorName || undefined;
    enriched.actorEmail = enriched.actorEmail || actor?.email || actorEmail || undefined;
    enriched.targetUserName = enriched.targetUserName || displayName(target) || undefined;
  } else {
    enriched.actorName = enriched.actorName || actorName || undefined;
    enriched.actorEmail = enriched.actorEmail || actorEmail || undefined;
  }

  if (schema && roleIds.length) {
    const { rows } = await dbQuery(
      `SELECT id::TEXT AS id, name
       FROM ${schema}.roles
       WHERE id::TEXT = ANY($1::TEXT[])`,
      [roleIds]
    );
    const roles = new Map(rows.map(role => [String(role.id), role.name]));
    if (enriched.oldRoleId != null) {
      enriched.oldRoleName = enriched.oldRoleName || roles.get(String(enriched.oldRoleId));
    }
    if (enriched.newRoleId != null) {
      enriched.newRoleName = enriched.newRoleName || roles.get(String(enriched.newRoleId));
    }
    const affectedRoleId = enriched.affectedRoleId ?? enriched.targetRoleId ?? enriched.roleId;
    if (affectedRoleId != null) {
      enriched.affectedRoleName = enriched.affectedRoleName ||
        enriched.roleName ||
        roles.get(String(affectedRoleId));
    }
    if (enriched.roleId != null) {
      enriched.roleName = enriched.roleName || roles.get(String(enriched.roleId));
    }
  }

  const resolvedBusinessId = businessId || enriched.businessId;
  if (resolvedBusinessId) enriched.businessId = resolvedBusinessId;
  if (
    !enriched.businessName &&
    typeof resolvedBusinessId === 'string' &&
    UUID_PATTERN.test(resolvedBusinessId)
  ) {
    const { rows } = await dbQuery(
      `SELECT name
       FROM public.businesses
       WHERE id = $1::UUID
       LIMIT 1`,
      [resolvedBusinessId]
    );
    enriched.businessName = rows[0]?.name;
  }

  if (Array.isArray(enriched.changedFields)) {
    enriched.changedFieldsLabels = enriched.changedFields.map(fieldLabel);
  }

  return enriched;
}
