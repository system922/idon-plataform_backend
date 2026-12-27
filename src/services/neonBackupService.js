import { randomUUID } from 'node:crypto';
import '../config/env.js';
import { query } from '../config/database.js';
import logger from '../utils/logger.js';

const DEFAULT_API_BASE_URL = 'https://console.neon.tech/api/v2';
const API_TIMEOUT_MS = 20000;
const MAX_SCHEDULE_RETENTION_SECONDS = 35 * 24 * 60 * 60;

export class NeonBackupError extends Error {
  constructor(statusCode, message, code = 'NEON_BACKUP_ERROR') {
    super(message);
    this.name = 'NeonBackupError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

function readEnvironment() {
  const apiKey = process.env.NEON_API_KEY?.trim() || '';
  const projectId = process.env.NEON_PROJECT_ID?.trim() || '';
  const branchId = process.env.NEON_BRANCH_ID?.trim() || '';
  const baseUrl = process.env.NEON_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL;
  const missing = [];

  if (!apiKey) missing.push('NEON_API_KEY');
  if (!/^[a-z0-9-]{1,60}$/i.test(projectId)) missing.push('NEON_PROJECT_ID');
  if (!/^br-[a-z0-9-]{1,60}$/i.test(branchId)) missing.push('NEON_BRANCH_ID');

  try {
    const parsedUrl = new URL(baseUrl);
    if (
      parsedUrl.protocol !== 'https:' ||
      parsedUrl.hostname !== 'console.neon.tech' ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.search ||
      parsedUrl.hash
    ) {
      missing.push('NEON_API_BASE_URL');
    }
  } catch {
    missing.push('NEON_API_BASE_URL');
  }

  return {
    apiKey,
    projectId,
    branchId,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    missing: [...new Set(missing)],
    configured: missing.length === 0,
  };
}

const bootEnvironment = readEnvironment();
if (!bootEnvironment.configured) {
  logger.warn(
    `Neon backups are disabled; missing or invalid configuration: ${bootEnvironment.missing.join(', ')}`
  );
}

export function getNeonBackupEnvironmentStatus() {
  return {
    configured: bootEnvironment.configured,
    missing: bootEnvironment.missing,
    projectConfigured: /^[a-z0-9-]{1,60}$/i.test(bootEnvironment.projectId),
    branchConfigured: /^br-[a-z0-9-]{1,60}$/i.test(bootEnvironment.branchId),
  };
}

export function scheduleSupportForPlan(subscriptionType) {
  const plan = String(subscriptionType || '').toLowerCase();
  if (!plan) return null;
  if (plan.startsWith('free')) return false;
  if (/^(launch|scale|business|enterprise)/.test(plan)) return true;
  return null;
}

export function normalizeNeonError(statusCode, providerMessage = '', providerCode = '') {
  const messages = {
    401: 'Neon rechazó las credenciales de API. Verifica NEON_API_KEY.',
    403: 'Neon denegó la operación por permisos o por las limitaciones del plan.',
    404: 'Neon no encontró el proyecto, la rama o el snapshot solicitado.',
    429: 'Se alcanzó el límite de solicitudes de Neon. Espera antes de volver a intentar.',
  };

  if (messages[statusCode]) {
    return new NeonBackupError(statusCode, messages[statusCode], providerCode || `HTTP_${statusCode}`);
  }

  if (statusCode >= 400 && statusCode < 500 && providerMessage) {
    return new NeonBackupError(
      statusCode,
      `Neon rechazó la solicitud: ${String(providerMessage).slice(0, 300)}`,
      providerCode || `HTTP_${statusCode}`
    );
  }

  return new NeonBackupError(
    statusCode >= 500 ? 502 : statusCode,
    `Neon no pudo completar la operación (HTTP ${statusCode}).`,
    providerCode || `HTTP_${statusCode}`
  );
}

function validateSchedule(schedule) {
  if (!Array.isArray(schedule)) {
    throw new NeonBackupError(400, 'La configuración de frecuencia no es válida.', 'INVALID_SCHEDULE');
  }
  if (schedule.length === 0) return;
  if (schedule.length !== 1) {
    throw new NeonBackupError(400, 'Solo se permite una frecuencia automática por rama.', 'INVALID_SCHEDULE');
  }

  const [entry] = schedule;
  if (!['daily', 'weekly', 'monthly'].includes(entry.frequency)) {
    throw new NeonBackupError(400, 'La frecuencia debe ser diaria, semanal o mensual.', 'INVALID_SCHEDULE');
  }
  if (!Number.isInteger(entry.hour) || entry.hour < 0 || entry.hour > 23) {
    throw new NeonBackupError(400, 'La hora del respaldo debe estar entre 0 y 23 UTC.', 'INVALID_SCHEDULE');
  }
  if (entry.frequency === 'weekly' && (!Number.isInteger(entry.day) || entry.day < 1 || entry.day > 7)) {
    throw new NeonBackupError(400, 'El día semanal debe estar entre 1 (lunes) y 7 (domingo).', 'INVALID_SCHEDULE');
  }
  if (entry.frequency === 'monthly' && (!Number.isInteger(entry.day) || entry.day < 1 || entry.day > 31)) {
    throw new NeonBackupError(400, 'El día mensual debe estar entre 1 y 31.', 'INVALID_SCHEDULE');
  }
  if (
    entry.retention_seconds !== undefined &&
    (!Number.isInteger(entry.retention_seconds) ||
      entry.retention_seconds < 3600 ||
      entry.retention_seconds > MAX_SCHEDULE_RETENTION_SECONDS)
  ) {
    throw new NeonBackupError(400, 'La retención de respaldos programados debe ser de 1 hora a 35 días.', 'INVALID_SCHEDULE');
  }
}

export function createNeonBackupService({
  fetchImpl = globalThis.fetch,
  queryFn = query,
  config = bootEnvironment,
  now = () => new Date(),
} = {}) {
  const assertConfigured = () => {
    if (!config.configured) {
      throw new NeonBackupError(
        503,
        `Los respaldos de Neon están deshabilitados. Configuración pendiente: ${config.missing.join(', ')}.`,
        'NEON_BACKUPS_DISABLED'
      );
    }
  };

  const assertTarget = (projectId, branchId) => {
    assertConfigured();
    if (projectId && projectId !== config.projectId) {
      throw new NeonBackupError(403, 'El proyecto solicitado no está permitido por la configuración del servidor.', 'PROJECT_NOT_ALLOWED');
    }
    if (branchId && branchId !== config.branchId) {
      throw new NeonBackupError(403, 'La rama solicitada no está permitida por la configuración del servidor.', 'BRANCH_NOT_ALLOWED');
    }
    return { projectId: config.projectId, branchId: config.branchId };
  };

  const apiRequest = async ({ method = 'GET', path, queryParams, body }) => {
    const url = new URL(`${config.baseUrl}/${path.replace(/^\/+/, '')}`);
    Object.entries(queryParams || {}).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    });

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (error) {
      const timedOut = error?.name === 'AbortError';
      throw new NeonBackupError(
        timedOut ? 504 : 502,
        timedOut
          ? 'La solicitud a Neon agotó el tiempo de espera; revisa el estado antes de repetir una operación.'
          : 'No se pudo conectar con Neon; una operación de escritura podría haberse completado. Revisa la lista antes de repetirla.',
        timedOut ? 'NEON_TIMEOUT' : 'NEON_NETWORK_ERROR'
      );
    } finally {
      clearTimeout(timeout);
    }

    const responseText = await response.text();
    let payload = {};
    if (responseText) {
      try {
        payload = JSON.parse(responseText);
      } catch {
        if (response.ok) {
          throw new NeonBackupError(502, 'Neon devolvió una respuesta JSON no válida.', 'INVALID_NEON_RESPONSE');
        }
      }
    }

    if (!response.ok) {
      const providerMessage = payload.message || payload.error?.message || payload.error || '';
      const safeProviderMessage = String(providerMessage)
        .replaceAll(config.apiKey, '[redacted]')
        .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
      throw normalizeNeonError(
        response.status,
        safeProviderMessage,
        payload.code || payload.error?.code || ''
      );
    }

    return payload;
  };

