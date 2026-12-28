export const PERMISSION_ACTIONS = Object.freeze([
  'read',
  'create',
  'update',
  'delete',
]);

const FULL_ACCESS = [...PERMISSION_ACTIONS];
const ACTION_SET = new Set(PERMISSION_ACTIONS);

function parsePermissions(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function normalizePermissions(raw) {
  const parsed = parsePermissions(raw);
  if (!Array.isArray(parsed)) return [];

  const modules = new Map();
  for (const modulePermission of parsed) {
    if (
      !modulePermission ||
      typeof modulePermission.modulo !== 'string' ||
      !Array.isArray(modulePermission.features)
    ) {
      continue;
    }

    let module = modules.get(modulePermission.modulo);
    if (!module) {
      module = new Map();
      modules.set(modulePermission.modulo, module);
    }

    for (const feature of modulePermission.features) {
      const id = typeof feature === 'string' ? feature : feature?.id;
      if (typeof id !== 'string' || !id) continue;

      const actions = typeof feature === 'string'
        ? FULL_ACCESS
        : Object.prototype.hasOwnProperty.call(feature, 'actions')
          ? (Array.isArray(feature.actions)
            ? feature.actions.filter(action => ACTION_SET.has(action))
            : [])
          : ['read'];
      const existing = module.get(id) || [];
      module.set(id, [...new Set([...existing, ...actions])]);
    }
  }

  return [...modules.entries()].map(([modulo, features]) => ({
    modulo,
    features: [...features.entries()].map(([id, actions]) => ({ id, actions })),
  }));
}

export function validatePermissions(raw) {
  const parsed = parsePermissions(raw);
  if (!Array.isArray(parsed)) {
    return { valid: false, error: 'permissions must be an array' };
  }

  for (const modulePermission of parsed) {
    if (
      !modulePermission ||
      typeof modulePermission !== 'object' ||
      Array.isArray(modulePermission) ||
      typeof modulePermission.modulo !== 'string' ||
      !modulePermission.modulo.trim() ||
      !Array.isArray(modulePermission.features)
    ) {
      return { valid: false, error: 'Each permission requires modulo and features' };
    }

    for (const feature of modulePermission.features) {
      if (typeof feature === 'string' && feature.trim()) continue;
      if (
        !feature ||
        typeof feature !== 'object' ||
        Array.isArray(feature) ||
        typeof feature.id !== 'string' ||
        !feature.id.trim()
      ) {
        return { valid: false, error: 'Each feature requires an id' };
      }

      if (
        Object.prototype.hasOwnProperty.call(feature, 'actions') &&
        (!Array.isArray(feature.actions) ||
          feature.actions.some(action => !ACTION_SET.has(action)))
      ) {
        return {
          valid: false,
          error: `actions may contain only: ${PERMISSION_ACTIONS.join(', ')}`,
        };
      }
    }
  }

  return { valid: true, permissions: normalizePermissions(parsed) };
}

export function getFeatureActions(permissions, featureIdOrCode) {
  if (typeof featureIdOrCode !== 'string' || !featureIdOrCode) return [];
  const actions = new Set();
  const aliases = featureIdOrCode === 'inventory.composite_products'
    ? ['inventory.composite_products', 'inventory.recipes']
    : featureIdOrCode === 'inventory.recipes'
      ? ['inventory.recipes', 'inventory.composite_products']
      : [featureIdOrCode];
  for (const modulePermission of normalizePermissions(permissions)) {
    for (const feature of modulePermission.features) {
      if (aliases.includes(feature.id)) {
        feature.actions.forEach(action => actions.add(action));
      }
    }
  }
  return PERMISSION_ACTIONS.filter(action => actions.has(action));
}

export function getNavigationActions(permissions, feature, ownerHasFullAccess = false) {
  if (ownerHasFullAccess) return [...PERMISSION_ACTIONS];
  return [...new Set([
    ...getFeatureActions(permissions, feature.id),
    ...getFeatureActions(permissions, feature.code),
  ])];
}

export function getNavigationFeatures(features, permissions, ownerHasFullAccess = false) {
  return ownerHasFullAccess
    ? features
    : features.filter(feature =>
      getNavigationActions(permissions, feature).includes('read')
    );
}

export function hasFeatureAction(permissions, featureIdOrCode, action) {
  return ACTION_SET.has(action) &&
    getFeatureActions(permissions, featureIdOrCode).includes(action);
}

export function buildModuleMap(permissions) {
  return new Map(
    normalizePermissions(permissions).map(modulePermission => [
      modulePermission.modulo,
      new Map(modulePermission.features.map(feature => [
        feature.id,
        new Set(feature.actions),
      ])),
    ])
  );
}
