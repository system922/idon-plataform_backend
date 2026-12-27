import schedule from 'node-schedule';
import { getClient, query } from '../config/database.js';
import { isTransientConnectionError } from '../utils/databaseRetry.js';
import logger from '../utils/logger.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { emitToBusinessUser, getIO } from '../socket.js';
import { sendGenericEmail } from '../services/crmEmailService.js';
import {
  createInboxNotification,
  getInboxUnreadCount,
} from '../services/inboxService.js';
import {
  hasActiveFeatureReadAccess,
} from '../services/inboxAccessService.js';
import { pruneSecurityEvents } from '../services/securityEventService.js';

let jobsStarted = false;
let dispatchRunning = false;
let subscriptionsRunning = false;
let retentionRunning = false;

const schemaPattern = /^tenant_[A-Za-z0-9_]{1,56}$/;

function assertTenantSchema(schemaName) {
  const quoted = quoteTenantSchema(schemaName);
  if (!quoted || !schemaPattern.test(schemaName)) {
    throw new Error('Invalid tenant schema in inbox job');
  }
  return quoted;
}

export async function dispatchInboxOutbox() {
  if (dispatchRunning) return;
  dispatchRunning = true;
  try {
    const { rows: businesses } = await query(
      `SELECT b.id::TEXT AS id,
              b.schema_name AS "schemaName",
              BOOL_OR(m.code = 'inbox' AND f.code = 'inbox.view') AS "inboxEnabled",
              BOOL_OR(m.code = 'notifications' AND f.code = 'notifications.push'
                AND f.is_premium = FALSE) AS "pushEnabled",
              BOOL_OR(m.code = 'notifications' AND f.code = 'notifications.email') AS "emailEnabled"
       FROM public.businesses b
       LEFT JOIN public.business_modules bm
         ON bm.business_id = b.id AND bm.is_active = TRUE
       LEFT JOIN public.modules m
         ON m.id = bm.module_id AND m.is_active = TRUE
       LEFT JOIN public.business_features bf
         ON bf.business_id = b.id AND bf.is_active = TRUE
       LEFT JOIN public.features f
         ON f.id = bf.feature_id AND f.module_id = m.id AND f.is_active = TRUE
       WHERE b.schema_name ~ '^tenant_[A-Za-z0-9_]{1,56}$'
         AND to_regclass(format('%I.%I', b.schema_name, 'notification_outbox')) IS NOT NULL
       GROUP BY b.id, b.schema_name
       HAVING BOOL_OR(m.code = 'inbox' AND f.code = 'inbox.view')
           OR BOOL_OR(m.code = 'notifications' AND f.code = 'notifications.push'
             AND f.is_premium = FALSE)
           OR BOOL_OR(m.code = 'notifications' AND f.code = 'notifications.email')
       ORDER BY b.schema_name`
    );
    for (const business of businesses) {
      const schema = assertTenantSchema(business.schemaName);
      const client = await getClient();
      let clientError;
      try {
        await client.query('BEGIN');
        if ((business.inboxEnabled || business.pushEnabled) && getIO()) {
          const { rows } = await client.query(
          `SELECT o.id::TEXT AS "eventId",
                  o.notification_id::TEXT AS "notificationId",
                  o.user_id::TEXT AS "userId",
                  o.business_id::TEXT AS "businessId",
                  n.expires_at AS "expiresAt",
                  n.details->'_requiredPermissionGroups' AS "requiredPermissionGroups",
                  COALESCE(p.in_app_enabled, TRUE) AS "inAppEnabled",
                  COALESCE(p.push_enabled, TRUE) AS "pushEnabled"
           FROM ${schema}.notification_outbox o
           JOIN ${schema}.notifications n ON n.id = o.notification_id
           LEFT JOIN ${schema}.notification_preferences p
             ON p.user_id = o.user_id AND p.type = n.type
           WHERE o.delivered_at IS NULL
             AND o.available_at <= NOW()
             AND o.business_id = $1
           ORDER BY o.created_at
           FOR UPDATE OF o SKIP LOCKED
           LIMIT 50`,
          [business.id]
          );
          for (const event of rows) {
            if (event.expiresAt && new Date(event.expiresAt) < new Date()) {
              await client.query(
                `UPDATE ${schema}.notification_outbox
                 SET delivered_at = NOW(), attempts = attempts + 1
                 WHERE id = $1`,
                [event.eventId]
              );
              continue;
            }
            try {
              const [canViewInbox, canReceivePush] = await Promise.all([
                business.inboxEnabled && event.inAppEnabled
                  ? hasActiveFeatureReadAccess({
                    businessId: business.id,
                    schemaName: business.schemaName,
                    userId: event.userId,
                    featureCodes: ['inbox.view'],
                    requiredFeatureGroups: event.requiredPermissionGroups || [],
                    dbQuery: client.query.bind(client),
                  })
                  : false,
                business.pushEnabled && event.pushEnabled
                  ? hasActiveFeatureReadAccess({
                    businessId: business.id,
                    schemaName: business.schemaName,
                    userId: event.userId,
                    featureCodes: ['notifications.push'],
                    requiredFeatureGroups: event.requiredPermissionGroups || [],
                    dbQuery: client.query.bind(client),
                  })
                  : false,
              ]);
              if (!canViewInbox && !canReceivePush) {
                await client.query(
                  `UPDATE ${schema}.notification_outbox
                   SET delivered_at = NOW(), attempts = attempts + 1,
                       last_error = 'Recipient no longer has active Inbox or push preferences or permissions'
                   WHERE id = $1`,
                  [event.eventId]
                );
                continue;
              }
              const unreadCount = canViewInbox
                ? await getInboxUnreadCount({
                  schemaName: business.schemaName,
                  businessId: business.id,
                  userId: event.userId,
                  dbQuery: client.query.bind(client),
                })
                : 0;
              emitToBusinessUser(business.id, event.userId, 'inbox:notification', {
                eventId: event.eventId,
                source: 'tenant',
                id: event.notificationId,
                unreadCount,
                channels: { inbox: canViewInbox, push: canReceivePush },
              });
              await client.query(
                `UPDATE ${schema}.notification_outbox
                 SET delivered_at = NOW(), attempts = attempts + 1, last_error = NULL
                 WHERE id = $1`,
                [event.eventId]
              );
            } catch (error) {
              await client.query(
                `UPDATE ${schema}.notification_outbox
                 SET attempts = attempts + 1,
                     available_at = NOW() + make_interval(
                       secs => LEAST(900, 5 * power(2, LEAST(attempts, 7))::INTEGER)
                     ),
                     last_error = LEFT($2, 1000)
                 WHERE id = $1`,
                [event.eventId, error.message]
              );
              logger.warn(
                { eventId: event.eventId, businessId: business.id, err: error.message },
                'No se pudo emitir evento del inbox; se reintentará'
              );
            }
          }
        }

        if (business.emailEnabled) {
          const { rows: emailEvents } = await client.query(
            `SELECT o.id::TEXT AS "eventId",
                    n.title,
                    n.message,
                    o.user_id::TEXT AS "userId",
                    n.details->'_requiredPermissionGroups' AS "requiredPermissionGroups",
                    n.expires_at AS "expiresAt",
                    u.email,
                    u.is_active AS "userActive",
                    b.name AS "businessName",
                    COALESCE(p.email_enabled, FALSE) AS "emailEnabled"
             FROM ${schema}.notification_email_outbox o
             JOIN ${schema}.notifications n ON n.id = o.notification_id
             JOIN ${schema}.users u ON u.id = o.user_id
             JOIN public.businesses b ON b.id = o.business_id
             LEFT JOIN ${schema}.notification_preferences p
               ON p.user_id = o.user_id AND p.type = n.type
             WHERE o.delivered_at IS NULL
               AND o.available_at <= NOW()
               AND o.business_id = $1
             ORDER BY o.created_at
             FOR UPDATE OF o SKIP LOCKED
             LIMIT 50`,
            [business.id]
          );
          for (const event of emailEvents) {
            if (!event.emailEnabled || !event.email || !event.userActive ||
                (event.expiresAt && new Date(event.expiresAt) < new Date())) {
              await client.query(
                `UPDATE ${schema}.notification_email_outbox
                 SET delivered_at = NOW(), attempts = attempts + 1
                 WHERE id = $1`,
                [event.eventId]
              );
              continue;
            }
            try {
              const hasAccess = await hasActiveFeatureReadAccess({
                businessId: business.id,
                schemaName: business.schemaName,
                userId: event.userId,
                featureCodes: ['notifications.email'],
                requiredFeatureGroups: event.requiredPermissionGroups || [],
                dbQuery: client.query.bind(client),
              });
              if (!hasAccess) {
                await client.query(
                  `UPDATE ${schema}.notification_email_outbox
                   SET delivered_at = NOW(), attempts = attempts + 1,
                       last_error = 'Recipient no longer has active email notification permissions'
                   WHERE id = $1`,
                  [event.eventId]
                );
                continue;
              }
              const escapeHtml = value => String(value)
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;')
                .replace(/'/g, '&#39;');
              await sendGenericEmail({
                to: event.email,
                subject: event.title,
                html: `<p>${escapeHtml(event.message)}</p>`,
                businessName: event.businessName,
              });
              await client.query(
                `UPDATE ${schema}.notification_email_outbox
                 SET delivered_at = NOW(), attempts = attempts + 1, last_error = NULL
                 WHERE id = $1`,
                [event.eventId]
              );
            } catch (error) {
              await client.query(
                `UPDATE ${schema}.notification_email_outbox
                 SET attempts = attempts + 1,
                     available_at = NOW() + make_interval(
                       secs => LEAST(900, 5 * power(2, LEAST(attempts, 7))::INTEGER)
                     ),
                     last_error = LEFT($2, 1000)
                 WHERE id = $1`,
                [event.eventId, error.message]
              );
              logger.warn(
                { eventId: event.eventId, businessId: business.id, err: error.message },
                'No se pudo enviar correo de notificación; se reintentará'
              );
            }
          }
        }
        await client.query('COMMIT');
      } catch (error) {
        clientError = error;
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release(isTransientConnectionError(clientError) ? clientError : undefined);
      }
    }
  } catch (error) {
    logger.error({ err: error }, 'Fallo al procesar el outbox del inbox');
  } finally {
    dispatchRunning = false;
  }
}

export async function notifyUpcomingSubscriptionPayments() {
  if (subscriptionsRunning) return;
  subscriptionsRunning = true;
  try {
    const { rows } = await query(
      `SELECT b.id::TEXT AS "businessId",
              b.schema_name AS "schemaName",
              s.id::TEXT AS "subscriptionId",
              s.status,
              s.suspended_at AS "suspendedAt",
              s.next_billing_at AS "nextBillingAt",
              bh.id::TEXT AS "billingId",
              bh.due_date AS "dueDate",
              bh.amount,
              bh.invoice_number AS "invoiceNumber"
       FROM public.businesses b
       JOIN public.subscriptions s ON s.business_id = b.id
       LEFT JOIN LATERAL (
         SELECT id, due_date, amount, invoice_number
         FROM public.billing_history
         WHERE subscription_id = s.id
           AND status IN ('pending', 'overdue')
           AND due_date IS NOT NULL
           AND due_date <= NOW() + INTERVAL '7 days'
         ORDER BY due_date
         LIMIT 1
       ) bh ON TRUE
       WHERE b.schema_name ~ '^tenant_[A-Za-z0-9_]{1,56}$'
         AND (
           s.status = 'suspended'
           OR bh.id IS NOT NULL
           OR (s.status NOT IN ('cancelled', 'expired')
               AND s.next_billing_at <= NOW() + INTERVAL '7 days')
         )
         AND EXISTS (
           SELECT 1
           FROM public.business_modules bm
           JOIN public.modules m
             ON m.id = bm.module_id AND m.is_active = TRUE
           JOIN public.business_features bf
             ON bf.business_id = bm.business_id AND bf.is_active = TRUE
           JOIN public.features f
             ON f.id = bf.feature_id
            AND f.module_id = m.id
            AND f.is_active = TRUE
           WHERE bm.business_id = b.id
             AND bm.is_active = TRUE
             AND (
               (m.code = 'inbox' AND f.code = 'inbox.view')
               OR (m.code = 'notifications' AND f.code IN (
                 'notifications.push', 'notifications.email'
               ))
             )
         )
       ORDER BY b.id`
    );

    for (const row of rows) {
      assertTenantSchema(row.schemaName);
      if (row.status === 'suspended') {
        const suspendedKey = `subscription:suspended:${row.subscriptionId}:${
          row.suspendedAt ? new Date(row.suspendedAt).toISOString() : 'current'
        }`;
        await createInboxNotification({
          businessId: row.businessId,
          schemaName: row.schemaName,
          notification: {
            type: 'SUBSCRIPTION_SUSPENDED',
            category: 'ACCOUNT',
            severity: 'CRITICAL',
            audience: { type: 'ROLE' },
            title: 'Suscripción suspendida',
            message: 'La suscripción de esta empresa está suspendida. Revisa la información de tu cuenta.',
            details: { subscriptionId: row.subscriptionId },
            actionUrl: '/account/billing',
            imageUrl: process.env.IDON_SUBSCRIPTION_BANNER_URL || null,
            idempotencyKey: suspendedKey,
          },
        });
        continue;
      }

      const dueDate = row.dueDate || row.nextBillingAt;
      if (!dueDate) continue;
      const dueKey = row.billingId
        ? `subscription:payment-due:${row.billingId}`
        : `subscription:payment-due:${row.subscriptionId}:${new Date(dueDate).toISOString().slice(0, 10)}`;
      await createInboxNotification({
        businessId: row.businessId,
        schemaName: row.schemaName,
        notification: {
          type: 'PAYMENT_DUE',
          category: 'ACCOUNT',
          severity: 'WARNING',
          audience: { type: 'ROLE' },
          title: 'Pago próximo a vencer',
          message: 'Hay un pago de la suscripción que vence dentro de los próximos 7 días.',
          details: {
            dueDate: new Date(dueDate).toISOString(),
            amount: row.amount == null ? null : Number(row.amount),
            invoiceNumber: row.invoiceNumber || null,
          },
          actionUrl: '/account/billing',
          imageUrl: process.env.IDON_SUBSCRIPTION_BANNER_URL || null,
          idempotencyKey: dueKey,
        },
      });
    }
  } catch (error) {
    logger.error({ err: error }, 'Fallo al revisar vencimientos de suscripción');
  } finally {
    subscriptionsRunning = false;
  }
}

export async function pruneReadInboxNotifications() {
  if (retentionRunning) return;
  retentionRunning = true;
  try {
    const { rows: businesses } = await query(
      `SELECT schema_name AS "schemaName"
       FROM public.businesses
       WHERE schema_name ~ '^tenant_[A-Za-z0-9_]{1,56}$'
       ORDER BY schema_name`
    );
    for (const business of businesses) {
      const schema = assertTenantSchema(business.schemaName);
      await query(
        `DELETE FROM ${schema}.notifications n
         WHERE n.created_at < NOW() - INTERVAL '365 days'
           AND NOT EXISTS (
             SELECT 1 FROM ${schema}.notification_recipients r
             WHERE r.notification_id = n.id AND r.is_read = FALSE
           )`
      );
      await query(
        `DELETE FROM ${schema}.system_announcement_reads r
         USING public.system_announcements a
         WHERE r.announcement_id = a.id
           AND a.expires_at IS NOT NULL
           AND a.expires_at < NOW() - INTERVAL '365 days'`
      );
    }
  } catch (error) {
    logger.error({ err: error }, 'Fallo al limpiar notificaciones leídas antiguas');
  } finally {
    retentionRunning = false;
  }
}

export async function pruneExpiredSecurityEvents() {
  try {
    await pruneSecurityEvents();
  } catch (error) {
    logger.error({ err: error }, 'Fallo al aplicar retención de eventos de seguridad');
  }
}

export function startInboxJobs() {
  if (jobsStarted) return;
  jobsStarted = true;
  schedule.scheduleJob('*/15 * * * * *', dispatchInboxOutbox);
  schedule.scheduleJob('0 9 * * *', notifyUpcomingSubscriptionPayments);
  schedule.scheduleJob('0 3 * * 0', pruneReadInboxNotifications);
  schedule.scheduleJob('0 4 * * *', pruneExpiredSecurityEvents);
  logger.info('Inbox jobs started');
}
