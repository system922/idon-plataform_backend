import { randomUUID } from 'node:crypto';
import { getClient, query } from '../config/database.js';
import logger from '../utils/logger.js';
import { emitToBusinessUser } from '../socket.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { enrichSecurityEventDetails } from '../utils/securityEventDetails.js';
import {
  getInboxCapabilities,
  getInboxRoleCapabilities,
  getNotificationCapabilities,
  getNotificationRoleCapabilities,
} from './inboxAccessService.js';
import { hasFeatureAction } from '../utils/permissions.js';

export const INBOX_TYPES = [
  'INVENTORY_LOW_STOCK',
  'INVENTORY_OUT_OF_STOCK',
  'SALE_COMPLETED',
  'SRI_INVOICE_AUTHORIZED',
  'SRI_INVOICE_REJECTED',
  'PAYMENT_DUE',
  'SUBSCRIPTION_SUSPENDED',
  'SYSTEM_ANNOUNCEMENT',
  'CUSTOM',
];

export const INBOX_CATEGORIES = ['OPERATIONAL', 'ACCOUNT', 'SYSTEM'];
export const INBOX_SEVERITIES = ['CRITICAL', 'WARNING', 'INFO', 'SUCCESS'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TENANT_SCHEMA_PATTERN = /^tenant_[A-Za-z0-9_]{1,56}$/;
const INTERNAL_ACTION_PREFIXES = [
  '/app',
  '/owner',
  '/alertas-notificaciones',
  '/core',
  '/pos',
  '/inventory',
  '/account/billing',
  '/inventario',
];
const SECURITY_ACTION_URLS = {
  UNAUTHORIZED_ACCESS: '/core/core.audit_log',
  LOGIN_FAILURE: '/core/core.audit_log',
  ROLE_OR_PERMISSION_CHANGED: '/core/core.roles',
  CASH_VARIANCE: '/pos/pos.cash_register',
};

const SYSTEM_AUDIENCE_FILTER = `(
  COALESCE(a.audience->>'scope', 'all') = 'all'
  OR COALESCE(a.audience->'businessIds', '[]'::jsonb) ? $2::text
  OR EXISTS (
    SELECT 1
    FROM public.subscriptions s
    JOIN public.subscription_line_items sli ON sli.subscription_id = s.id
    JOIN public.modules m ON m.id = sli.module_id
    WHERE s.business_id::TEXT = $2::TEXT
      AND m.code IN (
        SELECT jsonb_array_elements_text(
          COALESCE(a.audience->'moduleCodes', '[]'::jsonb)
        )
      )
  )
)`;

function assertTenantSchema(schemaName) {
  const quoted = quoteTenantSchema(schemaName);
  if (!quoted || !TENANT_SCHEMA_PATTERN.test(schemaName)) {
    const error = new Error('Invalid tenant schema');
    error.status = 403;
    throw error;
  }
  return quoted;
}

function createServiceError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function isAllowedInboxActionUrl(value) {
  if (value == null || value === '') return true;
  if (
    typeof value !== 'string' ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    /[\r\n]/.test(value)
  ) return false;

  return INTERNAL_ACTION_PREFIXES.some(prefix =>
    value === prefix || value.startsWith(`${prefix}/`) || value.startsWith(`${prefix}?`)
  );
}

function validateImageUrl(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 1000) {
    throw createServiceError('imageUrl inválida');
  }
  if (value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) {
    return value;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw createServiceError('imageUrl debe ser una ruta interna o URL HTTPS');
  }
  if (parsed.protocol !== 'https:') {
    throw createServiceError('imageUrl debe usar HTTPS');
  }
  return value;
}

function validateObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw createServiceError(`${label} debe ser un objeto JSON`);
  }
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 32768) {
    throw createServiceError(`${label} excede el tamaño permitido`);
  }
  return value;
}

function normalizeAudience(input) {
  const audience = typeof input === 'string' ? { type: input } : input;
  if (!audience || !['USER', 'ROLE', 'TENANT'].includes(audience.type)) {
    throw createServiceError('audience debe ser USER, ROLE o TENANT');
  }

  if (audience.type === 'USER') {
    const userIds = [...new Set(audience.userIds || [])];
    if (
      userIds.length === 0 ||
      userIds.length > 500 ||
      userIds.some(id => typeof id !== 'string' || !UUID_PATTERN.test(id))
    ) {
      throw createServiceError('USER requiere entre 1 y 500 userIds válidos');
    }
    return { type: audience.type, userIds };
  }

  if (audience.type === 'ROLE') {
    return { type: audience.type };
  }

  return { type: audience.type };
}

function validateAnnouncementAudience(input = { scope: 'all' }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createServiceError('audience debe ser un objeto');
  }
  const scope = input.scope || 'all';
  if (!['all', 'selected'].includes(scope)) {
    throw createServiceError('audience.scope debe ser all o selected');
  }
  const businessIds = [...new Set(input.businessIds || [])];
  const moduleCodes = [...new Set(input.moduleCodes || [])];
  if (businessIds.some(id => typeof id !== 'string' || !UUID_PATTERN.test(id))) {
    throw createServiceError('audience.businessIds contiene un UUID inválido');
  }
  if (moduleCodes.some(code => typeof code !== 'string' || !/^[a-z0-9_-]{1,80}$/i.test(code))) {
    throw createServiceError('audience.moduleCodes contiene un código inválido');
  }
  if (scope === 'selected' && !businessIds.length && !moduleCodes.length) {
    throw createServiceError('La audiencia seleccionada requiere empresas o módulos');
  }
  return { scope, businessIds, moduleCodes };
}

