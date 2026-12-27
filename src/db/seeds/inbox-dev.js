import pool, { query } from '../../config/database.js';
import {
  createInboxNotification,
  publishSystemAnnouncement,
} from '../../services/inboxService.js';

const businessesToSeed = ['PRUEBA FINAL', 'SYSTEM DESIGN'];
const schemaPattern = /^tenant_[A-Za-z0-9_]{1,56}$/;

const notificationExamples = [
  {
    type: 'INVENTORY_LOW_STOCK',
    category: 'OPERATIONAL',
    severity: 'CRITICAL',
    title: 'Producto con stock crítico',
    message: 'El inventario de un producto requiere revisión inmediata.',
  },
  {
    type: 'INVENTORY_OUT_OF_STOCK',
    category: 'OPERATIONAL',
    severity: 'WARNING',
    title: 'Stock bajo',
    message: 'Un producto está cerca de agotarse.',
  },
  {
    type: 'SALE_COMPLETED',
    category: 'OPERATIONAL',
    severity: 'INFO',
    title: 'Actividad de ventas',
    message: 'Se registró una nueva venta en la empresa.',
  },
  {
    type: 'SRI_INVOICE_AUTHORIZED',
    category: 'OPERATIONAL',
    severity: 'SUCCESS',
    title: 'Comprobante autorizado',
    message: 'El SRI autorizó un comprobante electrónico.',
  },
  {
    type: 'SUBSCRIPTION_SUSPENDED',
    category: 'ACCOUNT',
    severity: 'CRITICAL',
    title: 'Suscripción suspendida',
    message: 'Revisa la información de la suscripción de esta empresa.',
    actionUrl: '/account/billing',
  },
  {
    type: 'PAYMENT_DUE',
    category: 'ACCOUNT',
    severity: 'WARNING',
    title: 'Pago próximo a vencer',
    message: 'Hay un pago pendiente de la suscripción.',
    actionUrl: '/account/billing',
  },
  {
    type: 'CUSTOM',
    category: 'ACCOUNT',
    severity: 'INFO',
    title: 'Información de cuenta',
    message: 'Este es un ejemplo informativo relacionado con la cuenta.',
  },
  {
    type: 'PAYMENT_DUE',
    category: 'ACCOUNT',
    severity: 'SUCCESS',
    title: 'Pago registrado',
    message: 'El pago de ejemplo fue registrado correctamente.',
  },
  {
    type: 'CUSTOM',
    category: 'SYSTEM',
    severity: 'CRITICAL',
    title: 'Aviso crítico del sistema',
    message: 'Ejemplo de una alerta crítica de sistema.',
  },
  {
    type: 'SYSTEM_ANNOUNCEMENT',
    category: 'SYSTEM',
    severity: 'WARNING',
    title: 'Mantenimiento programado',
    message: 'Ejemplo de un aviso de mantenimiento de IDON Control.',
  },
  {
    type: 'SYSTEM_ANNOUNCEMENT',
    category: 'SYSTEM',
    severity: 'INFO',
    title: 'Novedad de IDON Control',
    message: 'Ejemplo informativo de novedades de la plataforma.',
  },
  {
    type: 'SYSTEM_ANNOUNCEMENT',
    category: 'SYSTEM',
    severity: 'SUCCESS',
    title: 'Actualización completada',
    message: 'Ejemplo de una actualización completada correctamente.',
  },
];

async function findSeedBusinesses() {
  const resolved = [];
  for (const name of businessesToSeed) {
    const { rows } = await query(
      `SELECT id::TEXT AS id, name, schema_name AS "schemaName"
       FROM public.businesses
       WHERE LOWER(BTRIM(name)) = LOWER($1)
       ORDER BY id`,
      [name]
    );
    if (rows.length !== 1) {
      throw new Error(`Se esperaba una única empresa "${name}", se encontraron ${rows.length}`);
    }
    if (!schemaPattern.test(rows[0].schemaName || '')) {
      throw new Error(`El esquema de "${name}" no es un esquema tenant válido`);
    }
    const { rows: schemaState } = await query(
      `SELECT to_regclass(format('%I.%I', $1, 'notifications')) IS NOT NULL AS has_notifications,
              to_regclass(format('%I.%I', $1, 'notification_outbox')) IS NOT NULL AS has_outbox,
              to_regclass(format('%I.%I', $1, 'notification_preferences')) IS NOT NULL AS has_preferences`,
      [rows[0].schemaName]
    );
    if (!schemaState[0]?.has_notifications || !schemaState[0]?.has_outbox ||
        !schemaState[0]?.has_preferences) {
      throw new Error(`El inbox no está migrado en el esquema de "${name}"`);
    }
    resolved.push(rows[0]);
  }
  return resolved;
}

async function seedInbox() {
  if ((process.env.NODE_ENV || '').toLowerCase() === 'production') {
    throw new Error('El seed del inbox está deshabilitado en producción');
  }
  const { rows } = await query('SELECT current_database() AS name');
  let databaseHost = '';
  try {
    databaseHost = new URL(process.env.DATABASE_URL || '').hostname;
  } catch {
    throw new Error('DATABASE_URL debe identificar una base de desarrollo válida');
  }
  const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(databaseHost);
  if (!isLoopback && !/(dev|development|test|local)/i.test(rows[0]?.name || '')) {
    throw new Error('Use una base local o un nombre de base que indique dev, test o local');
  }

  const businesses = await findSeedBusinesses();
  for (const business of businesses) {
    for (const example of notificationExamples) {
      await createInboxNotification({
        businessId: business.id,
        schemaName: business.schemaName,
        notification: {
          ...example,
          audience: { type: 'TENANT' },
          details: { example: true, businessName: business.name },
          idempotencyKey: `dev-inbox-seed:${business.id}:${example.category}:${example.severity}:${example.type}`,
        },
      });
    }
  }

  await publishSystemAnnouncement({
    title: 'Bienvenido a las notificaciones de IDON Control',
    message: 'Este anuncio global es un registro de ejemplo para desarrollo.',
    details: { example: true },
    severity: 'INFO',
    audience: { scope: 'all' },
    idempotencyKey: 'dev-inbox-seed:global-announcement:v1',
  });

  return businesses.length;
}

try {
  const count = await seedInbox();
  process.stdout.write(`Inbox de desarrollo creado/verificado para ${count} empresas.\n`);
} catch (error) {
  process.stderr.write(`No se pudo ejecutar el seed de inbox: ${error.message}\n`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
