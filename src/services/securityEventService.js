import { createHash, randomUUID } from 'node:crypto';
import { query } from '../config/database.js';
import logger from '../utils/logger.js';
import { enrichSecurityEventDetails } from '../utils/securityEventDetails.js';
import { createInboxNotification } from './inboxService.js';

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const MAX_DETAILS_BYTES = 16 * 1024;
const SECRET_KEY_PATTERN = /password|token|secret|authorization|cookie/i;
const DEFAULT_ACTION_URLS = {
  UNAUTHORIZED_ACCESS: '/core/core.audit_log',
  LOGIN_FAILURE: '/core/core.audit_log',
  ROLE_OR_PERMISSION_CHANGED: '/core/core.roles',
  CASH_VARIANCE: '/pos/pos.cash_register',
};

async function rollbackSavepoint(client, savepoint, context) {
  try {
    await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
  } catch (error) {
    logger.error({ err: error, ...context }, `Could not roll back savepoint ${savepoint}`);
  }
  try {
    await client.query(`RELEASE SAVEPOINT ${savepoint}`);
  } catch (error) {
    logger.error({ err: error, ...context }, `Could not release savepoint ${savepoint}`);
  }
}

export function hashSecurityValue(value) {
  if (value == null || value === '') return null;
  return createHash('sha256').update(String(value)).digest('hex');
}

function sanitizeDetailsValue(value, depth = 0) {
  if (depth > 8) return '[truncated]';
  if (Array.isArray(value)) {
    return value.slice(0, 100).map(item => sanitizeDetailsValue(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !SECRET_KEY_PATTERN.test(key))
        .map(([key, item]) => [key, sanitizeDetailsValue(item, depth + 1)])
    );
  }
  return value;
}

function safeDetails(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const cleaned = sanitizeDetailsValue(value);
  const serialized = JSON.stringify(cleaned);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_DETAILS_BYTES) return cleaned;
  return { truncated: true };
}

function makeDedupeKey({
  eventType,
  businessId,
  actorUserId,
  actorEmailHash,
  ipHash,
  feature,
  bucket,
  idempotencyKey,
}) {
  if (idempotencyKey) return idempotencyKey.slice(0, 200);
  const identity = actorUserId || actorEmailHash || ipHash || 'unknown';
  const identityHash = hashSecurityValue(identity).slice(0, 24);
  return [
    'security',
    eventType,
    businessId || 'preauth',
    identityHash,
    hashSecurityValue(feature || 'none').slice(0, 12),
    bucket,
  ].join(':').slice(0, 200);
}

