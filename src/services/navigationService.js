import { query } from '../config/database.js';
import logger from '../utils/logger.js';
import { getFeatureActions, normalizePermissions } from '../utils/permissions.js';
import {
  getInboxRoleCapabilities,
  getNotificationRoleCapabilities,
} from './inboxAccessService.js';

const toSlug = (str = '') =>
  str.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

// ----------------------
// Nivel 2: Menu normal
// ----------------------
export const getNavigationMenu = async (businessId, userId) => {
  try {
    // Get user's role in the business
    const roleResult = await query(
      `SELECT r.id as role_id, r.code as role_code, r.name as role_name, r.permissions,
              b.schema_name
       FROM public.business_users bu
       JOIN public.roles r ON bu.role_id = r.id
       JOIN public.businesses b ON b.id = bu.business_id
       WHERE bu.business_id = $1 AND bu.user_id = $2 AND bu.is_active = TRUE`,
      [businessId, userId]
    );

    if (roleResult.rows.length === 0) {
      throw new Error('User not associated with this business');
    }

    const { role_id, role_code, role_name, permissions, schema_name: schemaName } = roleResult.rows[0];
    const [inboxAccess, notificationAccess] = await Promise.all([
      getInboxRoleCapabilities({ businessId, schemaName, userId }),
      getNotificationRoleCapabilities({ businessId, schemaName, userId }),
    ]);

    // Get active modules for the business
    const modulesResult = await query(
      `SELECT m.id, m.code, m.name, m.icon, m.icon_code, m.sort_order
       FROM public.business_modules bm
       JOIN public.modules m ON bm.module_id = m.id
       WHERE bm.business_id = $1 AND bm.is_active = true AND m.is_active = true
       ORDER BY m.sort_order ASC`,
      [businessId]
    );

    const modules = modulesResult.rows;

    // Build menu structure
    const menu = [];

    for (const module of modules) {
      // Get active features for this module and business
      const featuresResult = await query(
        `SELECT f.id, f.code, f.name, f.description, f.icon_code
         FROM public.business_features bf
         JOIN public.features f ON bf.feature_id = f.id
         WHERE bf.business_id = $1 AND f.module_id = $2
           AND bf.is_active = true AND f.is_active = true
         ORDER BY f.name ASC`,
        [businessId, module.id]
      );

      const features = featuresResult.rows;

      // Build menu pages from features
      const pages = features.flatMap(feature => {
        if (feature.code === 'inbox.view' && !inboxAccess.canView) return [];
        const notificationAction = {
          'notifications.push': 'push',
          'notifications.email': 'email',
          'notifications.scheduled': 'scheduled',
        }[feature.code];
        if (
          notificationAction &&
          notificationAccess.permissions[notificationAction] !== true
        ) return [];
        const actions = [...new Set([
          ...getFeatureActions(permissions, feature.id),
          ...getFeatureActions(permissions, feature.code),
        ])];
        if (feature.code === 'inbox.view') {
          actions.push('read');
          if (inboxAccess.canConfigure) actions.push('update');
        } else if (notificationAction) {
          actions.push('read');
          if (notificationAccess.canEdit[notificationAction]) actions.push('update');
        } else if (!actions.includes('read')) return [];
        return [{
          id: feature.id,
          code: feature.code,
          name: feature.name,
          icon_code: feature.icon_code,
          path: `/${module.code}/${toSlug(feature.name)}`,
          icon: null,
          permissions: {
            canView: actions.includes('read'),
            canCreate: actions.includes('create'),
            canEdit: actions.includes('update'),
            canDelete: actions.includes('delete'),
          },
        }];
      });

      if (pages.length > 0) {
        menu.push({
          id: module.id,
          code: module.code,
          name: module.name,
          icon: module.icon,
          icon_code: module.icon_code,
          pages,
        });
      }
    }

    return {
      role: {
        id: role_id,
        code: role_code,
        name: role_name,
      },
      modules: menu,
    };
  } catch (error) {
    logger.error('Error building navigation menu:', error);
    throw error;
  }
};

