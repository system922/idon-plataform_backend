import express from 'express';
import { query } from '../../config/database.js';
import {
  getNeonBackupEnvironmentStatus,
  neonBackupService,
  NeonBackupError,
  scheduleSupportForPlan,
} from '../../services/neonBackupService.js';

const router = express.Router();

const DEFAULT_BACKUP_SETTINGS = {
  auto_backup: false,
  frequency: 'daily',
  time: '02:00',
  retention_days: 30,
};

const requireSuperAdmin = async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT role, is_active
       FROM public.admin_users
       WHERE id = $1`,
      [req.user?.id]
    );
    if (!rows.length || !rows[0].is_active || rows[0].role !== 'super_admin') {
      return res.status(403).json({
        ok: false,
        message: 'Solo un super administrador puede gestionar los respaldos de Neon.',
      });
    }
    return next();
  } catch (error) {
    return next(error);
  }
};

const sendBackupError = (res, error) => {
  if (error instanceof NeonBackupError) {
    return res.status(error.statusCode).json({ ok: false, message: error.message, code: error.code });
  }
  return res.status(500).json({ ok: false, message: 'No se pudo completar la operación de respaldos.' });
};

const getStoredBackupConfig = async (projectId, branchId) => {
  if (!projectId || !branchId) return null;
  const { rows } = await query(
    `SELECT frequency, hour, retention_days, enabled, updated_at
     FROM public.backup_config
     WHERE project_id = $1 AND branch_id = $2`,
    [projectId, branchId]
  );
  return rows[0] || null;
};

const saveBackupConfig = async ({ projectId, branchId, settings, hour, userId }) => {
  await query(
    `INSERT INTO public.backup_config
       (project_id, branch_id, frequency, hour, retention_days, enabled, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
     ON CONFLICT (project_id, branch_id) DO UPDATE
     SET frequency = EXCLUDED.frequency,
         hour = EXCLUDED.hour,
         retention_days = EXCLUDED.retention_days,
         enabled = EXCLUDED.enabled,
         updated_by = EXCLUDED.updated_by,
         updated_at = NOW()`,
    [
      projectId,
      branchId,
      settings.frequency,
      hour,
      settings.retention_days,
      settings.auto_backup,
      userId,
    ]
  );
};

const settingsFromSchedule = schedule => {
  const entry = schedule[0];
  if (!entry) {
    return { ...DEFAULT_BACKUP_SETTINGS, auto_backup: false };
  }
  return {
    auto_backup: true,
    frequency: entry.frequency,
    time: `${String(entry.hour ?? 2).padStart(2, '0')}:00`,
    retention_days: entry.retention_seconds
      ? Math.ceil(entry.retention_seconds / 86400)
      : 35,
  };
};

const settingsFromStoredConfig = stored => stored
  ? {
    auto_backup: stored.enabled,
    frequency: stored.frequency || DEFAULT_BACKUP_SETTINGS.frequency,
    time: `${String(stored.hour ?? 2).padStart(2, '0')}:00`,
    retention_days: stored.retention_days || DEFAULT_BACKUP_SETTINGS.retention_days,
  }
  : DEFAULT_BACKUP_SETTINGS;

const validateBackupSettings = body => {
  const settings = body?.settings;
  if (!settings || typeof settings !== 'object') {
    throw new NeonBackupError(400, 'La configuración de respaldos es obligatoria.', 'INVALID_BACKUP_CONFIG');
  }
  if (typeof settings.auto_backup !== 'boolean') {
    throw new NeonBackupError(400, 'El estado de respaldos automáticos no es válido.', 'INVALID_BACKUP_CONFIG');
  }
  if (!['daily', 'weekly', 'monthly'].includes(settings.frequency)) {
    throw new NeonBackupError(400, 'La frecuencia debe ser diaria, semanal o mensual.', 'INVALID_BACKUP_CONFIG');
  }
  if (!Number.isInteger(settings.retention_days) || settings.retention_days < 1 || settings.retention_days > 365) {
    throw new NeonBackupError(400, 'La retención debe estar entre 1 y 365 días.', 'INVALID_BACKUP_CONFIG');
  }
  if (settings.auto_backup && settings.retention_days > 35) {
    throw new NeonBackupError(400, 'Los respaldos programados de Neon permiten una retención máxima de 35 días.', 'SCHEDULE_RETENTION_LIMIT');
  }
  if (typeof settings.time !== 'string' || !/^([01]\d|2[0-3]):00$/.test(settings.time)) {
    throw new NeonBackupError(400, 'Neon programa respaldos por hora UTC; selecciona una hora en punto.', 'INVALID_BACKUP_TIME');
  }

  return { settings, hour: Number(settings.time.slice(0, 2)) };
};

// Keep backups within the existing authenticated admin router; every endpoint
// additionally verifies the administrator's current super_admin role.
router.get('/backups', requireSuperAdmin, async (req, res) => {
  try {
    const environment = getNeonBackupEnvironmentStatus();
    let snapshots = [];
    if (environment.configured) {
      snapshots = await neonBackupService.listSnapshots({ userId: req.user.id });
    } else {
      await neonBackupService.recordLocalOperation({
        action: 'list',
        userId: req.user.id,
        status: 'failed',
        error: `Neon backups disabled: ${environment.missing.join(', ')}`,
        metadata: { operation: 'list_snapshots', skipped: true },
      });
    }
    const runs = environment.projectConfigured && environment.branchConfigured
      ? await query(
        `SELECT id, snapshot_id, name, action, status, started_at, completed_at,
                duration_ms, size_bytes, error, metadata
         FROM public.backup_runs
         WHERE project_id = $1 AND branch_id = $2
         ORDER BY created_at DESC
         LIMIT 30`,
        [process.env.NEON_PROJECT_ID?.trim(), process.env.NEON_BRANCH_ID?.trim()]
      )
      : { rows: [] };

    res.json({
      ok: true,
      enabled: environment.configured,
      message: environment.configured
        ? null
        : `Respaldos de Neon deshabilitados. Configura: ${environment.missing.join(', ')}.`,
      data: snapshots,
      runs: runs.rows,
    });
  } catch (error) {
    sendBackupError(res, error);
  }
});

router.post('/backups', requireSuperAdmin, async (req, res) => {
  try {
    if (req.body?.name !== undefined && typeof req.body.name !== 'string') {
      throw new NeonBackupError(400, 'El nombre del snapshot debe ser texto.', 'INVALID_SNAPSHOT_NAME');
    }
    const snapshot = await neonBackupService.createSnapshot({
      name: req.body?.name,
      userId: req.user.id,
    });
    res.status(201).json({ ok: true, data: snapshot });
  } catch (error) {
    sendBackupError(res, error);
  }
});

router.post('/backups/:snapshotId/restore', requireSuperAdmin, async (req, res) => {
  try {
    if (req.body?.confirmed !== true) {
      throw new NeonBackupError(400, 'Confirma que quieres crear una nueva rama desde este snapshot.', 'RESTORE_CONFIRMATION_REQUIRED');
    }
    if (req.body?.name !== undefined && typeof req.body.name !== 'string') {
      throw new NeonBackupError(400, 'El nombre de la nueva rama debe ser texto.', 'INVALID_BRANCH_NAME');
    }
    const result = await neonBackupService.restoreToBranch({
      snapshotId: req.params.snapshotId,
      name: req.body?.name,
      userId: req.user.id,
    });
    res.status(201).json({ ok: true, data: result });
  } catch (error) {
    sendBackupError(res, error);
  }
});

router.post('/backups/restore-timestamp', requireSuperAdmin, async (req, res) => {
  try {
    if (req.body?.confirmed !== true) {
      throw new NeonBackupError(400, 'Confirma que quieres crear una nueva rama desde esta fecha.', 'RESTORE_CONFIRMATION_REQUIRED');
    }
    if (typeof req.body?.timestamp !== 'string') {
      throw new NeonBackupError(400, 'La fecha de restauración es obligatoria.', 'INVALID_RESTORE_TIMESTAMP');
    }
    if (req.body?.name !== undefined && typeof req.body.name !== 'string') {
      throw new NeonBackupError(400, 'El nombre de la nueva rama debe ser texto.', 'INVALID_BRANCH_NAME');
    }
    const result = await neonBackupService.restoreToBranch({
      timestamp: req.body.timestamp,
      name: req.body?.name,
      userId: req.user.id,
    });
    res.status(201).json({ ok: true, data: result });
  } catch (error) {
    sendBackupError(res, error);
  }
});

router.get('/backup-config', requireSuperAdmin, async (req, res) => {
  try {
    const environment = getNeonBackupEnvironmentStatus();
    const projectId = process.env.NEON_PROJECT_ID?.trim();
    const branchId = process.env.NEON_BRANCH_ID?.trim();
    const stored = await getStoredBackupConfig(projectId, branchId);
    let settings = settingsFromStoredConfig(stored);
    let scheduleSupported = false;
    let notice = environment.configured
      ? null
      : `Neon API no configurada. Se requiere ${environment.missing.join(', ')}.`;
    let plan = null;
    let schedule = [];

    if (environment.configured) {
      const project = await neonBackupService.getProjectPlan({ userId: req.user.id });
      plan = project.subscriptionType;
      scheduleSupported = project.scheduleSupported;

      if (scheduleSupported !== false) {
        try {
          schedule = await neonBackupService.getBackupSchedule({ userId: req.user.id });
          if (schedule.length > 0) scheduleSupported = true;
          settings = settingsFromSchedule(schedule);
        } catch (error) {
          if (error.statusCode !== 403) throw error;
          scheduleSupported = false;
        }
      }

      if (scheduleSupported === false) {
        settings = settingsFromStoredConfig(stored);
        notice = 'Los respaldos programados requieren un plan de Neon compatible. La preferencia local se conserva y el PITR automático de Neon sigue activo.';
      }
    } else if (environment.projectConfigured && environment.branchConfigured) {
      await neonBackupService.recordLocalOperation({
        action: 'list',
        userId: req.user.id,
        status: 'failed',
        error: notice,
        metadata: { operation: 'get_backup_config', skipped: true },
      });
    }

    res.json({
      ok: true,
      configured: environment.configured,
      targetConfigured: environment.projectConfigured && environment.branchConfigured,
      scheduleSupported,
      plan,
      settings,
      notice,
    });
  } catch (error) {
    sendBackupError(res, error);
  }
});

router.put('/backup-config', requireSuperAdmin, async (req, res) => {
  try {
    const environment = getNeonBackupEnvironmentStatus();
    if (!environment.projectConfigured || !environment.branchConfigured) {
      throw new NeonBackupError(
        503,
        `No se puede guardar la configuración: faltan ${environment.missing.filter(name => name !== 'NEON_API_KEY' && name !== 'NEON_API_BASE_URL').join(', ')}.`,
        'BACKUP_TARGET_NOT_CONFIGURED'
      );
    }

    const { settings, hour } = validateBackupSettings(req.body);
    const projectId = process.env.NEON_PROJECT_ID?.trim();
    const branchId = process.env.NEON_BRANCH_ID?.trim();
    let scheduleSupported = false;
    let notice = null;

    if (environment.configured) {
      const project = await neonBackupService.getProjectPlan({ userId: req.user.id });
      scheduleSupported = project.scheduleSupported;
      if (scheduleSupported !== false) {
        const schedule = settings.auto_backup
          ? [{
            frequency: settings.frequency,
            hour,
            ...(settings.frequency === 'weekly' ? { day: 1 } : {}),
            ...(settings.frequency === 'monthly' ? { day: 1 } : {}),
            retention_seconds: settings.retention_days * 86400,
          }]
          : [];
        try {
          await neonBackupService.setBackupSchedule({ schedule, userId: req.user.id });
          scheduleSupported = true;
        } catch (error) {
          if (error.statusCode !== 403) throw error;
          scheduleSupported = false;
          notice = 'Neon no permite este horario por el plan o los permisos. Se guardó la preferencia local; el PITR automático de Neon sigue activo.';
        }
      }
    } else {
      notice = `Neon API no configurada. Se guardó la preferencia local; faltan ${environment.missing.join(', ')}.`;
    }

    await saveBackupConfig({ projectId, branchId, settings, hour, userId: req.user.id });
    if (scheduleSupported === false && settings.auto_backup && !notice) {
      notice = 'Los respaldos programados requieren un plan de Neon compatible. Se guardó la preferencia local; el PITR automático de Neon sigue activo.';
    }
    if (!environment.configured || scheduleSupported === false) {
      await neonBackupService.recordLocalOperation({
        action: 'set_schedule',
        userId: req.user.id,
        metadata: {
          operation: 'save_local_schedule_preference',
          enabled: settings.auto_backup,
          frequency: settings.frequency,
          hour,
          retentionDays: settings.retention_days,
          scheduleApplied: false,
        },
      });
    }
    res.json({ ok: true, settings, scheduleSupported, notice });
  } catch (error) {
    sendBackupError(res, error);
  }
});

// GET /api/admin/activity-logs
router.get('/activity-logs', async (req, res, next) => {
  try {
    const { rows: businesses } = await query(`
      SELECT id, name, schema_name
      FROM public.businesses
      WHERE schema_name IS NOT NULL AND BTRIM(schema_name) <> ''
      ORDER BY name
    `);
    const entries = [];

    for (const business of businesses) {
      const { rows: [tableCheck] } = await query(
        `SELECT to_regclass(format('%I.%I', $1::text, $2::text)) IS NOT NULL AS exists`,
        [business.schema_name, 'audit_logs']
      );
      if (!tableCheck?.exists) continue;

      const schema = `"${business.schema_name.replace(/"/g, '""')}"`;
      const { rows } = await query(
        `SELECT id, user_id, action, table_name, record_id, description, created_at
         FROM ${schema}.audit_logs
         ORDER BY created_at DESC
         LIMIT $1`,
        [100]
      );
      entries.push(...rows.map(log => ({ ...log, business_name: business.name })));
    }

    entries.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const latestEntries = entries.slice(0, 500);
    const userIds = [...new Set(latestEntries.map(log => log.user_id).filter(Boolean))];
    const users = userIds.length
      ? await query(
        `SELECT id, email,
                COALESCE(NULLIF(BTRIM(CONCAT_WS(' ', first_name, last_name)), ''), email) AS display_name
         FROM public.users
         WHERE id = ANY($1::uuid[])`,
        [userIds]
      )
      : { rows: [] };
    const usersById = new Map(users.rows.map(user => [String(user.id), user]));

    const data = latestEntries.map(log => {
      const user = usersById.get(String(log.user_id));
      return {
        id: `${log.business_name}:${log.id}`,
        user_id: log.user_id,
        user_name: user?.display_name || '',
        user_email: user?.email || '',
        action: log.action || 'view',
        details: [log.business_name, log.table_name, log.description].filter(Boolean).join(' · '),
        ip_address: null,
        created_at: log.created_at,
      };
    });

    res.json({ ok: true, data });
  } catch (error) {
    next(error);
  }
});