export async function recordSecurityEvent({
  req,
  client = null,
  queryFn = query,
  eventType,
  subtype = eventType,
  severity = 'WARNING',
  businessId = null,
  schemaName = null,
  actorUserId = req?.user?.userId || req?.user?.id || null,
  actorEmail = req?.user?.email || null,
  module = null,
  feature = null,
  action = null,
  statusCode = null,
  details = {},
  escalationThreshold = null,
  notificationThreshold = 1,
  notification = null,
  idempotencyKey = null,
  now = new Date(),
}) {
  if (!eventType || !['INFO', 'WARNING', 'CRITICAL'].includes(severity)) {
    throw new TypeError('A valid security event type and severity are required');
  }

  const ipHash = hashSecurityValue(req?.ip);
  const userAgentHash = hashSecurityValue(req?.get?.('user-agent') || req?.headers?.['user-agent']);
  const actorEmailHash = hashSecurityValue(actorEmail);
  const windowBucket = Math.floor(now.getTime() / FIFTEEN_MINUTES_MS);
  const dedupeKey = makeDedupeKey({
    eventType,
    businessId,
    actorUserId,
    actorEmailHash,
    ipHash,
    feature,
    bucket: windowBucket,
    idempotencyKey,
  });
  const requestId = req?.id ? String(req.id).slice(0, 200) : randomUUID();
  const route = String(req?.originalUrl || req?.path || '')
    .split('?')[0]
    .slice(0, 500) || null;
  const dbQuery = client ? client.query.bind(client) : queryFn;
  const cleanDetails = safeDetails(details);
  let enrichedDetails = cleanDetails;
  let detailsSavepointCreated = false;
  try {
    if (client) {
      await client.query('SAVEPOINT security_detail_enrichment');
      detailsSavepointCreated = true;
    }
    enrichedDetails = await enrichSecurityEventDetails({
      details: cleanDetails,
      businessId,
      schemaName,
      actorUserId,
      actorName: req?.user?.fullName ||
        [req?.user?.firstName, req?.user?.lastName].filter(Boolean).join(' '),
      actorEmail: eventType === 'AUTH_LOGIN_FAILURE' ? undefined : actorEmail,
      dbQuery,
    });
    if (detailsSavepointCreated) {
      await client.query('RELEASE SAVEPOINT security_detail_enrichment');
    }
  } catch (error) {
    if (detailsSavepointCreated) {
      await rollbackSavepoint(client, 'security_detail_enrichment', { eventType, businessId });
    }
    logger.warn(
      { err: error, eventType, businessId },
      'Could not enrich security event details; persisting the available details'
    );
  }
  const eventDetails = {
    ...enrichedDetails,
  };
  delete eventDetails.actorEmail;
  Object.assign(eventDetails, {
    subtype,
    count: 1,
    firstSeenAt: now.toISOString(),
    lastSeenAt: now.toISOString(),
  });
  let securityEventSavepointCreated = false;
  let event;
  try {
    if (client) {
      await client.query('SAVEPOINT security_event_write');
      securityEventSavepointCreated = true;
    }
    const { rows } = await dbQuery(
    `INSERT INTO public.security_events
       (business_id, schema_name, actor_user_id, actor_email_hash, ip_hash,
        user_agent_hash, event_type, severity, module, feature, action, method,
        route, status_code, request_id, details, dedupe_key, privacy_expires_at)
     VALUES ($1::UUID, $2::TEXT, $3::UUID, $4::CHAR(64), $5::CHAR(64),
             $6::CHAR(64), $7::TEXT, $8::TEXT, $9::TEXT, $10::TEXT, $11::TEXT,
             $12::TEXT, $13::TEXT, $14::INTEGER, $15::TEXT, $16::JSONB,
             $17::TEXT, $18::TIMESTAMPTZ)
     ON CONFLICT (dedupe_key)
     DO UPDATE SET
       severity = CASE
         WHEN $19::INTEGER IS NOT NULL
          AND COALESCE(NULLIF(public.security_events.details->>'count', '')::INTEGER, 1) + 1 >= $19::INTEGER
           THEN 'CRITICAL'
         WHEN public.security_events.severity = 'CRITICAL' THEN 'CRITICAL'
         ELSE EXCLUDED.severity
       END,
       module = COALESCE(EXCLUDED.module, public.security_events.module),
       feature = COALESCE(EXCLUDED.feature, public.security_events.feature),
       action = COALESCE(EXCLUDED.action, public.security_events.action),
       method = COALESCE(EXCLUDED.method, public.security_events.method),
       route = COALESCE(EXCLUDED.route, public.security_events.route),
       status_code = COALESCE(EXCLUDED.status_code, public.security_events.status_code),
       details = public.security_events.details || EXCLUDED.details ||
         jsonb_build_object(
           'count', COALESCE(NULLIF(public.security_events.details->>'count', '')::INTEGER, 1) + 1,
           'firstSeenAt', COALESCE(
             public.security_events.details->'firstSeenAt',
             EXCLUDED.details->'firstSeenAt'
           ),
           'lastSeenAt', $20::TIMESTAMPTZ
         )
     RETURNING id::TEXT AS id,
       COALESCE(NULLIF(details->>'count', '')::INTEGER, 1) AS count,
       severity,
       (xmax = 0) AS inserted`,
    [
      businessId,
      schemaName,
      actorUserId,
      actorEmailHash,
      ipHash,
      userAgentHash,
      eventType,
      severity,
      module,
      feature,
      action,
      req?.method || null,
      route,
      statusCode,
      requestId,
      JSON.stringify(eventDetails),
      dedupeKey,
      new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000),
      escalationThreshold,
      now.toISOString(),
    ]
    );
    event = rows[0];
    if (!event) throw new Error('Security event insert returned no row');
    if (securityEventSavepointCreated) {
      await client.query('RELEASE SAVEPOINT security_event_write');
      securityEventSavepointCreated = false;
    }
  } catch (error) {
    if (securityEventSavepointCreated) {
      await rollbackSavepoint(client, 'security_event_write', { eventType, businessId });
    }
    logger.error(
      { err: error, eventType, businessId },
      'Security event could not be recorded; continuing the primary operation'
    );
    return null;
  }

  const shouldNotify = notification &&
    businessId &&
    schemaName &&
    Number(event.count) >= notificationThreshold;
  if (shouldNotify) {
    const requiredPermissionGroups = notification.requiredPermissionGroups || [];
    let notificationSavepointCreated = false;
    try {
      if (client) {
        await client.query('SAVEPOINT security_inbox_notification');
        notificationSavepointCreated = true;
      }
      await createInboxNotification({
        client,
        businessId,
        schemaName,
        requiredPermissionGroups,
        updateExisting: true,
        notification: {
          type: 'CUSTOM',
          category: notification.category || 'SYSTEM',
          severity: event.severity,
          audience: { type: 'ROLE' },
          title: notification.title,
          message: notification.message,
          details: {
            ...enrichedDetails,
            subtype,
            count: Number(event.count),
            firstSeenAt: event.inserted ? now.toISOString() : undefined,
            lastSeenAt: now.toISOString(),
          },
          actionUrl: notification.actionUrl || DEFAULT_ACTION_URLS[subtype] ||
            '/alertas-notificaciones',
          idempotencyKey: dedupeKey,
        },
      });
      if (notificationSavepointCreated) {
        await client.query('RELEASE SAVEPOINT security_inbox_notification');
      }
    } catch (error) {
      if (notificationSavepointCreated) {
        await rollbackSavepoint(client, 'security_inbox_notification', {
          eventId: event.id,
          businessId,
        });
      }
      logger.error(
        { err: error, eventId: event.id, businessId, eventType },
        'Security event was recorded, but its inbox notification failed'
      );
    }
  }

  return event;
}