// ----------------------
// Nivel 3: Menu filtrado por schema y permissions JSONB
// ----------------------
/**
 * businessId: public.businesses.id
 * userId:     id en el esquema (por ejemplo, en tenant_prueba_final.users)
 * schema:     nombre del esquema correspondiente al negocio (ej: tenant_prueba_final)
 */
export const getNavigationMenuLevel3 = async (businessId, userId, schema) => {
  try {
    logger.info(`[MENU-L3] businessId=${businessId}, userId=${userId}, schema=${schema}`);

    // Rol del usuario y permisos en el schema
    const userRoleRes = await query(
      `SELECT u.role_id, r.name as role_name, r.permissions
        FROM ${schema}.users u
        JOIN ${schema}.roles r ON u.role_id = r.id
       WHERE u.id = $1`, [userId]
    );
    if (!userRoleRes.rows.length) {
      logger.warn(`[MENU-L3] Usuario/rol NO encontrado en schema`);
      throw new Error('User/Role not found in schema');
    }

    const { role_id, role_name, permissions } = userRoleRes.rows[0];
    logger.info(`[MENU-L3] Rol: ${role_name} (role_id=${role_id})`);
    logger.info(`[MENU-L3] Permissions JSON extraído:\n${permissions}`);

    const perms = normalizePermissions(permissions);
    const [inboxAccess, notificationAccess] = await Promise.all([
      getInboxRoleCapabilities({ businessId, schemaName: schema, userId }),
      getNotificationRoleCapabilities({ businessId, schemaName: schema, userId }),
    ]);
    const addCapabilityPermission = (moduleId, moduleCode, featureId, canView, canEdit) => {
      if (!canView || !featureId) return;
      let modulePermission = perms.find(permission =>
        permission.modulo === moduleId || permission.modulo === moduleCode
      );
      if (!modulePermission) {
        modulePermission = { modulo: moduleId, features: [] };
        perms.push(modulePermission);
      }
      let featurePermission = modulePermission.features.find(feature =>
        feature.id === featureId
      );
      if (!featurePermission) {
        featurePermission = { id: featureId, actions: [] };
        modulePermission.features.push(featurePermission);
      }
      featurePermission.actions = [...new Set([
        ...(featurePermission.actions || []),
        'read',
        ...(canEdit ? ['update'] : []),
      ])];
    };
    addCapabilityPermission(
      inboxAccess.moduleId,
      'inbox',
      inboxAccess.featureId,
      inboxAccess.canView,
      inboxAccess.canConfigure
    );
    for (const featureCode of ['push', 'email', 'scheduled']) {
      addCapabilityPermission(
        notificationAccess.moduleId,
        'notifications',
        notificationAccess.featureIds[featureCode],
        notificationAccess.permissions[featureCode] === true,
        notificationAccess.canEdit[featureCode] === true
      );
    }
    logger.info(`[MENU-L3] Permissions parseados: ${JSON.stringify(perms, null, 2)}`);

    // Módulos activos en el negocio (public)
    const modulesResult = await query(
      `SELECT m.id, m.code, m.name, m.icon, m.icon_code, m.sort_order
         FROM public.business_modules bm
         JOIN public.modules m ON bm.module_id = m.id
        WHERE bm.business_id = $1 AND bm.is_active = true AND m.is_active = true
        ORDER BY m.sort_order ASC`, [businessId]
    );
    const modules = modulesResult.rows;
    logger.info(`[MENU-L3] Módulos activos del negocio: ${modules.length} encontrados`);
    modules.forEach(m => logger.info(`[MENU-L3]   - ${m.name} (id=${m.id}, code=${m.code})`));

    // Armado final de menú
    const menu = [];
    for (const permiso of perms) {
      const module = modules.find(m => m.id === permiso.modulo || m.code === permiso.modulo);
      if (!module) continue;

      // Buscar todas las features (funcionalidades) de ese módulo -- solo si existen y son permitidas
      const featuresResult = await query(
        `SELECT f.id, f.code, f.name, f.description, f.icon_code
           FROM public.features f
          WHERE f.module_id = $1`,
        [module.id]
      );
      const allowedFeatures = featuresResult.rows.filter(feature => {
        if (feature.code === 'inbox.view') return inboxAccess.canView;
        const notificationAction = {
          'notifications.push': 'push',
          'notifications.email': 'email',
          'notifications.scheduled': 'scheduled',
        }[feature.code];
        if (notificationAction) {
          return notificationAccess.permissions[notificationAction] === true;
        }
        return getFeatureActions(perms, feature.id).includes('read') ||
          getFeatureActions(perms, feature.code).includes('read');
      });
      if (!allowedFeatures.length) continue;

      // Armar menú para este módulo
      menu.push({
        id: module.id,
        code: module.code,
        name: module.name,
        icon: module.icon,
        icon_code: module.icon_code,
        pages: allowedFeatures.map(feature => {
          const actions = [...new Set([
            ...getFeatureActions(perms, feature.id),
            ...getFeatureActions(perms, feature.code),
          ])];
          return {
            id: feature.id,
            code: feature.code,
            name: feature.name,
            description: feature.description,
            icon_code: feature.icon_code,
            path: `/${module.code}/${toSlug(feature.name)}`,
            icon: null,
            permissions: {
              canView: actions.includes('read'),
              canCreate: actions.includes('create'),
              canEdit: actions.includes('update'),
              canDelete: actions.includes('delete'),
            },
          };
        })
      });
    }

    logger.info(`[MENU-L3] >>> MENÚ FINAL ARMADO (modulos): ${menu.length}`);
    menu.forEach(m => logger.info(`[MENU-L3-MOD] ${m.name} -> ${m.pages.map(p => p.name).join(', ')}`));

    return {
      role: { id: role_id, name: role_name },
      modules: menu,
    };
  } catch (error) {
    logger.error('Error building navigation menu for level 3:', error);
    throw error;
  }
};