  const runAudited = async ({ action, userId, name = null, snapshotId = null, metadata = {} }, operation) => {
    const { projectId, branchId } = assertTarget();
    let runId;
    try {
      const { rows } = await queryFn(
        `INSERT INTO public.backup_runs
           (project_id, branch_id, snapshot_id, name, action, status, executed_by, metadata)
         VALUES ($1, $2, $3, $4, $5, 'running', $6, $7::jsonb)
         RETURNING id`,
        [projectId, branchId, snapshotId, name, action, userId || null, JSON.stringify(metadata)]
      );
      runId = rows[0]?.id;
      if (!runId) throw new Error('Audit insert did not return an id');
    } catch (error) {
      logger.error('Could not start Neon backup audit record:', error.message);
      throw new NeonBackupError(
        503,
        'La auditoría de respaldos no está disponible; no se ejecutó la operación en Neon.',
        'BACKUP_AUDIT_UNAVAILABLE'
      );
    }

    const startedAt = Date.now();
    try {
      const result = await operation({ projectId, branchId });
      const auditMetadata = { ...metadata, ...(result.auditMetadata || {}) };
      try {
        await queryFn(
          `UPDATE public.backup_runs
           SET status = 'completed',
               completed_at = NOW(),
               duration_ms = $2,
               snapshot_id = COALESCE($3, snapshot_id),
               name = COALESCE($4, name),
               size_bytes = $5,
               metadata = COALESCE(metadata, '{}'::jsonb) || $6::jsonb
           WHERE id = $1`,
          [
            runId,
            Date.now() - startedAt,
            result.snapshotId || snapshotId,
            result.name || name,
            result.sizeBytes ?? null,
            JSON.stringify(auditMetadata),
          ]
        );
      } catch (error) {
        logger.error('Neon backup succeeded but its audit record could not be completed:', error.message);
        throw new NeonBackupError(
          500,
          'Neon completó la operación, pero no se pudo cerrar su auditoría. Verifica el resultado antes de reintentar.',
          'BACKUP_AUDIT_FINALIZE_FAILED'
        );
      }
      return result.data;
    } catch (error) {
      if (error.code !== 'BACKUP_AUDIT_FINALIZE_FAILED') {
        try {
          await queryFn(
            `UPDATE public.backup_runs
             SET status = 'failed',
                 completed_at = NOW(),
                 duration_ms = $2,
                 error = $3,
                 metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb
             WHERE id = $1`,
            [
              runId,
              Date.now() - startedAt,
              String(error.message || 'Unknown error').slice(0, 1000),
              JSON.stringify({ failureCode: error.code || 'BACKUP_OPERATION_FAILED' }),
            ]
          );
        } catch (auditError) {
          logger.error('Could not mark Neon backup audit record as failed:', auditError.message);
        }
      }
      throw error;
    }
  };