function cursorEncode(row) {
  const value = JSON.stringify({
    createdAt: new Date(row.createdAt).toISOString(),
    id: row.id,
    source: row.source,
  });
  return Buffer.from(value).toString('base64url');
}

export function decodeInboxCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length > 500) {
    throw createServiceError('Cursor inválido');
  }
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      !parsed ||
      typeof parsed.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(parsed.createdAt)) ||
      typeof parsed.id !== 'string' ||
      !UUID_PATTERN.test(parsed.id) ||
      !['tenant', 'system'].includes(parsed.source)
    ) {
      throw new Error('Invalid cursor shape');
    }
    return parsed;
  } catch {
    throw createServiceError('Cursor inválido');
  }
}

function cursorFilter(cursor, rowAlias, source, offset) {
  if (!cursor) return { sql: '', values: [] };
  return {
    sql: `AND (${rowAlias}.created_at, ${rowAlias}.id::TEXT, '${source}'::TEXT)
      < ($${offset}::TIMESTAMPTZ, $${offset + 1}::TEXT, $${offset + 2}::TEXT)`,
    values: [cursor.createdAt, cursor.id, cursor.source],
  };
}

function sortInboxRows(rows) {
  return rows.sort((a, b) => {
    const dateDifference = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (dateDifference) return dateDifference;
    const idDifference = String(b.id).localeCompare(String(a.id));
    if (idDifference) return idDifference;
    return String(b.source).localeCompare(String(a.source));
  });
}

async function getUnreadCountForUser(schemaName, businessId, userId, dbQuery = query) {
  const schema = assertTenantSchema(schemaName);
  const tenantCount = await dbQuery(
    `SELECT COUNT(*)::INTEGER AS count
     FROM ${schema}.notifications n
     JOIN ${schema}.notification_recipients r
       ON r.notification_id = n.id
      AND r.user_id = $1
      AND r.is_read = FALSE
     LEFT JOIN ${schema}.notification_preferences p
       ON p.user_id = r.user_id AND p.type = n.type
     WHERE COALESCE(p.in_app_enabled, TRUE) = TRUE
       AND (n.expires_at IS NULL OR n.expires_at >= NOW())`,
    [userId]
  );
  const systemCount = await dbQuery(
    `SELECT COUNT(*)::INTEGER AS count
     FROM public.system_announcements a
     LEFT JOIN ${schema}.system_announcement_reads r
       ON r.announcement_id = a.id AND r.user_id = $1
     LEFT JOIN ${schema}.notification_preferences p
       ON p.user_id = $1
      AND p.type = 'SYSTEM_ANNOUNCEMENT'::${schema}.notification_type
     WHERE a.published_at IS NOT NULL
       AND a.starts_at <= NOW()
       AND (a.expires_at IS NULL OR a.expires_at >= NOW())
       AND r.read_at IS NULL
       AND COALESCE(p.in_app_enabled, TRUE) = TRUE
       AND ${SYSTEM_AUDIENCE_FILTER}`,
    [userId, businessId]
  );
  return Number(tenantCount.rows[0]?.count || 0) +
    Number(systemCount.rows[0]?.count || 0);
}

export async function getInboxUnreadCount({ schemaName, businessId, userId, dbQuery = query }) {
  return getUnreadCountForUser(schemaName, businessId, userId, dbQuery);
}

