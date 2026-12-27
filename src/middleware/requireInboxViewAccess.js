import { getNotificationRoleCapabilities } from '../services/inboxAccessService.js';
import { getSchemaName } from '../utils/tenantHelper.js';

const MODULE_DISABLED_MESSAGE = 'Módulo de notificaciones no habilitado para este negocio';
const INBOX_DISABLED_MESSAGE = 'La bandeja de notificaciones no está habilitada para este negocio';
const VIEW_FORBIDDEN_MESSAGE =
  'No tienes permiso para ver las notificaciones de este negocio';

export default async function requireInboxViewAccess(req, res, next) {
  try {
    const schemaName = await getSchemaName(req);
    const access = await getNotificationRoleCapabilities({
      businessId: req.businessId,
      schemaName,
      userId: req.user?.userId,
    });
    if (access.canView === true) return next();
    const inboxEnabled = access.moduleEnabled && access.push;
    return res.status(403).json({
      code: inboxEnabled ? 'FORBIDDEN' : 'FEATURE_NOT_ENABLED',
      message: inboxEnabled
        ? VIEW_FORBIDDEN_MESSAGE
        : access.moduleEnabled
          ? INBOX_DISABLED_MESSAGE
          : MODULE_DISABLED_MESSAGE,
    });
  } catch (error) {
    return next(error);
  }
}