export async function recordLoginFailure({ email, req }) {
  const actorEmailHash = hashSecurityValue(email);
  const { rows: businesses } = await query(
    `SELECT DISTINCT b.id::TEXT AS id, b.schema_name AS "schemaName"
     FROM public.users u
     JOIN public.business_users bu
       ON bu.user_id = u.id AND bu.is_active = TRUE
     JOIN public.businesses b
       ON b.id = bu.business_id AND b.is_active = TRUE
     WHERE LOWER(u.email) = LOWER($1)
       AND b.schema_name ~ '^tenant_[A-Za-z0-9_]{1,56}$'
     LIMIT 2`,
    [email]
  );
  const trustedBusiness = businesses.length === 1 ? businesses[0] : null;

  return recordSecurityEvent({
    req,
    eventType: 'AUTH_LOGIN_FAILURE',
    subtype: 'LOGIN_FAILURE',
    severity: 'WARNING',
    businessId: trustedBusiness?.id || null,
    schemaName: trustedBusiness?.schemaName || null,
    actorUserId: null,
    actorEmail: email,
    module: 'auth',
    feature: 'auth.login',
    action: 'login',
    statusCode: 401,
    notificationThreshold: 5,
    escalationThreshold: null,
    notification: trustedBusiness ? {
      title: 'Intentos de inicio de sesión fallidos',
      message: 'Se detectaron varios intentos fallidos de inicio de sesión asociados a este negocio.',
      requiredPermissionGroups: [['core.audit_log']],
    } : null,
    details: {
      identifierHash: actorEmailHash,
      count: 1,
      businessIds: trustedBusiness ? [trustedBusiness.id] : [],
    },
  });
}

export async function pruneSecurityEvents(dbQuery = query) {
  await dbQuery(
    `UPDATE public.security_events
     SET actor_email_hash = NULL,
         ip_hash = NULL,
         user_agent_hash = NULL,
         details = details - 'identifierHash' - 'actorEmailHash' - 'ipHash' - 'userAgentHash'
     WHERE privacy_expires_at <= NOW()
       AND (
         actor_email_hash IS NOT NULL OR ip_hash IS NOT NULL OR user_agent_hash IS NOT NULL
         OR details ?| ARRAY['identifierHash', 'actorEmailHash', 'ipHash', 'userAgentHash']
       )`
  );
  await dbQuery(
    `DELETE FROM public.security_events
     WHERE created_at < NOW() - INTERVAL '365 days'`
  );
}