export async function listInbox({
  schemaName,
  businessId,
  userId,
  limit = 20,
  category = null,
  isRead = null,
  cursor = null,
  dbQuery = query,
}) {
  const schema = assertTenantSchema(schemaName);
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw createServiceError('limit debe estar entre 1 y 50');
  }
  if (category != null && !INBOX_CATEGORIES.includes(category)) {
    throw createServiceError('category inválida');
  }
  if (isRead != null && typeof isRead !== 'boolean') {
    throw createServiceError('isRead inválido');
  }
  const decodedCursor = cursor ? decodeInboxCursor(cursor) : null;

  const tenantCursor = cursorFilter(decodedCursor, 'n', 'tenant', 4);
  const tenantValues = [userId, category, isRead, ...tenantCursor.values, limit + 1];
  const tenantLimitParam = tenantValues.length;
  const tenantRows = await dbQuery(
    `SELECT n.id::TEXT AS id,
            'tenant'::TEXT AS source,
            n.type::TEXT AS type,
            n.category::TEXT AS category,
            n.severity::TEXT AS severity,
            n.title,
            n.message,
            n.details,
            n.action_url AS "actionUrl",
            n.image_url AS "imageUrl",
            r.is_read AS "isRead",
            r.read_at AS "readAt",
            n.created_at AS "createdAt",
            n.expires_at AS "expiresAt"
     FROM ${schema}.notifications n
     JOIN ${schema}.notification_recipients r
       ON r.notification_id = n.id AND r.user_id = $1
     LEFT JOIN ${schema}.notification_preferences p
       ON p.user_id = r.user_id AND p.type = n.type
     WHERE COALESCE(p.in_app_enabled, TRUE) = TRUE
       AND (n.expires_at IS NULL OR n.expires_at >= NOW())
       AND ($2::TEXT IS NULL OR n.category::TEXT = $2)
       AND ($3::BOOLEAN IS NULL OR r.is_read = $3)
       ${tenantCursor.sql}
     ORDER BY n.created_at DESC, n.id::TEXT DESC
     LIMIT $${tenantLimitParam}`,
    tenantValues
  );

  const systemCursor = cursorFilter(decodedCursor, 'a', 'system', 5);
  const systemValues = [userId, businessId, category, isRead, ...systemCursor.values, limit + 1];
  const systemLimitParam = systemValues.length;
  const systemRows = await dbQuery(
    `SELECT a.id::TEXT AS id,
            'system'::TEXT AS source,
            'SYSTEM_ANNOUNCEMENT'::TEXT AS type,
            'SYSTEM'::TEXT AS category,
            a.severity,
            a.title,
            a.message,
            a.details,
            a.action_url AS "actionUrl",
            a.image_url AS "imageUrl",
            (r.read_at IS NOT NULL) AS "isRead",
            r.read_at AS "readAt",
            a.published_at AS "createdAt",
            a.expires_at AS "expiresAt"
     FROM public.system_announcements a
     LEFT JOIN ${schema}.system_announcement_reads r
       ON r.announcement_id = a.id AND r.user_id = $1
     LEFT JOIN ${schema}.notification_preferences p
       ON p.user_id = $1
      AND p.type = 'SYSTEM_ANNOUNCEMENT'::${schema}.notification_type
     WHERE a.published_at IS NOT NULL
       AND a.starts_at <= NOW()
       AND (a.expires_at IS NULL OR a.expires_at >= NOW())
       AND COALESCE(p.in_app_enabled, TRUE) = TRUE
       AND ${SYSTEM_AUDIENCE_FILTER}
       AND ($3::TEXT IS NULL OR $3 = 'SYSTEM')
       AND ($4::BOOLEAN IS NULL OR (r.read_at IS NOT NULL) = $4)
       ${systemCursor.sql}
     ORDER BY a.published_at DESC, a.id::TEXT DESC
     LIMIT $${systemLimitParam}`,
    systemValues
  );

  const merged = sortInboxRows([...tenantRows.rows, ...systemRows.rows]);
  const page = merged.slice(0, limit);
  const hasMore = merged.length > limit;
  const unreadCount = await getUnreadCountForUser(schemaName, businessId, userId, dbQuery);
  return {
    data: page,
    unreadCount,
    nextCursor: hasMore && page.length ? cursorEncode(page[page.length - 1]) : null,
  };
}

export async function getInboxDetail({ schemaName, businessId, userId, source, id }) {
  const schema = assertTenantSchema(schemaName);
  if (!UUID_PATTERN.test(id || '') || !['tenant', 'system'].includes(source)) {
    throw createServiceError('Notificación no encontrada', 404);
  }
  if (source === 'tenant') {
    const { rows } = await query(
      `SELECT n.id::TEXT AS id,
              'tenant'::TEXT AS source,
              n.type::TEXT AS type,
              n.category::TEXT AS category,
              n.severity::TEXT AS severity,
              n.title,
              n.message,
              n.details,
              n.idempotency_key AS "idempotencyKey",
              n.action_url AS "actionUrl",
              n.image_url AS "imageUrl",
              r.is_read AS "isRead",
              r.read_at AS "readAt",
              n.created_at AS "createdAt",
              n.expires_at AS "expiresAt"
       FROM ${schema}.notifications n
       JOIN ${schema}.notification_recipients r
         ON r.notification_id = n.id AND r.user_id = $1
       LEFT JOIN ${schema}.notification_preferences p
         ON p.user_id = r.user_id AND p.type = n.type
       WHERE n.id = $2
         AND COALESCE(p.in_app_enabled, TRUE) = TRUE
         AND (n.expires_at IS NULL OR n.expires_at >= NOW())
       LIMIT 1`,
      [userId, id]
    );
    if (!rows.length) throw createServiceError('Notificación no encontrada', 404);
    const detail = rows[0];
    const idempotencyKey = detail.idempotencyKey;
    delete detail.idempotencyKey;
    const securitySubtypes = [
      'UNAUTHORIZED_ACCESS',
      'LOGIN_FAILURE',
      'ROLE_OR_PERMISSION_CHANGED',
      'CASH_VARIANCE',
    ];
    if (detail.type === 'CUSTOM' && securitySubtypes.includes(detail.details?.subtype)) {
      detail.actionUrl = SECURITY_ACTION_URLS[detail.details.subtype] || detail.actionUrl;
      if (idempotencyKey && !detail.details?.actorId) {
        try {
          const { rows: securityEvents } = await query(
            `SELECT actor_user_id::TEXT AS "actorId", details
             FROM public.security_events
             WHERE dedupe_key = $1 AND business_id = $2::UUID
             LIMIT 1`,
            [idempotencyKey, businessId]
          );
          if (securityEvents[0]) {
            detail.details = {
              ...(securityEvents[0].details || {}),
              ...(detail.details || {}),
              actorId: securityEvents[0].actorId || detail.details?.actorId,
              businessId,
            };
          }
        } catch (error) {
          logger.warn(
            { err: error, notificationId: detail.id, businessId },
            'Could not load the central security event for an existing notification'
          );
        }
      }
      try {
        detail.details = await enrichSecurityEventDetails({
          details: detail.details,
          businessId,
          schemaName,
          dbQuery: query,
        });
      } catch (error) {
        logger.warn(
          { err: error, notificationId: detail.id, businessId },
          'Could not resolve names for an existing security notification'
        );
      }
    }
    return detail;
  }

  const { rows } = await query(
    `SELECT a.id::TEXT AS id,
            'system'::TEXT AS source,
            'SYSTEM_ANNOUNCEMENT'::TEXT AS type,
            'SYSTEM'::TEXT AS category,
            a.severity,
            a.title,
            a.message,
            a.details,
            a.action_url AS "actionUrl",
            a.image_url AS "imageUrl",
            (r.read_at IS NOT NULL) AS "isRead",
            r.read_at AS "readAt",
            a.published_at AS "createdAt",
            a.expires_at AS "expiresAt"
     FROM public.system_announcements a
     LEFT JOIN ${schema}.system_announcement_reads r
       ON r.announcement_id = a.id AND r.user_id = $1
     LEFT JOIN ${schema}.notification_preferences p
       ON p.user_id = $1
      AND p.type = 'SYSTEM_ANNOUNCEMENT'::${schema}.notification_type
     WHERE a.id = $3
       AND a.published_at IS NOT NULL
       AND a.starts_at <= NOW()
       AND (a.expires_at IS NULL OR a.expires_at >= NOW())
       AND COALESCE(p.in_app_enabled, TRUE) = TRUE
       AND ${SYSTEM_AUDIENCE_FILTER}
     LIMIT 1`,
    [userId, businessId, id]
  );
  if (!rows.length) throw createServiceError('Notificación no encontrada', 404);
  return rows[0];
}