  const listSnapshots = async ({ projectId, branchId, userId } = {}) => {
    const target = assertTarget(projectId, branchId);
    return runAudited({ action: 'list', userId, metadata: { operation: 'list_snapshots' } }, async () => {
      const payload = await apiRequest({
        path: `projects/${encodeURIComponent(target.projectId)}/snapshots`,
      });
      if (!Array.isArray(payload.snapshots)) {
        throw new NeonBackupError(502, 'Neon devolvió una lista de snapshots no válida.', 'INVALID_NEON_RESPONSE');
      }
      const snapshots = payload.snapshots
        .filter(snapshot => snapshot.source_branch_id === target.branchId)
        .map(snapshot => ({
          id: snapshot.id,
          name: snapshot.name || null,
          source_branch_id: snapshot.source_branch_id,
          created_at: snapshot.created_at || null,
          manual: snapshot.manual === true,
          size_bytes: snapshot.full_size ?? snapshot.diff_size ?? null,
        }));
      return { data: snapshots, auditMetadata: { snapshotCount: snapshots.length } };
    });
  };

  const listBranches = async ({ projectId, userId } = {}) => {
    const target = assertTarget(projectId);
    return runAudited({ action: 'list', userId, metadata: { operation: 'list_branches' } }, async () => {
      const branches = [];
      let cursor;
      const seenCursors = new Set();
      for (let page = 0; page < 100; page += 1) {
        const payload = await apiRequest({
          path: `projects/${encodeURIComponent(target.projectId)}/branches`,
          queryParams: { limit: 100, cursor },
        });
        if (!Array.isArray(payload.branches)) {
          throw new NeonBackupError(502, 'Neon devolvió una lista de ramas no válida.', 'INVALID_NEON_RESPONSE');
        }
        branches.push(...payload.branches.map(branch => ({
          id: branch.id,
          name: branch.name,
          parent_id: branch.parent_id || null,
          current_state: branch.current_state || null,
          created_at: branch.created_at || null,
        })));
        const nextCursor = payload.pagination?.next;
        if (!nextCursor) break;
        if (seenCursors.has(nextCursor)) {
          throw new NeonBackupError(502, 'Neon devolvió una paginación de ramas repetida.', 'INVALID_NEON_RESPONSE');
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
        if (page === 99) {
          throw new NeonBackupError(502, 'Neon devolvió demasiadas páginas de ramas.', 'PAGINATION_LIMIT');
        }
      }
      return { data: branches, auditMetadata: { branchCount: branches.length } };
    });
  };

  const getProjectPlan = async ({ projectId, userId } = {}) => {
    const target = assertTarget(projectId);
    return runAudited({ action: 'list', userId, metadata: { operation: 'get_project_plan' } }, async () => {
      const payload = await apiRequest({
        path: `projects/${encodeURIComponent(target.projectId)}`,
      });
      if (!payload.project || typeof payload.project !== 'object') {
        throw new NeonBackupError(502, 'Neon devolvió detalles de proyecto no válidos.', 'INVALID_NEON_RESPONSE');
      }
      const subscriptionType = payload.project.owner?.subscription_type || null;
      return {
        data: {
          subscriptionType,
          scheduleSupported: scheduleSupportForPlan(subscriptionType),
        },
        auditMetadata: { subscriptionType: subscriptionType || 'unknown' },
      };
    });
  };

  const createSnapshot = async ({ projectId, branchId, name, userId } = {}) => {
    const target = assertTarget(projectId, branchId);
    const isoNow = now().toISOString();
    const snapshotName = String(name || '').trim() ||
      `backup-${isoNow.slice(0, 10).replace(/-/g, '')}-${isoNow.slice(11, 16).replace(':', '')}`;
    if (snapshotName.length > 150 || /[\u0000-\u001f]/.test(snapshotName)) {
      throw new NeonBackupError(400, 'El nombre del snapshot no es válido.', 'INVALID_SNAPSHOT_NAME');
    }

    return runAudited(
      { action: 'create_snapshot', userId, name: snapshotName, metadata: { operation: 'create_snapshot' } },
      async () => {
        const payload = await apiRequest({
          method: 'POST',
          path: `projects/${encodeURIComponent(target.projectId)}/branches/${encodeURIComponent(target.branchId)}/snapshot`,
          queryParams: { name: snapshotName },
        });
        const snapshot = payload.snapshot;
        if (!snapshot?.id || snapshot.source_branch_id !== target.branchId) {
          throw new NeonBackupError(502, 'Neon no confirmó la creación del snapshot esperado.', 'INVALID_NEON_RESPONSE');
        }
        const normalized = {
          id: snapshot.id,
          name: snapshot.name || snapshotName,
          source_branch_id: snapshot.source_branch_id,
          created_at: snapshot.created_at || null,
          manual: snapshot.manual === true,
          size_bytes: snapshot.full_size ?? snapshot.diff_size ?? null,
        };
        return {
          data: normalized,
          snapshotId: normalized.id,
          name: normalized.name,
          sizeBytes: normalized.size_bytes,
          auditMetadata: { operations: payload.operations || [] },
        };
      }
    );
  };

  const restoreToBranch = async ({ projectId, branchId, snapshotId, timestamp, name, userId } = {}) => {
    const target = assertTarget(projectId, branchId);
    const isTimestampRestore = Boolean(timestamp);
    if (!snapshotId && !isTimestampRestore) {
      throw new NeonBackupError(400, 'Indica un snapshot o una fecha para restaurar.', 'RESTORE_SOURCE_REQUIRED');
    }
    if (snapshotId && !/^snap-[a-z0-9-]{1,60}$/i.test(snapshotId)) {
      throw new NeonBackupError(400, 'El identificador del snapshot no es válido.', 'INVALID_SNAPSHOT_ID');
    }
    if (timestamp) {
      const validRfc3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(timestamp);
      const parsedTimestamp = new Date(timestamp);
      if (!validRfc3339 || Number.isNaN(parsedTimestamp.getTime()) || parsedTimestamp > now()) {
        throw new NeonBackupError(400, 'La fecha de restauración debe ser una fecha pasada en formato RFC 3339.', 'INVALID_RESTORE_TIMESTAMP');
      }
    }

    const isoNow = now().toISOString();
    const restoreName = String(name || '').trim() ||
      `restored-${isoNow.slice(0, 10).replace(/-/g, '')}-${isoNow.slice(11, 16).replace(':', '')}-${randomUUID().slice(0, 8)}`;
    if (!/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(restoreName)) {
      throw new NeonBackupError(400, 'El nombre de la nueva rama solo puede contener letras, números, guiones y guiones bajos (máximo 63 caracteres).', 'INVALID_BRANCH_NAME');
    }

    return runAudited(
      {
        action: 'restore',
        userId,
        snapshotId: snapshotId || null,
        name: restoreName,
        metadata: { operation: isTimestampRestore ? 'restore_timestamp' : 'restore_snapshot' },
      },
      async () => {
        let payload;
        if (snapshotId) {
          const listed = await apiRequest({
            path: `projects/${encodeURIComponent(target.projectId)}/snapshots`,
          });
          if (!Array.isArray(listed.snapshots)) {
            throw new NeonBackupError(502, 'Neon devolvió una lista de snapshots no válida.', 'INVALID_NEON_RESPONSE');
          }
          const requestedSnapshot = listed.snapshots.find(snapshot => snapshot.id === snapshotId);
          if (!requestedSnapshot || requestedSnapshot.source_branch_id !== target.branchId) {
            throw new NeonBackupError(404, 'El snapshot no pertenece a la rama configurada y no puede restaurarse desde aquí.', 'SNAPSHOT_NOT_ALLOWED');
          }
          payload = await apiRequest({
            method: 'POST',
            path: `projects/${encodeURIComponent(target.projectId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`,
            body: { name: restoreName, finalize_restore: false },
          });
        } else {
          payload = await apiRequest({
            method: 'POST',
            path: `projects/${encodeURIComponent(target.projectId)}/branches`,
            body: {
              branch: {
                name: restoreName,
                parent_id: target.branchId,
                parent_timestamp: timestamp,
                init_source: 'parent-data',
              },
            },
          });
        }

        const branch = payload.branch;
        if (!branch?.id || branch.id === target.branchId) {
          throw new NeonBackupError(502, 'Neon no confirmó una rama restaurada independiente; la rama original no fue finalizada.', 'INVALID_RESTORE_RESPONSE');
        }
        return {
          data: {
            branch: {
              id: branch.id,
              name: branch.name || restoreName,
              parent_id: branch.parent_id || target.branchId,
              current_state: branch.current_state || null,
              created_at: branch.created_at || null,
              restored_from: branch.restored_from || snapshotId || null,
            },
          },
          snapshotId: snapshotId || null,
          name: restoreName,
          auditMetadata: { newBranchId: branch.id, finalizeRestore: false },
        };
      }
    );
  };

  const getBackupSchedule = async ({ projectId, branchId, userId } = {}) => {
    const target = assertTarget(projectId, branchId);
    return runAudited({ action: 'get_schedule', userId, metadata: { operation: 'get_schedule' } }, async () => {
      const payload = await apiRequest({
        path: `projects/${encodeURIComponent(target.projectId)}/branches/${encodeURIComponent(target.branchId)}/backup_schedule`,
      });
      if (!Array.isArray(payload.schedule)) {
        throw new NeonBackupError(502, 'Neon devolvió una configuración de respaldos no válida.', 'INVALID_NEON_RESPONSE');
      }
      return { data: payload.schedule, auditMetadata: { scheduleCount: payload.schedule.length } };
    });
  };

  const setBackupSchedule = async ({ projectId, branchId, schedule, userId } = {}) => {
    const target = assertTarget(projectId, branchId);
    validateSchedule(schedule);
    return runAudited({ action: 'set_schedule', userId, metadata: { operation: 'set_schedule' } }, async () => {
      const payload = await apiRequest({
        method: 'PUT',
        path: `projects/${encodeURIComponent(target.projectId)}/branches/${encodeURIComponent(target.branchId)}/backup_schedule`,
        body: { schedule },
      });
      return { data: payload, auditMetadata: { scheduleCount: schedule.length } };
    });
  };

  const recordLocalOperation = async ({
    action,
    userId,
    status = 'completed',
    name = null,
    snapshotId = null,
    error = null,
    metadata = {},
  } = {}) => {
    if (!config.projectId || !config.branchId) return false;
    if (!['create_snapshot', 'list', 'restore', 'get_schedule', 'set_schedule'].includes(action)) {
      throw new NeonBackupError(400, 'La acción de auditoría no es válida.', 'INVALID_AUDIT_ACTION');
    }
    if (!['pending', 'running', 'completed', 'failed'].includes(status)) {
      throw new NeonBackupError(400, 'El estado de auditoría no es válido.', 'INVALID_AUDIT_STATUS');
    }
    await queryFn(
      `INSERT INTO public.backup_runs
         (project_id, branch_id, snapshot_id, name, action, status,
          started_at, completed_at, duration_ms, error, executed_by, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW(), 0, $7, $8, $9::jsonb)`,
      [
        config.projectId,
        config.branchId,
        snapshotId,
        name,
        action,
        status,
        error ? String(error).slice(0, 1000) : null,
        userId || null,
        JSON.stringify(metadata),
      ]
    );
    return true;
  };

  return {
    listSnapshots,
    listBranches,
    getProjectPlan,
    createSnapshot,
    restoreToBranch,
    getBackupSchedule,
    setBackupSchedule,
    recordLocalOperation,
  };
}

export const neonBackupService = createNeonBackupService();