// GET /api/admin/billing-history
router.get('/billing-history', async (req, res, next) => {
  try {
    const { rows } = await query(`
      SELECT bh.*, b.name AS business_name, s.billing_period
      FROM public.billing_history bh
      JOIN public.subscriptions s ON bh.subscription_id = s.id
      JOIN public.businesses b ON s.business_id = b.id
      ORDER BY bh.billing_date DESC LIMIT 100
    `);
    res.json({ ok: true, data: rows });
  } catch (e) { next(e); }
});

// GET /api/admin/notifications/system
router.get('/notifications/system', async (req, res, next) => {
  try {
    const notifications = [];
    const now = new Date();

    const { rows: overdue } = await query(`
      SELECT s.id AS sub_id, s.next_billing_at, s.total_amount, s.status,
             b.name AS business_name, b.id AS business_id
      FROM public.subscriptions s
      JOIN public.businesses b ON s.business_id = b.id
      WHERE s.next_billing_at < NOW() AND s.status = 'active'
      ORDER BY s.next_billing_at ASC
    `);
    overdue.forEach(r => {
      const days = Math.floor((now - new Date(r.next_billing_at)) / 86400000);
      notifications.push({
        id: `overdue-${r.sub_id}`, type: 'payment_overdue',
        priority: days > 7 ? 'high' : 'medium',
        title: `Pago vencido: ${r.business_name}`,
        message: `Pago de $${parseFloat(r.total_amount).toFixed(2)} vencido hace ${days} día(s)`,
        business_id: r.business_id, sub_id: r.sub_id,
        date: r.next_billing_at, days_overdue: days,
      });
    });

    const { rows: upcoming } = await query(`
      SELECT s.id AS sub_id, s.next_billing_at, s.total_amount,
             b.name AS business_name, b.id AS business_id
      FROM public.subscriptions s
      JOIN public.businesses b ON s.business_id = b.id
      WHERE s.next_billing_at BETWEEN NOW() AND NOW() + INTERVAL '7 days'
        AND s.status = 'active'
      ORDER BY s.next_billing_at ASC
    `);
    upcoming.forEach(r => {
      const days = Math.ceil((new Date(r.next_billing_at) - now) / 86400000);
      notifications.push({
        id: `upcoming-${r.sub_id}`, type: 'payment_upcoming',
        priority: days <= 2 ? 'medium' : 'low',
        title: `Próximo pago: ${r.business_name}`,
        message: `Pago de $${parseFloat(r.total_amount).toFixed(2)} en ${days} día(s)`,
        business_id: r.business_id, sub_id: r.sub_id,
        date: r.next_billing_at, days_until: days,
      });
    });

    const { rows: pending } = await query(`
      SELECT id, business_name, owner_email, requested_at
      FROM public.business_registration_requests WHERE status='pending'
      ORDER BY requested_at ASC
    `);
    pending.forEach(r => {
      const days = Math.floor((now - new Date(r.requested_at)) / 86400000);
      notifications.push({
        id: `req-${r.id}`, type: 'pending_request',
        priority: days > 3 ? 'high' : 'low',
        title: `Solicitud pendiente: ${r.business_name}`,
        message: `Solicitud de ${r.owner_email} hace ${days} día(s)`,
        request_id: r.id, date: r.requested_at, days_waiting: days,
      });
    });

    const { rows: suspended } = await query(`
      SELECT b.id, b.name, s.suspended_at
      FROM public.businesses b JOIN public.subscriptions s ON s.business_id = b.id
      WHERE s.status = 'suspended'
    `);
    suspended.forEach(r => {
      notifications.push({
        id: `susp-${r.id}`, type: 'suspended',
        priority: 'high',
        title: `Negocio suspendido: ${r.name}`,
        message: 'El negocio fue suspendido por falta de pago',
        business_id: r.id, date: r.suspended_at,
      });
    });

    notifications.sort((a, b) => {
      const p = { high: 0, medium: 1, low: 2 };
      return (p[a.priority] - p[b.priority]) || new Date(a.date) - new Date(b.date);
    });

    res.json({ ok: true, data: notifications, total: notifications.length });
  } catch (e) { next(e); }
});

export default router;