export async function markInboxRead({ schemaName, businessId, userId, source, id }) {
  const schema = assertTenantSchema(schemaName);
  if (!UUID_PATTERN.test(id || '') || !['tenant', 'system'].includes(source)) {
    throw createServiceError('Notificación no encontrada', 404);
  }
  if (source === 'tenant') {
    const { rows } = await query(
      `UPDATE ${schema}.notification_recipients r
       SET is_read = TRUE, read_at = COALESCE(r.read_at, NOW())
       FROM ${schema}.notifications n
       LEFT JOIN ${schema}.notification_preferences p
         ON p.user_id = $1 AND p.type = n.type
       WHERE r.notification_id = n.id
         AND r.user_id = $1
         AND n.id = $2
         AND COALESCE(p.in_app_enabled, TRUE) = TRUE
         AND (n.expires_at IS NULL OR n.expires_at >= NOW())
       RETURNING r.read_at`,
      [userId, id]
    );
    if (!rows.length) throw createServiceError('Notificación no encontrada', 404);
  } else {
    const { rows } = await query(
      `INSERT INTO ${schema}.system_announcement_reads
         (announcement_id, user_id, read_at)
       SELECT a.id, $1, NOW()
       FROM public.system_announcements a
       LEFT JOIN ${schema}.notification_preferences p
         ON p.user_id = $1
        AND p.type = 'SYSTEM_ANNOUNCEMENT'::${schema}.notification_type
       WHERE a.id = $3
         AND a.published_at IS NOT NULL
         AND a.starts_at <= NOW()
         AND (a.expires_at IS NULL OR a.expires_at >= NOW())
         AND COALESCE(p.in_app_enabled, TRUE) = TRUE
         AND ${SYSTEM_AUDIENCE_FILTER}
       ON CONFLICT (user_id, announcement_id)
       DO UPDATE SET read_at = COALESCE(
         system_announcement_reads.read_at,
         EXCLUDED.read_at
       )
       RETURNING read_at`,
      [userId, businessId, id]
    );
    if (!rows.length) throw createServiceError('Notificación no encontrada', 404);
  }
  return { unreadCount: await getUnreadCountForUser(schemaName, businessId, userId) };
}

