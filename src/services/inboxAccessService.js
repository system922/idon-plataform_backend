import { query } from '../config/database.js';
import { hasFeatureAction, normalizePermissions } from '../utils/permissions.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';

const NOTIFICATION_FEATURE_CODES = [
  'notifications.push',
  'notifications.email',
  'notifications.scheduled',
];

export async function hasActiveFeatureReadAccess({
  businessId,
  schemaName,
  userId,
  featureCodes = [],
  requiredFeatureGroups = [],
  dbQuery = query,
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!businessId || !schema || !userId || !featureCodes.length) return false;
  const groups = requiredFeatureGroups.filter(group => Array.isArray(group) && group.length);
  const codes = [...new Set([
    ...featureCodes,
    ...groups.flat().filter(code => typeof code === 'string' && code),
  ])];
  if (codes.some(code => typeof code !== 'string' || !code)) return false;

  const { rows: features } = await dbQuery(
    `SELECT f.id::TEXT AS id, f.code, m.id::TEXT AS "moduleId", m.code AS "moduleCode"
     FROM public.business_features bf
     JOIN public.features f
       ON f.id = bf.feature_id AND f.is_active = TRUE
     JOIN public.business_modules bm
       ON bm.business_id = bf.business_id
      AND bm.module_id = f.module_id
      AND bm.is_active = TRUE
     JOIN public.modules m ON m.id = f.module_id AND m.is_active = TRUE
     WHERE bf.business_id = $1::UUID
       AND bf.is_active = TRUE
       AND f.code = ANY($2::TEXT[])`,
    [businessId, codes]
  );
  const featureByCode = new Map(features.map(feature => [feature.code, feature]));
  if (featureCodes.some(code => !featureByCode.has(code))) return false;
  if (groups.some(group => !group.some(code => featureByCode.has(code)))) return false;

  const { rows: tenantUsers } = await dbQuery(
    `SELECT tr.permissions AS "tenantPermissions",
            pr.permissions AS "membershipPermissions"
     FROM ${schema}.users u
     LEFT JOIN ${schema}.roles tr ON tr.id = u.role_id
     LEFT JOIN public.business_users bu
       ON bu.business_id = $1::UUID
      AND bu.user_id = u.id
      AND bu.is_active = TRUE
     LEFT JOIN public.roles pr ON pr.id = bu.role_id
     WHERE u.id = $2::UUID AND u.is_active = TRUE
     LIMIT 1`,
    [businessId, userId]
  );
  const user = tenantUsers[0];
  if (!user) return false;
  const permissionSets = [
    user.tenantPermissions,
    user.membershipPermissions,
  ].filter(Boolean);
  const canRead = code => {
    const feature = featureByCode.get(code);
    return Boolean(feature) && permissionSets.some(permissions =>
      (hasFeatureAction(permissions, feature.id, 'read') ||
        hasFeatureAction(permissions, feature.code, 'read')) &&
      normalizePermissions(permissions).some(modulePermission =>
        (modulePermission.modulo === feature.moduleId ||
          modulePermission.modulo === feature.moduleCode) &&
        modulePermission.features.some(item =>
          (item.id === feature.id || item.id === feature.code) &&
          item.actions.includes('read')
        )
      )
    );
  };

  return featureCodes.every(canRead) &&
    groups.every(group => group.some(canRead));
}

