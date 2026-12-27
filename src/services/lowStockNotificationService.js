import { getClient } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { getInboxCapabilities } from './inboxAccessService.js';
import { createInboxNotification } from './inboxService.js';

const TENANT_SCHEMA_PATTERN = /^tenant_[A-Za-z0-9_]{1,56}$/;

function assertTenantSchema(schemaName) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema || !TENANT_SCHEMA_PATTERN.test(schemaName)) {
    throw new Error('Invalid tenant schema for low-stock notification');
  }
  return schema;
}

function finiteNonNegative(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a finite non-negative number`);
  }
  return number;
}

export async function createLowStockNotification({
  businessId = null,
  schemaName = null,
  product,
  stockActual,
  stockMinimo,
  client: transactionClient = null,
}) {
  const actual = finiteNonNegative(stockActual, 'stockActual');
  const minimum = finiteNonNegative(stockMinimo, 'stockMinimo');
  const productId = product?.id ?? product?.productId ?? product?.product_id;

  if (productId == null || String(productId).trim() === '') {
    throw new Error('A product id is required for a low-stock notification');
  }

  const isOutOfStock = actual === 0;
  if (!isOutOfStock && (minimum === 0 || actual > minimum)) {
    return { created: false, reason: 'STOCK_ABOVE_MINIMUM' };
  }

  const ownsClient = !transactionClient;
  const client = transactionClient || await getClient();
  try {
    let business;
    if (businessId) {
      const { rows } = await client.query(
        `SELECT id::TEXT AS id, schema_name AS "schemaName"
         FROM public.businesses
         WHERE id = $1::UUID AND is_active = TRUE
           AND ($2::TEXT IS NULL OR schema_name = $2::TEXT)
         LIMIT 1`,
        [businessId, schemaName]
      );
      business = rows[0];
    } else if (schemaName) {
      const { rows } = await client.query(
        `SELECT id::TEXT AS id, schema_name AS "schemaName"
         FROM public.businesses
         WHERE schema_name = $1::TEXT AND is_active = TRUE
         LIMIT 1`,
        [schemaName]
      );
      business = rows[0];
      businessId = business?.id || null;
    } else {
      throw new Error('A businessId or schemaName is required');
    }

    if (!business) throw new Error('Active business not found for low-stock notification');
    const tenantSchema = assertTenantSchema(business.schemaName);

    const dbQuery = client.query.bind(client);
    const inboxCapabilities = await getInboxCapabilities(business.id, dbQuery);
    if (!inboxCapabilities.moduleEnabled || !inboxCapabilities.featureEnabled) {
      return { created: false, reason: 'FEATURE_NOT_ENABLED' };
    }

    if (ownsClient) await client.query('BEGIN');
    const productName = String(product.name || product.productName || product.product_name || `#${productId}`);
    const level = isOutOfStock ? 'out_of_stock' : 'low_stock';
    const type = isOutOfStock ? 'INVENTORY_OUT_OF_STOCK' : 'INVENTORY_LOW_STOCK';
    const title = isOutOfStock ? 'Producto agotado' : 'Stock bajo';
    const message = isOutOfStock
      ? `El producto ${productName} se quedó sin existencias.`
      : `El producto ${productName} llegó a su nivel mínimo de stock.`;
    const day = new Date().toLocaleDateString('en-CA', {
      timeZone: 'America/Guayaquil',
    });

    const result = await createInboxNotification({
      client,
      businessId: business.id,
      schemaName: business.schemaName,
      notification: {
        type,
        category: 'OPERATIONAL',
        severity: isOutOfStock ? 'CRITICAL' : 'WARNING',
        audience: { type: 'ROLE' },
        title,
        message,
        details: {
          productId,
          code: product.code ?? product.sku ?? null,
          stockActual: actual,
          stockMinimo: minimum,
        },
        actionUrl: '/inventory',
        idempotencyKey: `low_stock:${business.id}:${productId}:${level}:${day}`,
      },
    });

    if (ownsClient) await client.query('COMMIT');
    return { ...result, type };
  } catch (error) {
    if (ownsClient) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (ownsClient) client.release();
  }
}