export const getBusinessInfo = async (businessId) => {
  try {
    const result = await query(
      `SELECT b.id, b.slug, b.name, b.is_active, b.is_verified,
              bt.code as type_code, bt.name as type_name,
              s.status as subscription_status, s.amount_monthly, s.amount_annual
       FROM public.businesses b
       JOIN public.business_types bt ON b.business_type_id = bt.id
       LEFT JOIN public.subscriptions s ON b.id = s.business_id
       WHERE b.id = $1`,
      [businessId]
    );

    if (result.rows.length === 0) {
      throw new Error('Business not found');
    }

    return result.rows[0];
  } catch (error) {
    logger.error('Error fetching business info:', error);
    throw error;
  }
};

export const getBusinessModules = async (businessId) => {
  try {
    const result = await query(
      `SELECT m.id, m.code, m.name, m.description, m.price_monthly, m.price_annual, m.icon,
              m.icon_code,
              bm.is_active, bm.activated_at
       FROM public.business_modules bm
       JOIN public.modules m ON bm.module_id = m.id
       WHERE bm.business_id = $1
       ORDER BY m.sort_order ASC`,
      [businessId]
    );

    return result.rows;
  } catch (error) {
    logger.error('Error fetching business modules:', error);
    throw error;
  }
};

export const getBusinessModulesWithFeatures = async (businessId) => {
  try {
    const modulesResult = await query(
      `SELECT m.id, m.code, m.name, m.description, m.price_monthly, m.price_annual, m.icon,
              m.icon_code,
              bm.is_active, bm.activated_at, m.sort_order
       FROM public.business_modules bm
       JOIN public.modules m ON bm.module_id = m.id
       WHERE bm.business_id = $1 AND bm.is_active = true
       ORDER BY m.sort_order ASC`,
      [businessId]
    );
    const modules = modulesResult.rows;
    for (const module of modules) {
      const featuresResult = await query(
        `SELECT f.id, f.code, f.name, f.description, f.icon_code, f.is_premium
         FROM public.business_features bf
         JOIN public.features f ON bf.feature_id = f.id
         WHERE bf.business_id = $1 AND f.module_id = $2 AND bf.is_active = true
         ORDER BY f.name ASC`,
        [businessId, module.id]
      );
      module.features = featuresResult.rows.map(f => ({
        id: f.id,
        code: f.code,
        name: f.name,
        description: f.description,
        icon_code: f.icon_code,
        is_premium: f.is_premium
      }));
    }
    return modules;
  } catch (error) {
    logger.error('Error fetching business modules with features:', error);
    throw error;
  }
};