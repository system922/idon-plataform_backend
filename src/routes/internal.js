import { Router } from 'express';
import { authMiddleware, adminMiddleware } from '../middleware/auth.js';
import { getRedisMetrics } from '../utils/redisMetrics.js';
import { createInboxNotification, publishSystemAnnouncement } from '../services/inboxService.js';
import { query } from '../config/database.js';

const router = Router();

router.get('/cache-metrics', authMiddleware, adminMiddleware, (req, res) => {
  res.json({
    ok: true,
    data: getRedisMetrics(),
  });
});

router.post('/notifications', async (req, res) => {
  try {
    const idempotencyKey = req.get('Idempotency-Key');
    if (!idempotencyKey || idempotencyKey.length > 200) {
      return res.status(400).json({
        success: false,
        message: 'Idempotency-Key es requerida y no puede superar 200 caracteres',
      });
    }
    const businessId = req.body?.businessId;
    if (typeof businessId !== 'string') {
      return res.status(400).json({ success: false, message: 'businessId es requerido' });
    }
    const { rows } = await query(
      `SELECT schema_name
       FROM public.businesses
       WHERE id = $1 AND is_active = TRUE
       LIMIT 1`,
      [businessId]
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: 'Empresa no encontrada o inactiva' });
    }
    const notification = { ...req.body };
    const audience = notification.audience;
    delete notification.businessId;
    delete notification.audience;
    delete notification.createdBy;
    const result = await createInboxNotification({
      businessId,
      schemaName: rows[0].schema_name,
      notification: {
        ...notification,
        audience,
        idempotencyKey,
      },
    });
    return res.status(result.created ? 201 : 200).json({
      success: true,
      data: { id: result.id, created: result.created },
    });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      message: error.message || 'No se pudo crear la notificación',
    });
  }
});

router.post('/system-announcements', async (req, res) => {
  try {
    const idempotencyKey = req.get('Idempotency-Key');
    if (!idempotencyKey || idempotencyKey.length > 200) {
      return res.status(400).json({
        success: false,
        message: 'Idempotency-Key es requerida y no puede superar 200 caracteres',
      });
    }
    const data = await publishSystemAnnouncement({
      ...req.body,
      idempotencyKey,
    }, req.user?.userId);
    return res.status(data.created ? 201 : 200).json({ success: true, data });
  } catch (error) {
    return res.status(error.status || 500).json({
      success: false,
      message: error.message || 'No se pudo publicar el anuncio',
    });
  }
});

export default router;