export async function getNotificationCapabilities(businessId, dbQuery = query) {
  const capabilities = {
    moduleEnabled: false,
    moduleId: null,
    push: false,
    email: false,
    scheduled: false,
    featureIds: {},
  };
  if (!businessId) return capabilities;

  const { rows } = await dbQuery(
    `SELECT m.id::TEXT AS "moduleId",
            f.id::TEXT AS id, f.code, f.is_premium AS "isPremium"
     FROM public.business_modules bm
     JOIN public.modules m
       ON m.id = bm.module_id
      AND m.code = 'notifications'
      AND m.is_active = TRUE
     LEFT JOIN public.business_features bf
       ON bf.business_id = bm.business_id
      AND bf.is_active = TRUE
     LEFT JOIN public.features f
       ON f.id = bf.feature_id
      AND f.module_id = m.id
      AND f.is_active = TRUE
      AND f.code = ANY($2::TEXT[])
     WHERE bm.business_id = $1
       AND bm.is_active = TRUE`,
    [businessId, NOTIFICATION_FEATURE_CODES]
  );
  if (!rows.length) return capabilities;
  capabilities.moduleEnabled = true;
  capabilities.moduleId = rows[0].moduleId;
  for (const feature of rows) {
    if (feature.code === 'notifications.push' && feature.isPremium !== true) {
      capabilities.push = true;
      capabilities.featureIds.push = feature.id;
    } else if (feature.code === 'notifications.email') {
      capabilities.email = true;
      capabilities.featureIds.email = feature.id;
    } else if (feature.code === 'notifications.scheduled') {
      capabilities.scheduled = true;
      capabilities.featureIds.scheduled = feature.id;
    }
  }
  return capabilities;
}

export async function getInboxCapabilities(businessId, dbQuery = query) {
  const capabilities = {
    moduleEnabled: false,
    featureEnabled: false,
    moduleId: null,
    featureId: null,
  };
  if (!businessId) return capabilities;

  const { rows } = await dbQuery(
    `SELECT m.id::TEXT AS "moduleId",
            f.id::TEXT AS "featureId"
     FROM public.business_modules bm
     JOIN public.modules m
       ON m.id = bm.module_id
      AND m.code = 'inbox'
      AND m.is_active = TRUE
     LEFT JOIN public.business_features bf
       ON bf.business_id = bm.business_id
      AND bf.is_active = TRUE
     LEFT JOIN public.features f
       ON f.id = bf.feature_id
      AND f.module_id = m.id
      AND f.code = 'inbox.view'
      AND f.is_active = TRUE
     WHERE bm.business_id = $1::UUID
       AND bm.is_active = TRUE`,
    [businessId]
  );
  if (!rows.length) return capabilities;

  capabilities.moduleEnabled = true;
  capabilities.moduleId = rows[0].moduleId;
  capabilities.featureId = rows.find(row => row.featureId)?.featureId || null;
  capabilities.featureEnabled = Boolean(capabilities.featureId);
  return capabilities;
}

