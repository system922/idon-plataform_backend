import { Router } from 'express';
import requireInboxViewAccess from '../middleware/requireInboxViewAccess.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import {
  getNotificationRoleCapabilities,
} from '../services/inboxAccessService.js';
import {
  getInboxDetail,
  getInboxPreferences,
  listInbox,
  markAllInboxRead,
  markInboxRead,
  updateInboxPreference,
} from '../services/inboxService.js';

const router = Router();

router.get('/access', async (req, res) => {
  try {
    const schemaName = await getSchemaName(req);
    const access = await getNotificationRoleCapabilities({
      businessId: req.businessId,
      schemaName,
      userId: req.user.userId,
    });
    const canView = access.canView === true;
    return res.json({
      data: {
        canView,
        enabledInbox: canView,
        channels: {
          inApp: canView && access.permissions.push === true,
          push: canView && access.permissions.push === true,
          email: canView && access.permissions.email === true,
        },
        scheduled: canView &&
          access.scheduled &&
          access.permissions.scheduled === true,
        canConfigure: access.canConfigure,
        canEdit: access.canEdit,
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
});

function parseLimit(value) {
  if (value === undefined) return 20;
  if (!/^\d+$/.test(String(value))) return NaN;
  return Number(value);
}

function parseIsRead(value) {
  if (value === undefined) return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function sendError(res, error) {
  return res.status(error.status || 500).json({
    success: false,
    message: error.message || 'No se pudo procesar la solicitud',
  });
}

router.get('/', async (req, res) => {
  try {
    const schemaName = await getSchemaName(req);
    const limit = parseLimit(req.query.limit);
    const isRead = parseIsRead(req.query.isRead);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      return res.status(400).json({ success: false, message: 'limit debe estar entre 1 y 50' });
    }
    if (isRead === undefined) {
      return res.status(400).json({ success: false, message: 'isRead debe ser true o false' });
    }
    const result = await listInbox({
      schemaName,
      businessId: req.businessId,
      userId: req.user.userId,
      limit,
      category: req.query.category || null,
      isRead,
      cursor: req.query.cursor || null,
    });
    return res.json(result);
  } catch (error) {
    return sendError(res, error);
  }
});

async function requireNotificationConfigurationAccess(req, res, next) {
  try {
    const schemaName = await getSchemaName(req);
    const access = await getNotificationRoleCapabilities({
      businessId: req.businessId,
      schemaName,
      userId: req.user.userId,
    });
    if (access.canConfigure !== true) {
      return res.status(403).json({
        success: false,
        code: 'NOTIFICATION_CONFIGURATION_FORBIDDEN',
        message: 'No tienes permiso para configurar las notificaciones de este negocio',
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

async function requirePreferenceUpdatePermission(req, res, next) {
  const featureRefs = [];
  if (typeof req.body?.inAppEnabled === 'boolean' ||
      typeof req.body?.pushEnabled === 'boolean') {
    featureRefs.push('notifications.push');
  }
  if (typeof req.body?.emailEnabled === 'boolean') {
    featureRefs.push('notifications.email');
  }
  if (!featureRefs.length) {
    return res.status(400).json({
      success: false,
      message: 'Se requiere una preferencia de canal válida',
    });
  }

  try {
    const schemaName = await getSchemaName(req);
    const access = await getNotificationRoleCapabilities({
      businessId: req.businessId,
      schemaName,
      userId: req.user.userId,
    });
    const allowed = featureRefs.every(featureRef => (
      access.canEdit?.[featureRef === 'notifications.email' ? 'email' : 'push'] === true
    ));
    if (!allowed) {
      return res.status(403).json({
        success: false,
        code: 'NOTIFICATION_CONFIGURATION_FORBIDDEN',
        message: 'No tienes permiso para editar estas preferencias de notificación',
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

router.get('/preferences', requireNotificationConfigurationAccess, async (req, res) => {
  try {
    const schemaName = await getSchemaName(req);
    const data = await getInboxPreferences({
      schemaName,
      userId: req.user.userId,
    });
    return res.json({ data });
  } catch (error) {
    return sendError(res, error);
  }
});

router.patch('/preferences', requirePreferenceUpdatePermission, async (req, res) => {
  try {
    const schemaName = await getSchemaName(req);
    const preference = await updateInboxPreference({
      businessId: req.businessId,
      schemaName,
      userId: req.user.userId,
      preference: req.body,
    });
    return res.json({ data: preference });
  } catch (error) {
    return sendError(res, error);
  }
});

router.use(requireInboxViewAccess);

router.patch('/read-all', async (req, res) => {
  try {
    const schemaName = await getSchemaName(req);
    const result = await markAllInboxRead({
      schemaName,
      businessId: req.businessId,
      userId: req.user.userId,
    });
    return res.json(result);
  } catch (error) {
    return sendError(res, error);
  }
});

router.get('/:source/:id', async (req, res) => {
  try {
    const schemaName = await getSchemaName(req);
    const data = await getInboxDetail({
      schemaName,
      businessId: req.businessId,
      userId: req.user.userId,
      source: req.params.source,
      id: req.params.id,
    });
    return res.json({ data });
  } catch (error) {
    return sendError(res, error);
  }
});

router.patch('/:source/:id/read', async (req, res) => {
  try {
    const schemaName = await getSchemaName(req);
    const result = await markInboxRead({
      schemaName,
      businessId: req.businessId,
      userId: req.user.userId,
      source: req.params.source,
      id: req.params.id,
    });
    return res.json(result);
  } catch (error) {
    return sendError(res, error);
  }
});

export default router;
