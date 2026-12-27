import { getInboxRoleCapabilities } from '../services/inboxAccessService.js';
import { getSchemaName } from '../utils/tenantHelper.js';

const MODULE_DISABLED_MESSAGE = 'Módulo Inbox no habilitado para este negocio';
const INBOX_DISABLED_MESSAGE = 'La bandeja Inbox no está habilitada para este negocio';
const VIEW_FORBIDDEN_MESSAGE =
  'No tienes permiso para ver la bandeja Inbox de este negocio';

export default async function requireInboxViewAccess(req, res, next) {
  try {
    const schemaName = await getSchemaName(req);
    const access = await getInboxRoleCapabilities({
      businessId: req.businessId,
      schemaName,
      userId: req.user?.userId,
    });
    if (access.canView === true) return next();
    const inboxEnabled = access.moduleEnabled && access.featureEnabled;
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