function isBusinessAdminRole(role) {
  const normalized = String(role || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .trim();
  return /(^|\s)(admin|administrator|administrador)(\s|$)/.test(normalized);
}

export async function getNotificationRoleCapabilities({
  businessId,
  schemaName,
  userId,
  dbQuery = query,
}) {
  const capabilities = await getNotificationCapabilities(businessId, dbQuery);
  const emptyFeatureAccess = { push: false, email: false, scheduled: false };
  if (!userId || !capabilities.moduleEnabled) {
    return {
      ...capabilities,
      canView: false,
      canConfigure: false,
      canEdit: emptyFeatureAccess,
      permissions: emptyFeatureAccess,
    };
  }
  const schema = quoteTenantSchema(schemaName);

  const { rows: membershipRows } = await dbQuery(
    `SELECT bu.is_owner AS "isOwner",
            r.code AS "roleCode",
            r.name AS "roleName",
            r.permissions
     FROM public.business_users bu
     LEFT JOIN public.roles r ON r.id = bu.role_id
     WHERE bu.business_id = $1::UUID
       AND bu.user_id = $2::UUID
       AND bu.is_active = TRUE
     LIMIT 1`,
    [businessId, userId]
  );
  const membership = membershipRows[0];
  let tenantRole = null;
  if (schema) {
    const { rows } = await dbQuery(
      `SELECT r.name AS "roleName", r.permissions
       FROM ${schema}.users u
       LEFT JOIN ${schema}.roles r ON r.id = u.role_id
       WHERE u.id = $1::UUID AND u.is_active = TRUE
       LIMIT 1`,
      [userId]
    );
    tenantRole = rows[0] || null;
  }
  const isBusinessAdmin = membership?.isOwner === true ||
    isBusinessAdminRole(membership?.roleCode) ||
    isBusinessAdminRole(membership?.roleName) ||
    isBusinessAdminRole(tenantRole?.roleName);
  const permissionSets = [tenantRole?.permissions, membership?.permissions].filter(Boolean);
  const hasAction = (featureId, featureCode, action) => permissionSets.some(permissions =>
    normalizePermissions(permissions).some(modulePermission =>
      (modulePermission.modulo === capabilities.moduleId ||
        modulePermission.modulo === 'notifications') &&
      modulePermission.features.some(feature =>
        (feature.id === featureId || feature.id === featureCode) &&
        feature.actions.includes(action)
      )
    )
  );
  const featureStates = {
    push: capabilities.push && (
      isBusinessAdmin ||
      hasAction(capabilities.featureIds.push, 'notifications.push', 'read')
    ),
    email: capabilities.email && (
      isBusinessAdmin ||
      hasAction(capabilities.featureIds.email, 'notifications.email', 'read')
    ),
    scheduled: capabilities.scheduled && (
      isBusinessAdmin ||
      hasAction(capabilities.featureIds.scheduled, 'notifications.scheduled', 'read')
    ),
  };
  const canView = Object.values(featureStates).some(Boolean);
  const canEdit = {
    push: capabilities.push && (
      isBusinessAdmin ||
      hasAction(capabilities.featureIds.push, 'notifications.push', 'update')
    ),
    email: capabilities.email && (
      isBusinessAdmin ||
      hasAction(capabilities.featureIds.email, 'notifications.email', 'update')
    ),
    scheduled: capabilities.scheduled && (
      isBusinessAdmin ||
      hasAction(capabilities.featureIds.scheduled, 'notifications.scheduled', 'update')
    ),
  };
  const canConfigure = Object.values(canEdit).some(Boolean);
  return {
    ...capabilities,
    canView,
    canConfigure,
    canEdit,
    permissions: featureStates,
  };
}

export async function getInboxRoleCapabilities({
  businessId,
  schemaName,
  userId,
  dbQuery = query,
}) {
  const capabilities = await getInboxCapabilities(businessId, dbQuery);
  const disabled = {
    ...capabilities,
    enabledInbox: false,
    canView: false,
    canConfigure: false,
    permissions: { view: false, configure: false },
  };
  if (
    !userId ||
    !capabilities.moduleEnabled ||
    !capabilities.featureEnabled
  ) return disabled;

  const schema = quoteTenantSchema(schemaName);
  const { rows: membershipRows } = await dbQuery(
    `SELECT bu.is_owner AS "isOwner",
            r.code AS "roleCode",
            r.name AS "roleName",
            r.permissions
     FROM public.business_users bu
     LEFT JOIN public.roles r ON r.id = bu.role_id
     WHERE bu.business_id = $1::UUID
       AND bu.user_id = $2::UUID
       AND bu.is_active = TRUE
     LIMIT 1`,
    [businessId, userId]
  );
  let tenantRole = null;
  if (schema) {
    const { rows } = await dbQuery(
      `SELECT r.name AS "roleName", r.permissions
       FROM ${schema}.users u
       LEFT JOIN ${schema}.roles r ON r.id = u.role_id
       WHERE u.id = $1::UUID AND u.is_active = TRUE
       LIMIT 1`,
      [userId]
    );
    tenantRole = rows[0] || null;
  }

  const membership = membershipRows[0];
  const isBusinessAdmin = membership?.isOwner === true ||
    isBusinessAdminRole(membership?.roleCode) ||
    isBusinessAdminRole(membership?.roleName) ||
    isBusinessAdminRole(tenantRole?.roleName);
  const permissionSets = [
    tenantRole?.permissions,
    membership?.permissions,
  ].filter(Boolean);
  const hasAction = action => permissionSets.some(permissions =>
    normalizePermissions(permissions).some(modulePermission =>
      (modulePermission.modulo === capabilities.moduleId ||
        modulePermission.modulo === 'inbox') &&
      modulePermission.features.some(feature =>
        (feature.id === capabilities.featureId || feature.id === 'inbox.view') &&
        feature.actions.includes(action)
      )
    )
  );
  const canView = isBusinessAdmin || hasAction('read');
  const canConfigure = isBusinessAdmin || hasAction('update');

  return {
    ...capabilities,
    enabledInbox: canView,
    canView,
    canConfigure,
    permissions: { view: canView, configure: canConfigure },
  };
}