export async function markAllInboxRead({ schemaName, businessId, userId }) {
  const schema = assertTenantSchema(schemaName);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE ${schema}.notification_recipients r
       SET is_read = TRUE, read_at = COALESCE(r.read_at, NOW())
       FROM ${schema}.notifications n
       LEFT JOIN ${schema}.notification_preferences p
         ON p.user_id = $1 AND p.type = n.type
       WHERE r.notification_id = n.id
         AND r.user_id = $1
         AND r.is_read = FALSE
         AND COALESCE(p.in_app_enabled, TRUE) = TRUE
         AND (n.expires_at IS NULL OR n.expires_at >= NOW())`,
      [userId]
    );
    await client.query(
      `INSERT INTO ${schema}.system_announcement_reads
         (announcement_id, user_id, read_at)
       SELECT a.id, $1, NOW()
       FROM public.system_announcements a
       LEFT JOIN ${schema}.notification_preferences p
         ON p.user_id = $1
        AND p.type = 'SYSTEM_ANNOUNCEMENT'::${schema}.notification_type
       LEFT JOIN ${schema}.system_announcement_reads r
         ON r.announcement_id = a.id AND r.user_id = $1
       WHERE a.published_at IS NOT NULL
         AND a.starts_at <= NOW()
         AND (a.expires_at IS NULL OR a.expires_at >= NOW())
         AND r.read_at IS NULL
         AND COALESCE(p.in_app_enabled, TRUE) = TRUE
         AND ${SYSTEM_AUDIENCE_FILTER}
       ON CONFLICT (user_id, announcement_id)
       DO UPDATE SET read_at = COALESCE(
         system_announcement_reads.read_at,
         EXCLUDED.read_at
       )`,
      [userId, businessId]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return { unreadCount: await getUnreadCountForUser(schemaName, businessId, userId) };
}

export async function getInboxPreferences({ schemaName, userId }) {
  const schema = assertTenantSchema(schemaName);
  const { rows } = await query(
    `SELECT types.type,
            COALESCE(p.in_app_enabled, TRUE) AS "inAppEnabled",
            COALESCE(p.push_enabled, TRUE) AS "pushEnabled",
            COALESCE(p.email_enabled, FALSE) AS "emailEnabled"
     FROM unnest(enum_range(NULL::${schema}.notification_type)) AS types(type)
     LEFT JOIN ${schema}.notification_preferences p
       ON p.type = types.type AND p.user_id = $1
     ORDER BY types.type::TEXT`,
    [userId]
  );
  return rows;
}

export async function updateInboxPreference({
  businessId,
  schemaName,
  userId,
  preference,
  dbQuery = query,
}) {
  const schema = assertTenantSchema(schemaName);
  const { type, inAppEnabled, pushEnabled, emailEnabled } = preference || {};
  if (!INBOX_TYPES.includes(type)) throw createServiceError('type inválido');
  const fields = [inAppEnabled, pushEnabled, emailEnabled];
  if (!fields.some(value => typeof value === 'boolean')) {
    throw createServiceError('Se requiere al menos una preferencia booleana');
  }
  const [inboxCapabilities, notificationCapabilities] = await Promise.all([
    getInboxCapabilities(businessId, dbQuery),
    getNotificationCapabilities(businessId, dbQuery),
  ]);
  if (typeof inAppEnabled === 'boolean' &&
      !(inboxCapabilities.moduleEnabled && inboxCapabilities.featureEnabled)) {
    throw createServiceError('Inbox no habilitado para este negocio', 403);
  }
  if (typeof pushEnabled === 'boolean' && !notificationCapabilities.push) {
    throw createServiceError('Notificaciones push no habilitadas para este negocio', 403);
  }
  if (typeof emailEnabled === 'boolean' && !notificationCapabilities.email) {
    throw createServiceError('Notificaciones por correo no habilitadas para este negocio', 403);
  }
  const { rows } = await dbQuery(
    `INSERT INTO ${schema}.notification_preferences
       (user_id, type, in_app_enabled, push_enabled, email_enabled, updated_at)
     VALUES ($1, $2::${schema}.notification_type,
             COALESCE($3::BOOLEAN, TRUE),
             COALESCE($4::BOOLEAN, TRUE),
             COALESCE($5::BOOLEAN, FALSE),
             NOW())
     ON CONFLICT (user_id, type)
     DO UPDATE SET
       in_app_enabled = COALESCE($3::BOOLEAN, ${schema}.notification_preferences.in_app_enabled),
       push_enabled = COALESCE($4::BOOLEAN, ${schema}.notification_preferences.push_enabled),
       email_enabled = COALESCE($5::BOOLEAN, ${schema}.notification_preferences.email_enabled),
       updated_at = NOW()
     RETURNING type, in_app_enabled AS "inAppEnabled",
               push_enabled AS "pushEnabled", email_enabled AS "emailEnabled"`,
    [userId, type, inAppEnabled ?? null, pushEnabled ?? null, emailEnabled ?? null]
  );
  return rows[0];
}

export async function resolveRecipients(
  client,
  schema,
  audience,
  featureCode,
  { businessId = null, requiredPermissionGroups = [] } = {}
) {
  const requiredCodes = [...new Set([
    featureCode,
    ...requiredPermissionGroups.flat(),
  ])];
  if (requiredCodes.some(code =>
    typeof code !== 'string' || !/^[a-z0-9_.-]{1,100}$/i.test(code)
  )) {
    throw createServiceError('Permisos de destinatarios inválidos');
  }

  const featureQuery = businessId
    ? `SELECT f.id::TEXT AS id, f.code
       FROM public.business_features bf
       JOIN public.features f
         ON f.id = bf.feature_id AND f.is_active = TRUE
       JOIN public.modules m
         ON m.id = f.module_id AND m.is_active = TRUE
       JOIN public.business_modules bm
         ON bm.business_id = bf.business_id
        AND bm.module_id = f.module_id
        AND bm.is_active = TRUE
       WHERE bf.business_id = $1::UUID
         AND bf.is_active = TRUE
         AND f.code = ANY($2::TEXT[])`
    : `SELECT f.id::TEXT AS id, f.code
       FROM public.features f
       WHERE f.code = ANY($1::TEXT[]) AND f.is_active = TRUE`;
  const featureParams = businessId
    ? [businessId, requiredCodes]
    : [requiredCodes];
  const { rows: features } = await client.query(featureQuery, featureParams);
  const featureByCode = new Map(features.map(feature => [feature.code, feature]));
  const baseFeature = featureByCode.get(featureCode);
  if (!baseFeature ||
      requiredPermissionGroups.some(group => !group.some(code => featureByCode.has(code)))) {
    return [];
  }

  const { rows: users } = await client.query(
    `SELECT u.id, r.permissions,
            pr.permissions AS membership_permissions
     FROM ${schema}.users u
     LEFT JOIN ${schema}.roles r ON r.id = u.role_id
     LEFT JOIN public.business_users bu
       ON bu.user_id = u.id
      AND bu.business_id = $1::UUID
      AND bu.is_active = TRUE
     LEFT JOIN public.roles pr ON pr.id = bu.role_id
     WHERE u.is_active = TRUE
     ORDER BY u.id`,
    [businessId]
  );
  if (audience.type === 'USER') {
    const activeIds = new Set(users.map(user => String(user.id)));
    if (audience.userIds.some(id => !activeIds.has(String(id)))) {
      throw createServiceError('Uno o más destinatarios no pertenecen a este tenant', 403);
    }
  }

  return users
    .filter(user => audience.type !== 'USER' ||
      audience.userIds.includes(String(user.id)))
    .filter(user => {
      const permissionSets = [user.permissions, user.membership_permissions].filter(Boolean);
      const hasRead = code => {
        const feature = featureByCode.get(code);
        return permissionSets.some(permissions =>
          hasFeatureAction(permissions, feature.id, 'read') ||
          hasFeatureAction(permissions, feature.code, 'read')
        );
      };
      return hasRead(featureCode) &&
        requiredPermissionGroups.every(group => group.some(hasRead));
    })
    .map(user => user.id);
}

async function insertInboxNotification(client, {
  businessId,
  schemaName,
  notification,
  requiredPermissionGroups = [],
  updateExisting = false,
}) {
  const schema = assertTenantSchema(schemaName);
  const { rows: businessRows } = await client.query(
    `SELECT id FROM public.businesses WHERE id = $1 AND schema_name = $2 LIMIT 1`,
    [businessId, schemaName]
  );
  if (!businessRows.length) {
    throw createServiceError('Business and tenant schema do not match', 403);
  }

  const [inboxCapabilities, notificationCapabilities] = await Promise.all([
    getInboxCapabilities(businessId, client.query.bind(client)),
    getNotificationCapabilities(businessId, client.query.bind(client)),
  ]);
  const inboxEnabled = inboxCapabilities.moduleEnabled &&
    inboxCapabilities.featureEnabled;
  if (!inboxEnabled && !notificationCapabilities.push && !notificationCapabilities.email) {
    throw createServiceError(
      'Inbox y los canales de notificación no están habilitados para este negocio',
      403
    );
  }

  const audience = normalizeAudience(notification.audience);
  if (!INBOX_TYPES.includes(notification.type)) throw createServiceError('type inválido');
  if (!INBOX_CATEGORIES.includes(notification.category)) throw createServiceError('category inválida');
  if (!INBOX_SEVERITIES.includes(notification.severity)) throw createServiceError('severity inválida');
  if (!notification.title?.trim() || notification.title.length > 200) {
    throw createServiceError('title es requerido y no puede superar 200 caracteres');
  }
  if (typeof notification.message !== 'string' || !notification.message.trim()) {
    throw createServiceError('message es requerido');
  }
  if (!isAllowedInboxActionUrl(notification.actionUrl)) {
    throw createServiceError('actionUrl debe ser una ruta interna permitida');
  }
  const imageUrl = validateImageUrl(notification.imageUrl);
  const notificationDetails = {
    ...(notification.details || {}),
    ...(requiredPermissionGroups.length
      ? { _requiredPermissionGroups: requiredPermissionGroups }
      : {}),
  };
  const details = validateObject(notificationDetails, 'details');
  const idempotencyKey = notification.idempotencyKey || null;
  if (idempotencyKey != null && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 200)) {
    throw createServiceError('Idempotency-Key inválida');
  }

  if (!Array.isArray(requiredPermissionGroups) ||
      requiredPermissionGroups.some(group =>
        !Array.isArray(group) || group.length === 0 ||
        group.some(code => typeof code !== 'string')
      )) {
    throw createServiceError('requiredPermissionGroups inválidos');
  }
  const inboxRecipientIds = inboxEnabled
    ? await resolveRecipients(
      client,
      schema,
      audience,
      'inbox.view',
      { businessId, requiredPermissionGroups }
    )
    : [];
  const pushRecipientIds = notificationCapabilities.push
    ? await resolveRecipients(
      client,
      schema,
      audience,
      'notifications.push',
      { businessId, requiredPermissionGroups }
    )
    : [];
  const emailRecipientIds = notificationCapabilities.email
    ? await resolveRecipients(
      client,
      schema,
      audience,
      'notifications.email',
      { businessId, requiredPermissionGroups }
    )
    : [];
  if (!inboxRecipientIds.length && !pushRecipientIds.length && !emailRecipientIds.length) {
    return {
      id: null,
      created: false,
      recipients: [],
      inboxRecipients: [],
      emailRecipients: [],
      reason: 'NO_ELIGIBLE_RECIPIENTS',
    };
  }

  const { rows: inserted } = await client.query(
    `INSERT INTO ${schema}.notifications
       (type, category, severity, audience, title, message, content, details,
        action_url, image_url, created_by, expires_at, idempotency_key)
     VALUES ($1::${schema}.notification_type,
             $2::${schema}.notification_category,
             $3::${schema}.notification_severity,
             $4::${schema}.notification_audience,
             $5, $6, $6, $7::JSONB, $8, $9, $10, $11, $12)
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
     DO NOTHING
     RETURNING id::TEXT AS id`,
    [
      notification.type,
      notification.category,
      notification.severity,
      audience.type,
      notification.title.trim(),
      notification.message,
      JSON.stringify(details),
      notification.actionUrl || null,
      imageUrl,
      notification.createdBy || null,
      notification.expiresAt || null,
      idempotencyKey,
    ]
  );

  if (!inserted.length) {
    const existing = await client.query(
      `SELECT id::TEXT AS id, severity::TEXT AS severity
       FROM ${schema}.notifications
       WHERE idempotency_key = $1
       LIMIT 1`,
      [idempotencyKey]
    );
    const existingNotification = existing.rows[0];
    if (updateExisting && existingNotification) {
      await client.query(
        `UPDATE ${schema}.notifications
         SET severity = $2::${schema}.notification_severity,
             title = $3,
             message = $4,
             content = $4,
             details = $5::JSONB,
             action_url = $6
         WHERE id = $1`,
        [
          existingNotification.id,
          notification.severity,
          notification.title.trim(),
          notification.message,
          JSON.stringify(details),
          notification.actionUrl || null,
        ]
      );
      if (existingNotification.severity !== notification.severity) {
        await client.query(
          `UPDATE ${schema}.notification_outbox
           SET delivered_at = NULL, available_at = NOW(), attempts = 0, last_error = NULL
           WHERE notification_id = $1 AND delivered_at IS NOT NULL`,
          [existingNotification.id]
        );
      }
    }
    return { id: existingNotification?.id || null, created: false, recipients: [] };
  }

  const notificationId = inserted[0].id;
  const inboxOutboxRecipients = [...new Set([...inboxRecipientIds, ...pushRecipientIds])];
  if (inboxOutboxRecipients.length) await client.query(
    `INSERT INTO ${schema}.notification_recipients
       (notification_id, user_id)
     SELECT $1, u.id
     FROM ${schema}.users u
     WHERE u.id = ANY($2::UUID[]) AND u.is_active = TRUE
     ON CONFLICT (notification_id, user_id) DO NOTHING`,
    [notificationId, inboxOutboxRecipients]
  );
  if (inboxOutboxRecipients.length) await client.query(
    `INSERT INTO ${schema}.notification_outbox (notification_id, user_id, business_id)
     SELECT $1, u.id, $2
     FROM ${schema}.users u
     JOIN ${schema}.notifications n ON n.id = $1
     LEFT JOIN ${schema}.notification_preferences p
       ON p.user_id = u.id AND p.type = n.type
     WHERE u.id = ANY($3::UUID[]) AND u.is_active = TRUE
       AND (
         (u.id = ANY($4::UUID[]) AND COALESCE(p.in_app_enabled, TRUE) = TRUE)
         OR (u.id = ANY($5::UUID[]) AND COALESCE(p.push_enabled, TRUE) = TRUE)
       )
     ON CONFLICT (notification_id, user_id) DO NOTHING`,
    [notificationId, businessId, inboxOutboxRecipients, inboxRecipientIds, pushRecipientIds]
  );
  if (emailRecipientIds.length) {
    await client.query(
      `INSERT INTO ${schema}.notification_email_outbox
         (notification_id, user_id, business_id)
       SELECT $1, u.id, $3
       FROM ${schema}.users u
       JOIN ${schema}.notification_preferences p
         ON p.user_id = u.id AND p.type = $2::${schema}.notification_type
       WHERE u.id = ANY($4::UUID[])
         AND u.is_active = TRUE
         AND p.email_enabled = TRUE
         AND COALESCE(u.email, '') <> ''
       ON CONFLICT (notification_id, user_id) DO NOTHING`,
      [notificationId, notification.type, businessId, emailRecipientIds]
    );
  }
  return {
    id: notificationId,
    created: true,
    recipients: pushRecipientIds,
    inboxRecipients: inboxRecipientIds,
    emailRecipients: emailRecipientIds,
  };
}

export async function createInboxNotification(options) {
  if (options.client) {
    return insertInboxNotification(options.client, options);
  }
  const client = await getClient();
  try {
    await client.query('BEGIN');
    const result = await insertInboxNotification(client, options);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function announcementMatches(audience, business) {
  if (audience?.scope !== 'selected') return true;
  if (audience.businessIds?.includes(business.id)) return true;
  const tenantModules = new Set(business.moduleCodes || []);
  return (audience.moduleCodes || []).some(code => tenantModules.has(code));
}

async function emitAnnouncementToAudience(announcement) {
  const { rows: businesses } = await query(
    `SELECT b.id::TEXT AS id,
            b.schema_name AS "schemaName",
            COALESCE(ARRAY_AGG(DISTINCT m.code::TEXT)
              FILTER (WHERE m.code IS NOT NULL), ARRAY[]::TEXT[]) AS "moduleCodes"
     FROM public.businesses b
     JOIN public.business_modules inbox_module
       ON inbox_module.business_id = b.id AND inbox_module.is_active = TRUE
     JOIN public.modules inbox_catalog
       ON inbox_catalog.id = inbox_module.module_id
      AND inbox_catalog.code = 'inbox'
      AND inbox_catalog.is_active = TRUE
     JOIN public.business_features inbox_feature
       ON inbox_feature.business_id = b.id AND inbox_feature.is_active = TRUE
     JOIN public.features inbox_view
       ON inbox_view.id = inbox_feature.feature_id
      AND inbox_view.module_id = inbox_catalog.id
      AND inbox_view.code = 'inbox.view'
      AND inbox_view.is_active = TRUE
     LEFT JOIN public.subscriptions s ON s.business_id = b.id
     LEFT JOIN public.subscription_line_items sli ON sli.subscription_id = s.id
     LEFT JOIN public.modules m ON m.id = sli.module_id
     WHERE b.is_active = TRUE
       AND b.schema_name ~ '^tenant_[A-Za-z0-9_]{1,56}$'
       AND to_regclass(format('%I.%I', b.schema_name, 'notification_preferences')) IS NOT NULL
     GROUP BY b.id, b.schema_name`
  );
  for (const business of businesses) {
    if (!TENANT_SCHEMA_PATTERN.test(business.schemaName) ||
        !announcementMatches(announcement.audience, business)) continue;
    const schema = assertTenantSchema(business.schemaName);
    const { rows: recipients } = await query(
      `SELECT u.id::TEXT AS id
       FROM ${schema}.users u
       LEFT JOIN ${schema}.notification_preferences p
         ON p.user_id = u.id
        AND p.type = 'SYSTEM_ANNOUNCEMENT'::${schema}.notification_type
       WHERE u.is_active = TRUE AND COALESCE(p.in_app_enabled, TRUE) = TRUE`,
    );
    for (const recipient of recipients) {
      const access = await getInboxRoleCapabilities({
        businessId: business.id,
        schemaName: business.schemaName,
        userId: recipient.id,
      });
      if (access.canView !== true) continue;
      const unreadCount = await getUnreadCountForUser(
        business.schemaName,
        business.id,
        recipient.id
      );
      emitToBusinessUser(business.id, recipient.id, 'inbox:notification', {
        eventId: randomUUID(),
        source: 'system',
        id: announcement.id,
        unreadCount,
      });
    }
  }
}

export async function publishSystemAnnouncement(input, createdBy) {
  const title = input?.title?.trim();
  const message = input?.message;
  if (!title || title.length > 200 || typeof message !== 'string' || !message.trim()) {
    throw createServiceError('title y message son obligatorios');
  }
  const severity = input.severity || 'INFO';
  if (!INBOX_SEVERITIES.includes(severity)) throw createServiceError('severity inválida');
  if (!isAllowedInboxActionUrl(input.actionUrl)) {
    throw createServiceError('actionUrl debe ser una ruta interna permitida');
  }
  const audience = validateAnnouncementAudience(input.audience);
  const details = validateObject(input.details || {}, 'details');
  const imageUrl = validateImageUrl(input.imageUrl);
  const idempotencyKey = input.idempotencyKey || null;
  if (idempotencyKey != null && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 200)) {
    throw createServiceError('Idempotency-Key inválida');
  }
  const startsAt = input.startsAt ? new Date(input.startsAt) : new Date();
  const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  if (!Number.isFinite(startsAt.getTime()) || (expiresAt && !Number.isFinite(expiresAt.getTime()))) {
    throw createServiceError('startsAt o expiresAt inválido');
  }

  const { rows } = await query(
    `INSERT INTO public.system_announcements
       (title, message, details, severity, action_url, image_url, audience,
        published_at, starts_at, expires_at, idempotency_key, created_by, updated_at)
     VALUES ($1, $2, $3::JSONB, $4, $5, $6, $7::JSONB,
             NOW(), $8, $9, $10, $11, NOW())
     ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL
     DO NOTHING
     RETURNING id::TEXT AS id, title, message, details, severity,
               action_url AS "actionUrl", image_url AS "imageUrl",
               audience, published_at AS "createdAt", starts_at AS "startsAt",
               expires_at AS "expiresAt"`,
    [
      title,
      message,
      JSON.stringify(details),
      severity,
      input.actionUrl || null,
      imageUrl,
      JSON.stringify(audience),
      startsAt,
      expiresAt,
      idempotencyKey,
      createdBy || null,
    ]
  );
  let announcement = rows[0];
  const created = Boolean(announcement);
  if (!announcement && idempotencyKey) {
    const existing = await query(
      `SELECT id::TEXT AS id, title, message, details, severity,
              action_url AS "actionUrl", image_url AS "imageUrl",
              audience, published_at AS "createdAt", starts_at AS "startsAt",
              expires_at AS "expiresAt"
       FROM public.system_announcements
       WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey]
    );
    announcement = existing.rows[0];
  }
  if (!announcement) throw new Error('No se pudo persistir el anuncio del sistema');
  if (created && new Date(announcement.startsAt) <= new Date()) {
    await emitAnnouncementToAudience(announcement);
  }
  return { ...announcement, created };
}
