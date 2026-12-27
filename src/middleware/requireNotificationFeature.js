import { getNotificationCapabilities } from '../services/inboxAccessService.js';

const FEATURE_MESSAGES = {
  'notifications.push': 'Módulo de notificaciones push no habilitado para este negocio',
  'notifications.email': 'Módulo de notificaciones por correo no habilitado para este negocio',
  'notifications.scheduled': 'Notificaciones programadas no habilitadas para este negocio',
};

export function requireNotificationFeature(featureCode) {
  if (!Object.prototype.hasOwnProperty.call(FEATURE_MESSAGES, featureCode)) {
    throw new TypeError('Unsupported notification feature');
  }

  return async function notificationFeatureGate(req, res, next) {
    try {
      const capabilities = await getNotificationCapabilities(req.businessId);
      const enabled = featureCode === 'notifications.push'
        ? capabilities.push
        : featureCode === 'notifications.email'
          ? capabilities.email
          : capabilities.scheduled;
      if (enabled) return next();
      return res.status(403).json({
        code: 'FEATURE_NOT_ENABLED',
        message: FEATURE_MESSAGES[featureCode],
      });
    } catch (error) {
      return next(error);
    }
  };
}
