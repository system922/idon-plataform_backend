import { Router } from 'express';
import requireInboxViewAccess from '../middleware/requireInboxViewAccess.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import {
  getInboxRoleCapabilities,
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
    const [inboxAccess, notificationAccess] = await Promise.all([
      getInboxRoleCapabilities({
        businessId: req.businessId,
        schemaName,
        userId: req.user.userId,
      }),
      getNotificationRoleCapabilities({
        businessId: req.businessId,
        schemaName,
        userId: req.user.userId,
      }),
    ]);
    return res.json({
      data: {
        canView: inboxAccess.canView,
        enabledInbox: inboxAccess.canView,
        channels: {
          inApp: inboxAccess.canView,
          push: notificationAccess.permissions.push === true,
          email: notificationAccess.permissions.email === true,
        },
        scheduled: notificationAccess.scheduled &&
          notificationAccess.permissions.scheduled === true,
        canConfigure: inboxAccess.canConfigure,
        canEdit: {
          ...notificationAccess.canEdit,
          inbox: inboxAccess.canConfigure,
        },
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

router.get('/', requireInboxViewAccess, async (req, res) => {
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

async function requirePreferencesReadAccess(req, res, next) {
  try {
    const schemaName = await getSchemaName(req);
    const [inboxAccess, notificationAccess] = await Promise.all([
      getInboxRoleCapabilities({
        businessId: req.businessId,
        schemaName,
        userId: req.user.userId,
      }),
      getNotificationRoleCapabilities({
        businessId: req.businessId,
        schemaName,
        userId: req.user.userId,
      }),
    ]);
    if (inboxAccess.canView || notificationAccess.canView) return next();
    return res.status(403).json({
      success: false,
      code: 'NOTIFICATION_CONFIGURATION_FORBIDDEN',
      message: 'No tienes permiso para consultar estas preferencias',
    });
  } catch (error) {
    return next(error);
  }
}

async function requirePreferenceUpdatePermission(req, res, next) {
  const wantsInboxUpdate = typeof req.body?.inAppEnabled === 'boolean';
  const wantsPushUpdate = typeof req.body?.pushEnabled === 'boolean';
  const wantsEmailUpdate = typeof req.body?.emailEnabled === 'boolean';
  if (!wantsInboxUpdate && !wantsPushUpdate && !wantsEmailUpdate) {
    return res.status(400).json({
      success: false,
      message: 'Se requiere una preferencia de canal válida',
    });
  }

  try {
    const schemaName = await getSchemaName(req);
    const [inboxAccess, notificationAccess] = await Promise.all([
      wantsInboxUpdate
        ? getInboxRoleCapabilities({
          businessId: req.businessId,
          schemaName,
          userId: req.user.userId,
        })
        : null,
      wantsPushUpdate || wantsEmailUpdate
        ? getNotificationRoleCapabilities({
          businessId: req.businessId,
          schemaName,
          userId: req.user.userId,
        })
        : null,
    ]);
    const allowed = (!wantsInboxUpdate || inboxAccess.canConfigure === true) &&
      (!wantsPushUpdate || notificationAccess.canEdit?.push === true) &&
      (!wantsEmailUpdate || notificationAccess.canEdit?.email === true);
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

router.get('/preferences', requirePreferencesReadAccess, async (req, res) => {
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
