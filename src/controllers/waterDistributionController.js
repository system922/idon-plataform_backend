import { errorResponse, successResponse } from '../utils/response.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { runInTransaction, runInTransactionWithRetry } from '../utils/transaction.js';
import FIFOService from '../services/fifoService.js';
import { changeProductStock } from '../services/inventoryStockService.js';
import {
  createReceivable,
  notifyReceivableCreated,
  registerPayment
} from '../services/receivableService.js';
import {
  getWaterCommercialStatus,
  lockOpenWaterCashSession,
  shouldMarkWaterSaleInventoryProcessed
} from '../services/waterSaleContext.js';
import {
  emitToBranch,
  emitToEmissionPoint
} from '../socket.js';
import crypto from 'node:crypto';
import {
  BONUS_REWARD_QUANTITY,
  getBonusProgress,
  getRedemptionAmounts
} from '../services/waterDistributorBonusService.js';
import { resolveBranchScope } from '../utils/branchScope.js';
import { hasBusinessWideSalesAccess } from '../utils/salesReadScope.js';
import { isTransientConnectionError } from '../utils/databaseRetry.js';

function getContext(req, res) {
  const schema = quoteTenantSchema(req.schemaName);
  if (!schema || !req.businessId) {
    res.status(400).json(errorResponse('Business context required', 400));
    return null;
  }
  return {
    schema,
    schemaName: req.schemaName,
    businessId: req.businessId,
    branchId: parsePositiveInt(req.branchId || req.user?.branchId),
    emissionPointId: Number(req.user?.emissionPointId),
    userId: req.user?.userId
  };
}

async function getReadBranchId(req, context, res) {
  const requestedBranchId = req.query.branch_id;
  if (requestedBranchId === undefined) return context.branchId;
  if (!/^[1-9]\d*$/.test(String(requestedBranchId))) {
    res.status(400).json(errorResponse('Invalid branch_id', 400));
    return false;
  }

  try {
    const scope = await resolveBranchScope(
      context.schemaName,
      req.user,
      requestedBranchId
    );
    return scope.branchId;
  } catch (error) {
    const status = error.status || 400;
    res.status(status).json(errorResponse(error.message, status));
    return false;
  }
}

async function resolveWaterStorageMode(client, context) {
  const { rows: manifestRows } = await client.query(
    `SELECT to_regclass(format('%I.%I', $1::text, 'tenant_provisioning_manifest')) IS NOT NULL AS is_present`,
    [context.schemaName]
  );
  if (manifestRows[0]?.is_present) {
    const { rows } = await client.query(
      `SELECT provisioner_version, modules
       FROM ${context.schema}.tenant_provisioning_manifest
       WHERE singleton = TRUE`
    );
    const manifest = rows[0];
    const hasWaterModule = Array.isArray(manifest?.modules) &&
      manifest.modules.includes('activos_retornables');
    const isLegacyStandalone = manifest?.provisioner_version === 2 && hasWaterModule;
    const isSharedWaterPos = manifest?.provisioner_version === 3 && hasWaterModule;
    if (isLegacyStandalone || isSharedWaterPos) {
      const requiredWaterTables = isLegacyStandalone
        ? [
          'water_containers',
          'water_distribution_settings',
          'water_customer_balances',
          'water_distribution_routes',
          'water_distribution_route_items',
          'water_distribution_route_deliveries',
          'water_distribution_delivery_items',
          'water_distributor_bonus_settings',
          'water_distributor_bonus_ledger',
          'water_sale_counter',
          'water_discounts',
          'water_sales',
          'water_sale_items',
          'water_sale_payments',
          'water_sale_discounts',
          'water_container_movements',
          'product_stock',
          'inventory_movements',
          'fifo_lots',
          'accounts_receivable',
          'receivable_payments'
        ]
        : [
          'branches',
          'emission_points',
          'users',
          'customers',
          'products',
          'categories',
          'warehouses',
          'employees',
          'water_containers',
          'water_distribution_settings',
          'water_customer_balances',
          'water_distribution_routes',
          'water_distribution_route_items',
          'water_distribution_route_deliveries',
          'water_distribution_delivery_items',
          'water_distributor_bonus_settings',
          'water_distributor_bonus_ledger',
          'water_pos_sales',
          'water_container_movements',
          'daily_order_counter',
          'pos_discounts',
          'pos_orders',
          'pos_order_items',
          'pos_payments',
          'pos_order_discounts',
          'cash_register_journals',
          'cash_register_openings',
          'cash_register_sessions',
          'cash_register_closing',
          'cash_register_journal_participants',
          'incomes_extras',
          'expense_categories',
          'expenses',
          'product_stock',
          'inventory_movements',
          'fifo_lots',
          'accounts_receivable',
          'receivable_payments',
          'audit_logs'
        ];
      const { rows: waterRows } = await client.query(
        `SELECT to_regclass(format('%I.%I', $1::text, table_name)) IS NOT NULL AS is_present
         FROM unnest($2::text[]) AS requested(table_name)`,
        [context.schemaName, requiredWaterTables]
      );
      if (waterRows.length !== requiredWaterTables.length ||
          waterRows.some(row => !row.is_present)) {
        throw createHttpError('Water tenant is missing required structures', 409);
      }
      if (isSharedWaterPos) {
        const { rows: posRows } = await client.query(
          `SELECT
             to_regprocedure(format('%I.%I()', $1::text, 'get_next_order_number')) IS NOT NULL AS has_order_counter,
             to_regtype(format('%I.%I', $1::text, 'order_status')) IS NOT NULL AS has_order_status,
             to_regtype(format('%I.%I', $1::text, 'payment_status')) IS NOT NULL AS has_payment_status`,
          [context.schemaName]
        );
        if (!posRows[0]?.has_order_counter ||
            !posRows[0]?.has_order_status ||
            !posRows[0]?.has_payment_status) {
          throw createHttpError('Shared Water POS tenant is missing required POS types or functions', 409);
        }
        return 'shared_pos';
      }
      return 'standalone';
    }
    throw createHttpError('Water storage manifest is incompatible with this controller', 409);
  }

  const legacyTables = [
    'water_distribution_settings',
    'water_customer_balances',
    'water_distribution_routes',
    'water_distribution_route_items',
    'water_distribution_route_deliveries',
    'water_distribution_delivery_items',
    'water_distributor_bonus_settings',
    'water_distributor_bonus_ledger',
    'water_pos_sales',
    'water_container_movements',
    'water_containers',
    'pos_orders',
    'pos_order_items',
    'pos_payments',
    'pos_order_discounts',
    'pos_discounts',
    'daily_order_counter',
    'cash_register_sessions',
    'accounts_receivable',
    'receivable_payments',
    'product_stock',
    'inventory_movements',
    'fifo_lots'
  ];
  const { rows: legacyRows } = await client.query(
    `SELECT table_name,
            to_regclass(format('%I.%I', $1::text, table_name)) IS NOT NULL AS is_present
     FROM unnest($2::text[]) AS requested(table_name)`,
    [context.schemaName, legacyTables]
  );
  if (legacyRows.length === legacyTables.length && legacyRows.every(row => row.is_present)) {
    return 'legacy_pos';
  }
  throw createHttpError(
    'Tenant Water schema is neither a supported legacy POS schema nor a supported provisioned Water POS schema',
    409
  );
}

function parsePositiveInt(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseNonNegativeInt(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseUuid(value) {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null;
}

function parseDateKey(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    ? value
    : false;
}

function parseMoney(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function getProductTaxRate(product) {
  if (typeof product?.is_taxable === 'boolean') {
    return product.is_taxable ? 15 : 0;
  }
  const rate = Number(product?.is_taxable);
  return Number.isFinite(rate) ? rate : 0;
}

function getProductTaxAmount(product, price = Number(product?.selling_price) || 0) {
  const taxRate = getProductTaxRate(product);
  const sellingPrice = Number(price) || 0;
  if (taxRate <= 0) return 0;

  const storedTax = Number(product?.tax_rate) || 0;
  const validRates = [0, 5, 8, 12, 15];
  const taxAmount = storedTax > 0 && !validRates.includes(storedTax)
    ? storedTax
    : sellingPrice * (taxRate / 100);
  return Number((sellingPrice + taxAmount).toFixed(2)) - sellingPrice;
}

function getContainerGuarantee(container) {
  return Number(container?.guarantee_price || 0);
}

function createHttpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export function emitWaterChange(context, entity, action, details = {}) {
  const eventId = crypto.randomUUID();
  const payload = { eventId, entity, action, branchId: context.branchId, ...details };
  emitToBranch(context.businessId, context.branchId, 'data_changed', payload);
  if (context.emissionPointId) {
    emitToEmissionPoint(
      context.businessId,
      context.emissionPointId,
      'data_changed',
      payload
    );
  }
}

async function validateContainer(client, schema, containerId) {
  const { rows } = await client.query(
    `SELECT id, name, sku, guarantee_price, product_id, active
     FROM ${schema}.water_containers
     WHERE id = $1
     LIMIT 1`,
    [containerId]
  );
  return rows[0] || null;
}

async function validateProduct(client, schema, productId) {
  const { rows } = await client.query(
    `SELECT id, name, description, selling_price, code, sku, tax_rate, is_taxable, category_id
     FROM ${schema}.products
     WHERE id = $1
       AND is_active = TRUE
     LIMIT 1`,
    [productId]
  );
  return rows[0] || null;
}

async function validateCustomer(client, schema, customerId) {
  const { rows } = await client.query(
    `SELECT id, name, document_number
     FROM ${schema}.customers
     WHERE id = $1
       AND is_active = TRUE
     LIMIT 1`,
    [customerId]
  );
  return rows[0] || null;
}

async function validateRouteWarehouse(client, context, warehouseId) {
  const parsedWarehouseId = parsePositiveInt(warehouseId);
  if (!parsedWarehouseId) {
    throw createHttpError('Select an active branch warehouse of type SUCURSAL', 400);
  }

  const { rows } = await client.query(
    `SELECT id
     FROM ${context.schema}.warehouses
     WHERE id = $1
       AND type = 'SUCURSAL'
       AND branch_id = $2
       AND active = TRUE
     FOR SHARE`,
    [parsedWarehouseId, context.branchId]
  );
  if (rows.length !== 1) {
    throw createHttpError('Select an active SUCURSAL warehouse assigned to this branch', 400);
  }
}

async function changeProductStockAtWarehouse(
  client,
  context,
  productId,
  delta,
  warehouseId,
  description,
  allowInactiveProduct = false,
  movementReference = null
) {
  const parsedWarehouseId = parsePositiveInt(warehouseId);
  if (!parsedWarehouseId) {
    throw createHttpError('An active branch warehouse is required for product stock movements', 400);
  }

  const { rows: productRows } = await client.query(
    `SELECT id
     FROM ${context.schema}.products
     WHERE id = $1${allowInactiveProduct ? '' : ' AND is_active = TRUE'}`,
    [productId]
  );
  if (!productRows[0]) {
    throw createHttpError('The liquid product is unavailable', 400);
  }

  const warehouseResult = await client.query(
    `SELECT id
     FROM ${context.schema}.warehouses
     WHERE id = $1
       AND type IN ('SUCURSAL', 'ADICIONAL')
       AND branch_id = $2
       AND active = TRUE
     FOR SHARE`,
    [parsedWarehouseId, context.branchId]
  );
  if (warehouseResult.rows.length !== 1) {
    throw createHttpError('Select an active warehouse assigned to this branch', 400);
  }
  const stock = await changeProductStock(client, {
    schema: context.schemaName,
    productId,
    warehouseId: parsedWarehouseId,
    branchId: context.branchId,
    delta
  });
  const fifoService = new FIFOService(context.schemaName, client);
  await fifoService.registerAdjustment(
    productId,
    parsedWarehouseId,
    delta,
    stock.unitCost,
    movementReference?.id || description,
    description,
    delta < 0 ? 'adjustment_out' : 'return',
    movementReference?.type || 'water_distribution'
  );
}

async function changeLinkedProductStock(
  client,
  context,
  containerId,
  delta,
  warehouseId,
  movementReference = null
) {
  const { rows: containerRows } = await client.query(
    `SELECT product_id
     FROM ${context.schema}.water_containers
     WHERE id = $1
     FOR UPDATE`,
    [containerId]
  );
  const productId = containerRows[0]?.product_id;
  if (!productId) {
    throw createHttpError('Associate a product with this container before changing stock', 400);
  }

  return changeProductStockAtWarehouse(
    client,
    context,
    productId,
    delta,
    warehouseId,
    'Movimiento de producto asociado a distribución de agua',
    false,
    movementReference
  );
}

async function changeDistributorBalance(client, context, customerId, containerId, delta) {
  const { rows } = await client.query(
    `SELECT quantity
     FROM ${context.schema}.water_customer_balances
     WHERE customer_id = $1 AND container_id = $2
     FOR UPDATE`,
    [customerId, containerId]
  );
  const current = Number(rows[0]?.quantity) || 0;
  if (current + delta < 0) {
    throw createHttpError('Insufficient container balance for this distributor', 400);
  }
  await client.query(
    `INSERT INTO ${context.schema}.water_customer_balances
       (customer_id, container_id, quantity, guarantee_balance, updated_at)
     VALUES ($1, $2, $3, 0, NOW())
     ON CONFLICT (customer_id, container_id)
     DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW()`,
    [customerId, containerId, current + delta]
  );
}

async function getContainerProduct(client, schema, containerId) {
  const { rows } = await client.query(
    `SELECT wc.product_id, p.name, p.code, p.sku, p.selling_price
     FROM ${schema}.water_containers wc
     LEFT JOIN ${schema}.products p
       ON p.id = wc.product_id AND p.is_active = TRUE
     WHERE wc.id = $1
     LIMIT 1`,
    [containerId]
  );
  return rows[0] || null;
}

async function setContainerMovementPrice(client, schema, containerId, movementId, quantity) {
  const product = await getContainerProduct(client, schema, containerId);
  const unitPrice = Number(product?.selling_price);
  if (!product?.product_id || !Number.isFinite(unitPrice) || unitPrice <= 0) {
    throw createHttpError(
      'Associate an active product with a price to this container before charging it',
      400
    );
  }

  const amount = unitPrice * quantity;
  await client.query(
    `UPDATE ${schema}.water_container_movements
     SET unit_price = $1, total_amount = $2
     WHERE id = $3`,
    [unitPrice, amount, movementId]
  );
  return { product, unitPrice, amount };
}

async function createWriteoffReceivable(client, context, {
  customerId,
  containerId,
  movementId,
  quantity,
  movementType,
  reason,
  observation
}) {
  const { product, unitPrice, amount } = await setContainerMovementPrice(
    client,
    context.schema,
    containerId,
    movementId,
    quantity
  );
  const customer = await validateCustomer(client, context.schema, customerId);
  if (!customer) throw createHttpError('Distributor not found', 404);
  await createReceivable({
    schemaName: context.schemaName,
    businessId: context.businessId,
    branchId: context.branchId,
    emissionPointId: context.emissionPointId,
    customerId,
    customerName: customer.name,
    amount,
    dueDate: null,
    sourceType: `water_container_${movementType}`,
    sourceId: movementId,
    orderNumber: `W-${movementId}`,
    description: `Cargo por envase ${movementType}: ${product.name} x${quantity}`,
    notes: [reason, observation].filter(Boolean).join(' - ') || null,
    client
  });
  return { unitPrice, amount };
}

async function getRouteChargeableContainerItems(client, schema, routeId, forUpdate = false) {
  const { rows: movements } = await client.query(
    `SELECT m.id AS movement_id, m.container_id, m.quantity, m.unit_price, m.total_amount,
            m.movement_type,
            wc.name AS container_name, wc.product_id,
            p.name AS product_name, p.description AS product_description,
            p.code AS product_code, p.sku AS product_sku, p.category_id,
            p.tax_rate, p.is_taxable
     FROM ${schema}.water_container_movements m
     JOIN ${schema}.water_containers wc ON wc.id = m.container_id
     LEFT JOIN ${schema}.products p ON p.id = wc.product_id
     WHERE m.route_id = $1
       AND m.movement_type IN ('sold', 'lost', 'broken', 'decommissioned')
     ORDER BY m.created_at, m.id
     ${forUpdate ? 'FOR UPDATE OF m' : ''}`,
    [routeId]
  );
  if (movements.length === 0) return [];

  const { rows: receivables } = await client.query(
    `SELECT id, source_id, amount, paid_amount, balance, order_number
     FROM ${schema}.accounts_receivable
     WHERE source_type IN (
         'water_container_sold', 'water_container_lost',
         'water_container_broken', 'water_container_decommissioned'
       )
       AND source_id = ANY($1::uuid[])
     ORDER BY id
     ${forUpdate ? 'FOR UPDATE' : ''}`,
    [movements.map(item => item.movement_id)]
  );
  const receivablesByMovement = new Map(
    receivables.map(receivable => [String(receivable.source_id), receivable])
  );

  const groupedItems = new Map();
  for (const movement of movements) {
    const quantity = Number(movement.quantity) || 0;
    const receivable = receivablesByMovement.get(String(movement.movement_id));
    const balance = receivable
      ? Math.max(0, Number(receivable.balance ?? (
        Number(receivable.amount) - Number(receivable.paid_amount)
      )) || 0)
      : Math.max(0, Number(movement.total_amount) ||
        (Number(movement.unit_price) || 0) * quantity);
    if (!quantity || !movement.product_id || balance <= 0) continue;

    const unitPrice = Math.round((balance / quantity) * 100) / 100;
    const productForTax = { ...movement, selling_price: unitPrice };
    const taxRate = getProductTaxRate(productForTax);
    const taxAmount = Math.round(
      getProductTaxAmount(productForTax) * quantity * 100
    ) / 100;
    const key = [
      movement.product_id,
      movement.container_id,
      taxRate,
      unitPrice,
      movement.product_code || movement.product_sku || ''
    ].join(':');
    let item = groupedItems.get(key);
    if (!item) {
      item = {
        product_id: movement.product_id,
        category_id: movement.category_id,
        product_name: movement.container_name || movement.product_name || movement.product_description,
        product_code: movement.product_code || movement.product_sku || '',
        container_id: movement.container_id,
        container_name: movement.container_name,
        movement_ids: [],
        receivables: [],
        receivable_balance: 0,
        receivable_amount: 0,
        receivable_paid_amount: 0,
        quantity: 0,
        unit_price: 0,
        tax_rate: taxRate,
        subtotal: 0,
        tax_amount: 0,
        total: 0,
        is_container_sale: true
      };
      groupedItems.set(key, item);
    }

    item.movement_ids.push(movement.movement_id);
    item.quantity += quantity;
    item.subtotal += balance;
    item.tax_amount += taxAmount;
    item.total += balance + taxAmount;
    if (receivable) {
      item.receivables.push({
        receivable_id: receivable.id,
        receivable_balance: balance,
        receivable_amount: Number(receivable.amount) || 0,
        receivable_paid_amount: Number(receivable.paid_amount) || 0
      });
      item.receivable_balance += balance;
      item.receivable_amount += Number(receivable.amount) || 0;
      item.receivable_paid_amount += Number(receivable.paid_amount) || 0;
    }
  }

  return [...groupedItems.values()].map(item => ({
    ...item,
    unit_price: Number((item.subtotal / item.quantity).toFixed(2)),
    subtotal: Number(item.subtotal.toFixed(2)),
    tax_amount: Number(item.tax_amount.toFixed(2)),
    total: Number(item.total.toFixed(2))
  }));
}

async function applyRouteContainerReceivablePayments(
  client,
  context,
  receivables,
  payments,
  amountLimit,
  orderNumber,
  idempotencyKeyPrefix = 'water-payment'
) {
  const receivableIds = receivables.map(receivable => receivable.receivable_id);
  if (receivableIds.length > 0) {
    await client.query(
      `UPDATE ${context.schema}.accounts_receivable
       SET order_number = $1,
           notes = CASE
             WHEN COALESCE(notes, '') = '' THEN $2
             ELSE notes || E'\\n' || $2
           END,
           updated_at = NOW()
       WHERE id = ANY($3::int[])`,
      [
        orderNumber,
        `Cargo de envase asociado a la orden Water POS ${orderNumber}`,
        receivableIds
      ]
    );
  }

  const paymentBalances = payments.map(payment => ({
    ...payment,
    remaining: Number(payment.amount) || 0
  }));
  let remainingLimit = Number(amountLimit) || 0;
  let appliedAmount = 0;
  let outstandingBalance = 0;

  for (const receivable of receivables) {
    const balance = Math.max(0, Number(receivable.receivable_balance) || 0);
    let remainingReceivable = Math.min(balance, remainingLimit);
    const amountApplied = remainingReceivable;

    for (const payment of paymentBalances) {
      if (remainingReceivable <= 0) break;
      const allocation = Math.min(payment.remaining, remainingReceivable);
      if (allocation <= 0) continue;
      const paymentHash = crypto.createHash('sha256').update(JSON.stringify({
        receivableId: receivable.receivable_id,
        amount: allocation,
        method: payment.method,
        reference: payment.reference_number || null,
        orderNumber
      })).digest('hex').slice(0, 32);
      await registerPayment({
        schemaName: context.schemaName,
        businessId: context.businessId,
        branchId: context.branchId,
        emissionPointId: context.emissionPointId,
        userId: context.userId,
        receivableId: receivable.receivable_id,
        amount: allocation,
        method: payment.method,
        reference: payment.reference_number || null,
        idempotencyKey: `${idempotencyKeyPrefix}:${paymentHash}`,
        notes: `Cobro en Water POS, orden ${orderNumber}`,
        client
      });
      payment.remaining -= allocation;
      remainingReceivable -= allocation;
      remainingLimit -= allocation;
      appliedAmount += allocation;
    }

    outstandingBalance += Math.max(0, balance - amountApplied);
  }

  return {
    balanceBefore: receivables.reduce(
      (sum, receivable) => sum + Math.max(0, Number(receivable.receivable_balance) || 0),
      0
    ),
    balanceAfter: outstandingBalance,
    appliedAmount
  };
}

export async function getSettings(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  if (await getReadBranchId(req, context, res) === false) return;

  try {
    const rows = await runInTransaction(async client => {
      const settings = await client.query(
        `SELECT default_product_id, default_container_id
         FROM ${context.schema}.water_distribution_settings
         WHERE id = 1
         LIMIT 1`
      );
      return settings.rows;
    });
    res.json(successResponse(rows[0] || {
      default_product_id: null,
      default_container_id: null
    }, 'Water distribution settings loaded'));
  } catch (error) {
    next(error);
  }
}

export async function getRouteOptions(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  if (await getReadBranchId(req, context, res) === false) return;

  try {
    const data = await runInTransaction(async client => {
      const { rows: customers } = await client.query(
        `SELECT id, name, document_number
         FROM ${context.schema}.customers
         WHERE is_active = TRUE
         ORDER BY name
         LIMIT 100`
      );
      const { rows: products } = await client.query(
        `SELECT id, name, description, selling_price, code, sku,
                tax_rate, is_taxable, category_id, is_active
         FROM ${context.schema}.products
         WHERE is_active = TRUE
         ORDER BY name`
      );
      const { rows: settings } = await client.query(
        `SELECT default_product_id, default_container_id
         FROM ${context.schema}.water_distribution_settings
         WHERE id = 1
         LIMIT 1`
      );

      return {
        customers,
        products,
        settings: settings[0] || {
          default_product_id: null,
          default_container_id: null
        }
      };
    });
    res.json(successResponse(data, 'Water route options loaded'));
  } catch (error) {
    next(error);
  }
}

export async function updateSettings(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const hasProduct = Object.prototype.hasOwnProperty.call(req.body, 'defaultProductId');
  const hasContainer = Object.prototype.hasOwnProperty.call(req.body, 'defaultContainerId');
  const productId = req.body.defaultProductId === null
    ? null
    : parseUuid(req.body.defaultProductId);
  const containerId = req.body.defaultContainerId === null
    ? null
    : parsePositiveInt(req.body.defaultContainerId);

  if (
    (hasProduct && req.body.defaultProductId !== null && !productId) ||
    (hasContainer && req.body.defaultContainerId !== null && !containerId)
  ) {
    return res.status(400).json(errorResponse('Invalid default product or container', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      if (productId) {
        const product = await validateProduct(client, context.schema, productId);
        if (!product) return { invalidProduct: true };
      }
      if (containerId) {
        const container = await validateContainer(client, context.schema, containerId);
        if (!container || !container.active) return { invalidContainer: true };
      }

      const { rows } = await client.query(
        `INSERT INTO ${context.schema}.water_distribution_settings
           (id, default_product_id, default_container_id, updated_at)
         VALUES (1, $1, $2, NOW())
         ON CONFLICT (id) DO UPDATE
         SET default_product_id =
               CASE WHEN $3 THEN $1 ELSE ${context.schema}.water_distribution_settings.default_product_id END,
             default_container_id =
               CASE WHEN $4 THEN $2 ELSE ${context.schema}.water_distribution_settings.default_container_id END,
             updated_at = NOW()
         RETURNING default_product_id, default_container_id`,
        [productId, containerId, hasProduct, hasContainer]
      );
      return { settings: rows[0] };
    });

    if (result.invalidProduct) {
      return res.status(400).json(errorResponse('Invalid default product', 400));
    }
    if (result.invalidContainer) {
      return res.status(400).json(errorResponse('Invalid default container', 400));
    }
    res.json(successResponse(result.settings, 'Water distribution settings updated'));
  } catch (error) {
    next(error);
  }
}

export async function listContainers(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;
  const readContext = { ...context, branchId };
  const warehouseId = req.query.warehouseId
    ? parsePositiveInt(req.query.warehouseId)
    : null;
  if (req.query.warehouseId && !warehouseId) {
    return res.status(400).json(errorResponse('Invalid warehouse id', 400));
  }

  try {
    const rows = await runInTransaction(async client => {
      if (warehouseId) {
        await validateRouteWarehouse(client, readContext, warehouseId);
      }
      const result = await client.query(
        `SELECT wc.id, wc.name, wc.sku, wc.guarantee_price, wc.product_id, wc.active,
                p.name AS product_name, p.selling_price AS product_price,
                p.code AS product_code, p.sku AS product_sku,
                p.tax_rate AS product_tax_rate, p.is_taxable AS product_is_taxable,
                p.category_id AS product_category_id,
                CASE WHEN $1::integer IS NULL THEN COALESCE((
                    SELECT SUM(ps.quantity)
                    FROM ${context.schema}.product_stock ps
                    JOIN ${context.schema}.warehouses w ON w.id = ps.warehouse_id
                    WHERE ps.product_id = wc.product_id
                      AND w.active = TRUE
                      AND w.type IN ('SUCURSAL', 'ADICIONAL')
                      AND ($2::int IS NULL OR w.branch_id IS NULL OR w.branch_id = $2)
                  ), 0)
                  ELSE COALESCE((
                    SELECT ps.quantity
                    FROM ${context.schema}.product_stock ps
                    WHERE ps.product_id = wc.product_id
                      AND ps.warehouse_id = $1
                  ), 0)
                END AS stock_quantity
         FROM ${context.schema}.water_containers wc
         LEFT JOIN ${context.schema}.products p ON p.id = wc.product_id
         ORDER BY wc.name`
        , [warehouseId, branchId]
      );
      return result.rows;
    });
    res.json(successResponse(rows, 'Water containers listed'));
  } catch (error) {
    next(error);
  }
}

export async function listRouteWarehouses(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;

  try {
    const rows = await runInTransaction(async client => {
      const typeFilter = req.query.scope === 'routes'
        ? `type = 'SUCURSAL'`
        : `type IN ('SUCURSAL', 'ADICIONAL')`;
      const { rows: warehouses } = await client.query(
        `SELECT id, name, code, type, branch_id
         FROM ${context.schema}.warehouses
         WHERE active = TRUE AND branch_id = $1
           AND ${typeFilter}
         ORDER BY CASE WHEN type = 'SUCURSAL' THEN 0 ELSE 1 END, name`,
        [branchId]
      );
      return warehouses;
    });
    res.json(successResponse(rows, 'Active branch warehouses listed'));
  } catch (error) {
    next(error);
  }
}

export async function getOrCreateContainerForProduct(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const productId = parseUuid(req.body.productId);
  if (!productId) {
    return res.status(400).json(errorResponse('Valid product id is required', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [productId]);

      const product = await validateProduct(client, context.schema, productId);
      if (!product) throw createHttpError('Active product not found', 404);

      let { rows } = await client.query(
        `SELECT wc.id, wc.name, wc.sku, wc.guarantee_price, wc.product_id, wc.active,
                p.name AS product_name, p.selling_price AS product_price,
                p.code AS product_code, p.sku AS product_sku,
                p.tax_rate AS product_tax_rate, p.is_taxable AS product_is_taxable,
                p.category_id AS product_category_id,
                COALESCE((
                  SELECT SUM(ps.quantity)
                  FROM ${context.schema}.product_stock ps
                  JOIN ${context.schema}.warehouses w ON w.id = ps.warehouse_id
                  WHERE ps.product_id = wc.product_id
                    AND w.active = TRUE
                    AND w.type IN ('SUCURSAL', 'ADICIONAL')
                    AND (w.branch_id IS NULL OR w.branch_id = $2)
                ), 0) AS stock_quantity
         FROM ${context.schema}.water_containers wc
         JOIN ${context.schema}.products p ON p.id = wc.product_id
         WHERE wc.product_id = $1
         ORDER BY wc.active DESC, wc.id
         LIMIT 1
         FOR UPDATE OF wc`,
        [productId, context.branchId]
      );

      if (rows[0] && !rows[0].active) {
        throw createHttpError('This product is linked to an inactive container; activate it in the container catalog first', 409);
      }

      if (rows.length === 0) {
        const { rows: createdRows } = await client.query(
          `INSERT INTO ${context.schema}.water_containers
             (name, sku, guarantee_price, product_id, active)
           VALUES ($1, $2, 0, $3, TRUE)
           RETURNING id, name, sku, guarantee_price, product_id, active`,
          [
            product.name || product.description || product.sku || 'Envase',
            `ENV-${product.id}`,
            productId
          ]
        );
        const created = createdRows[0];
        const refreshed = await client.query(
          `SELECT wc.id, wc.name, wc.sku, wc.guarantee_price, wc.product_id, wc.active,
                  p.name AS product_name, p.selling_price AS product_price,
                  p.code AS product_code, p.sku AS product_sku,
                  p.tax_rate AS product_tax_rate, p.is_taxable AS product_is_taxable,
                  p.category_id AS product_category_id,
                  COALESCE((
                    SELECT SUM(ps.quantity)
                    FROM ${context.schema}.product_stock ps
                    JOIN ${context.schema}.warehouses w ON w.id = ps.warehouse_id
                    WHERE ps.product_id = wc.product_id
                      AND w.active = TRUE
                      AND w.type IN ('SUCURSAL', 'ADICIONAL')
                      AND (w.branch_id IS NULL OR w.branch_id = $2)
                  ), 0) AS stock_quantity
           FROM ${context.schema}.water_containers wc
           JOIN ${context.schema}.products p ON p.id = wc.product_id
           WHERE wc.id = $1`,
          [created.id, context.branchId]
        );
        rows = refreshed.rows;
        return { container: rows[0], created: true };
      }

      return { container: rows[0], created: false };
    });

    res.status(result.created ? 201 : 200).json(
      successResponse(result, 'Container product selected')
    );
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    if (error.code === '23505') {
      return res.status(409).json(errorResponse('A container is already configured for this product', 409));
    }
    next(error);
  }
}

export async function getOverview(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const businessWide = hasBusinessWideSalesAccess(req.user);
  const branchId = req.query.branch_id === 'all' && businessWide
    ? null
    : await getReadBranchId(req, context, res);
  if (branchId === false) return;

  try {
    const from = parseDateKey(req.query.from);
    const to = parseDateKey(req.query.to);
    if (
      from === false ||
      to === false ||
      (from && to && from > to) ||
      Boolean(from) !== Boolean(to)
    ) {
      return res.status(400).json(errorResponse('Invalid movement date range', 400));
    }
    const distributorId = req.query.distributor_id == null ||
      req.query.distributor_id === '' ||
      req.query.distributor_id === 'all'
      ? null
      : parseUuid(req.query.distributor_id);
    if (req.query.distributor_id != null &&
        req.query.distributor_id !== '' &&
        req.query.distributor_id !== 'all' &&
        !distributorId) {
      return res.status(400).json(errorResponse('Invalid distributor_id', 400));
    }

    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Guayaquil',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
    const movementFrom = from || today;
    const movementTo = to || today;

    const data = await runInTransaction(async client => {
      const { rows: branches } = await client.query(
        `SELECT id, code, name
         FROM ${context.schema}.branches
         WHERE active = TRUE
           AND ($1::boolean OR id = $2::int)
         ORDER BY name, id`,
        [businessWide, context.branchId]
      );
      const { rows: distributors } = await client.query(
        `SELECT DISTINCT c.id, c.name
         FROM ${context.schema}.water_distribution_routes r
         JOIN ${context.schema}.customers c ON c.id = r.customer_id
         WHERE ($1::int IS NULL OR r.branch_id = $1)
           AND c.is_active = TRUE
         ORDER BY c.name, c.id`,
        [branchId]
      );
      if (distributorId &&
          !distributors.some(distributor =>
            String(distributor.id).toLowerCase() === distributorId.toLowerCase()
          )) {
        return { invalidDistributor: true };
      }

      const { rows: containers } = await client.query(
        `SELECT wc.id, wc.name, wc.sku,
                COALESCE((
                  SELECT SUM(ps.quantity)
                  FROM ${context.schema}.product_stock ps
                  JOIN ${context.schema}.warehouses w ON w.id = ps.warehouse_id
                  WHERE ps.product_id = wc.product_id
                    AND w.active = TRUE
                    AND w.type IN ('SUCURSAL', 'ADICIONAL')
                    AND (w.branch_id IS NULL OR w.branch_id = $2)
                ), 0)::int AS available_quantity,
                COALESCE(balance.assigned_quantity, 0)::int AS assigned_quantity,
                COALESCE(movement.sold_quantity, 0)::int AS sold_quantity,
                COALESCE(movement.lost_quantity, 0)::int AS lost_quantity,
                COALESCE(movement.broken_quantity, 0)::int AS broken_quantity,
                COALESCE(movement.decommissioned_quantity, 0)::int AS decommissioned_quantity
         FROM ${context.schema}.water_containers wc
         LEFT JOIN ${context.schema}.products p ON p.id = wc.product_id
         LEFT JOIN (
           SELECT container_id, SUM(quantity)::int AS assigned_quantity
           FROM ${context.schema}.water_customer_balances balance
           WHERE ($1::int IS NULL OR EXISTS (
             SELECT 1
             FROM ${context.schema}.water_distribution_routes distributor_route
             WHERE distributor_route.customer_id = balance.customer_id
               AND distributor_route.branch_id = $1
           ))
             AND ($3::uuid IS NULL OR balance.customer_id = $3)
           GROUP BY container_id
         ) balance ON balance.container_id = wc.id
         LEFT JOIN (
           SELECT container_id,
             SUM(quantity) FILTER (WHERE movement_type = 'sold')::int AS sold_quantity,
             SUM(quantity) FILTER (WHERE movement_type = 'lost')::int AS lost_quantity,
             SUM(quantity) FILTER (WHERE movement_type = 'broken')::int AS broken_quantity,
             SUM(quantity) FILTER (WHERE movement_type = 'decommissioned')::int AS decommissioned_quantity
           FROM ${context.schema}.water_container_movements
           WHERE ($1::int IS NULL OR branch_id = $1)
             AND ($3::uuid IS NULL OR customer_id = $3)
           GROUP BY container_id
         ) movement ON movement.container_id = wc.id
         ORDER BY wc.name`,
        [branchId, branchId, distributorId]
      );
      const { rows: routeCounts } = await client.query(
        `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open_routes
         FROM ${context.schema}.water_distribution_routes
        WHERE ($1::int IS NULL OR branch_id = $1)
          AND ($2::uuid IS NULL OR customer_id = $2)`,
        [branchId, distributorId]
      );
      const { rows: movementData } = await client.query(
        `SELECT r.route_date::text AS date,
                COALESCE(SUM(i.quantity_sent), 0)::int AS sent,
                COALESCE(SUM(i.quantity_returned), 0)::int AS returned,
                COALESCE(SUM(i.quantity_sold), 0)::int AS sold,
                COALESCE(SUM(i.quantity_lost), 0)::int AS lost,
                COALESCE(SUM(i.quantity_broken), 0)::int AS broken,
                COALESCE(SUM(i.quantity_decommissioned), 0)::int AS decommissioned
         FROM ${context.schema}.water_distribution_routes r
         LEFT JOIN ${context.schema}.water_distribution_route_items i
           ON i.route_id = r.id
         WHERE ($1::int IS NULL OR r.branch_id = $1)
           AND r.route_date BETWEEN $2::date AND $3::date
           AND ($4::uuid IS NULL OR r.customer_id = $4)
         GROUP BY r.route_date
         ORDER BY r.route_date`,
        [branchId, movementFrom, movementTo, distributorId]
      );
      return {
        containers,
        openRoutes: routeCounts[0]?.open_routes || 0,
        movementData,
        filters: {
          sucursales: branches,
          distribuidores: distributors,
          aplicados: {
            sucursal_id: branchId,
            distribuidor_id: distributorId,
            fecha_desde: movementFrom,
            fecha_hasta: movementTo
          }
        }
      };
    });
    if (data.invalidDistributor) {
      return res.status(404).json(
        errorResponse('Distributor not found for the selected branch', 404)
      );
    }
    res.json(successResponse(data, 'Water distribution overview loaded'));
  } catch (error) {
    next(error);
  }
}

export async function listRoutes(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;

  try {
    const rows = await runInTransaction(async client => {
      const storageMode = await resolveWaterStorageMode(client, context);
      const salesTable = storageMode === 'standalone' ? 'water_sales' : 'water_pos_sales';
      const { rows: routes } = await client.query(
        `SELECT r.id, r.customer_id, c.name AS customer_name, r.status,
                r.route_date, r.opened_at, r.settled_at, r.notes,
                COALESCE((
                  SELECT SUM(i.quantity_sent)::int
                  FROM ${context.schema}.water_distribution_route_items i
                  WHERE i.route_id = r.id
                ), 0) AS quantity_sent,
                COALESCE((
                  SELECT SUM(i.quantity_returned)::int
                  FROM ${context.schema}.water_distribution_route_items i
                  WHERE i.route_id = r.id
                ), 0) AS quantity_returned,
                COALESCE((
                  SELECT SUM(i.quantity_sold)::int
                  FROM ${context.schema}.water_distribution_route_items i
                  WHERE i.route_id = r.id
                ), 0) AS quantity_sold,
                COALESCE((
                  SELECT SUM(i.quantity_loaned)::int
                  FROM ${context.schema}.water_distribution_route_items i
                  WHERE i.route_id = r.id
                ), 0) AS quantity_loaned,
                COALESCE((
                  SELECT SUM(i.quantity_lost + i.quantity_broken + i.quantity_decommissioned)::int
                  FROM ${context.schema}.water_distribution_route_items i
                  WHERE i.route_id = r.id
                ), 0) AS quantity_written_off,
                COALESCE((
                  SELECT COUNT(*)::int
                  FROM ${context.schema}.water_distribution_route_deliveries d
                  WHERE d.route_id = r.id
                ), 0) AS delivery_count,
                COALESCE((
                  SELECT SUM(i.liquid_quantity - i.liquid_quantity_returned)::int
                  FROM ${context.schema}.water_distribution_route_deliveries d
                  JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
                  WHERE d.route_id = r.id AND i.liquid_quantity > 0
                ), 0) AS liquid_quantity,
                COALESCE((
                  SELECT SUM((i.unit_price + i.unit_tax_amount) *
                             (i.liquid_quantity - i.liquid_quantity_returned))
                  FROM ${context.schema}.water_distribution_route_deliveries d
                  JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
                  WHERE d.route_id = r.id AND i.liquid_quantity > 0
                ), 0) AS liquid_total,
                COALESCE((
                  SELECT json_agg(json_build_object(
                    'containerId', liquid.container_id,
                    'containerName', liquid.container_name,
                    'productId', liquid.product_id,
                    'productName', liquid.product_name,
                    'quantityLiquidSent', liquid.quantity_sent,
                    'quantityLiquidReturned', liquid.quantity_returned,
                    'quantityLiquidPending', liquid.quantity_pending
                  ) ORDER BY liquid.container_name, liquid.product_name)
                  FROM LATERAL (
                    SELECT i.container_id,
                           MIN(i.container_name) AS container_name,
                           i.product_id,
                           MIN(i.product_name) AS product_name,
                           SUM(i.liquid_quantity)::int AS quantity_sent,
                           SUM(i.liquid_quantity_returned)::int AS quantity_returned,
                           SUM(i.liquid_quantity - i.liquid_quantity_returned)::int AS quantity_pending
                    FROM ${context.schema}.water_distribution_route_deliveries d
                    JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
                    WHERE d.route_id = r.id AND i.liquid_quantity > 0
                    GROUP BY i.container_id, i.product_id
                  ) liquid
                ), '[]'::json) AS liquid_items,
                EXISTS (
                  SELECT 1 FROM ${context.schema}.${salesTable} s WHERE s.route_id = r.id
                ) AS has_sale,
                COALESCE((
                  SELECT json_agg(json_build_object(
                    'id', i.id,
                    'containerId', i.container_id,
                    'containerName', wc.name,
                    'quantitySent', i.quantity_sent,
                    'quantityReturned', i.quantity_returned,
                    'quantitySold', i.quantity_sold,
                    'quantityLoaned', i.quantity_loaned,
                    'quantityLost', i.quantity_lost,
                    'quantityBroken', i.quantity_broken,
                    'quantityDecommissioned', i.quantity_decommissioned
                  ) ORDER BY wc.name)
                  FROM ${context.schema}.water_distribution_route_items i
                  JOIN ${context.schema}.water_containers wc ON wc.id = i.container_id
                  WHERE i.route_id = r.id
                ), '[]'::json) AS items
         FROM ${context.schema}.water_distribution_routes r
         JOIN ${context.schema}.customers c ON c.id = r.customer_id
         WHERE r.branch_id = $1
         ORDER BY r.route_date DESC, r.opened_at DESC
         LIMIT 100`,
        [branchId]
      );
      return routes;
    });
    res.json(successResponse(rows, 'Water routes listed'));
  } catch (error) {
    next(error);
  }
}

async function loadRouteDeliveries(client, schema, routeId) {
  const { rows } = await client.query(
    `SELECT d.id, d.delivery_type AS "deliveryType", d.created_at AS "createdAt",
            d.notes, w.name AS "warehouseName",
            COALESCE(
              json_agg(json_build_object(
                'id', i.id,
                'productId', i.product_id,
                'containerId', i.container_id,
                'productName', i.product_name,
                'liquidQuantity', i.liquid_quantity,
                'liquidQuantityReturned', i.liquid_quantity_returned,
                'liquidQuantityToCollect', i.liquid_quantity - i.liquid_quantity_returned,
                'containerName', i.container_name,
                'containerIssued', i.container_issued,
                'containerReturned', i.container_returned,
                'unitPrice', i.unit_price,
                'taxRate', i.tax_rate,
                'unitTaxAmount', i.unit_tax_amount,
                'lineTotal', i.line_total
              ) ORDER BY i.created_at, i.id)
                FILTER (WHERE i.id IS NOT NULL),
              '[]'::json
            ) AS items
     FROM ${schema}.water_distribution_route_deliveries d
     LEFT JOIN ${schema}.warehouses w ON w.id = d.warehouse_id
     LEFT JOIN ${schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
     WHERE d.route_id = $1
     GROUP BY d.id, w.name
     ORDER BY d.created_at, d.id`,
    [routeId]
  );
  return rows;
}

function getDeliveryMovementSpecs(delivery) {
  const quantity = delivery.delivery_type === 'return'
    ? Number(delivery.container_returned)
    : Number(delivery.liquid_quantity);
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    throw createHttpError('Delivery quantity cannot be edited safely', 409);
  }
  if (delivery.delivery_type === 'full') {
    if (Number(delivery.container_issued) !== quantity) {
      throw createHttpError('Delivery container quantity is inconsistent', 409);
    }
    return [{ movementType: 'dispatch', quantity }];
  }
  if (delivery.delivery_type === 'refill') {
    return [
      { movementType: 'return', quantity },
      { movementType: 'dispatch', quantity }
    ];
  }
  if (delivery.delivery_type === 'return') {
    return [{ movementType: 'return', quantity }];
  }
  throw createHttpError('Unsupported delivery type', 409);
}

async function ensureRouteDeliveryMovementsLinked(client, schema, routeId) {
  const { rows: deliveries } = await client.query(
    `SELECT d.id, d.route_id, d.warehouse_id, d.delivery_type, d.created_at,
            i.container_id, i.liquid_quantity, i.container_issued, i.container_returned
     FROM ${schema}.water_distribution_route_deliveries d
     JOIN ${schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
     WHERE d.route_id = $1
     ORDER BY d.created_at, d.id
     FOR UPDATE OF d, i`,
    [routeId]
  );
  for (const delivery of deliveries) {
    const specs = getDeliveryMovementSpecs(delivery);
    const linked = await client.query(
      `SELECT id, movement_type, quantity
       FROM ${schema}.water_container_movements
       WHERE delivery_id = $1
       FOR UPDATE`,
      [delivery.id]
    );
    const movements = linked.rows.slice();

    for (const spec of specs) {
      let candidates = movements.filter(row => row.movement_type === spec.movementType);
      if (candidates.length === 0) {
        const { rows } = await client.query(
          `SELECT id, movement_type, quantity
           FROM ${schema}.water_container_movements
           WHERE route_id = $1
             AND delivery_id IS NULL
             AND warehouse_id = $2
             AND container_id = $3
             AND movement_type = $4
             AND quantity = $5
             AND created_at = $6
             AND created_at < COALESCE(
               (SELECT settled_at
                FROM ${schema}.water_distribution_routes
                WHERE id = $1),
               'infinity'::timestamptz
             )
           FOR UPDATE`,
          [
            delivery.route_id,
            delivery.warehouse_id,
            delivery.container_id,
            spec.movementType,
            spec.quantity,
            delivery.created_at
          ]
        );
        if (rows.length === 1) {
          await client.query(
            `UPDATE ${schema}.water_container_movements
             SET delivery_id = $1
             WHERE id = $2`,
            [delivery.id, rows[0].id]
          );
          movements.push(rows[0]);
          candidates = [rows[0]];
        }
      }

      if (candidates.length !== 1 || Number(candidates[0].quantity) !== spec.quantity) {
        throw createHttpError(
          'Delivery inventory movements are incomplete; this delivery cannot be edited safely',
          409
        );
      }
    }

    if (movements.length !== specs.length) {
      throw createHttpError(
        'Delivery inventory movements are inconsistent; this delivery cannot be edited safely',
        409
      );
    }
  }
}

async function rebuildRouteContainerItems(client, schema, routeId) {
  await client.query(
    `DELETE FROM ${schema}.water_distribution_route_items r
     WHERE r.route_id = $1
       AND NOT EXISTS (
         SELECT 1
         FROM ${schema}.water_distribution_route_deliveries d
         JOIN ${schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
         WHERE d.route_id = r.route_id
           AND i.container_id = r.container_id
           AND i.container_issued > 0
       )`,
    [routeId]
  );
  await client.query(
    `INSERT INTO ${schema}.water_distribution_route_items
       (route_id, container_id, quantity_sent, quantity_returned,
        quantity_sold, quantity_loaned, quantity_lost, quantity_broken,
        quantity_decommissioned)
     SELECT d.route_id, i.container_id, SUM(i.container_issued)::int,
            LEAST(SUM(i.container_issued), SUM(i.container_returned))::int,
            0, 0, 0, 0, 0
     FROM ${schema}.water_distribution_route_deliveries d
     JOIN ${schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
     WHERE d.route_id = $1
     GROUP BY d.route_id, i.container_id
     HAVING SUM(i.container_issued) > 0
     ON CONFLICT (route_id, container_id) DO UPDATE
     SET quantity_sent = EXCLUDED.quantity_sent,
         quantity_returned = EXCLUDED.quantity_returned,
         quantity_sold = 0,
         quantity_loaned = 0,
         quantity_lost = 0,
         quantity_broken = 0,
         quantity_decommissioned = 0`,
    [routeId]
  );
}

async function reopenSettledRouteForEdit(client, context, route) {
  if (!route.settled_at) {
    throw createHttpError('The settled route is missing its settlement timestamp', 409);
  }

  const { rows: redemptions } = await client.query(
    `SELECT id
     FROM ${context.schema}.water_distributor_bonus_ledger
     WHERE customer_id = $1
       AND entry_type = 'redemption'
       AND created_at > $2
     LIMIT 1
     FOR UPDATE`,
    [route.customer_id, route.settled_at]
  );
  if (redemptions.length > 0) {
    throw createHttpError(
      'This route cannot be reopened because the distributor has already redeemed a bonus after settlement',
      409
    );
  }

  const { rows: liquidReturns } = await client.query(
    `SELECT i.id
     FROM ${context.schema}.water_distribution_route_deliveries d
     JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
     WHERE d.route_id = $1
       AND i.liquid_quantity_returned > 0
     FOR UPDATE OF i`,
    [route.id]
  );
  if (liquidReturns.length > 0) {
    await client.query(
      `UPDATE ${context.schema}.water_distribution_delivery_items i
       SET liquid_quantity_returned = 0,
           liquid_return_warehouse_id = NULL
       FROM ${context.schema}.water_distribution_route_deliveries d
       WHERE d.id = i.delivery_id
         AND d.route_id = $1
         AND i.liquid_quantity_returned > 0`,
      [route.id]
    );
  }

  const { rows: routeItems } = await client.query(
    `SELECT r.container_id, r.quantity_returned, r.quantity_sold,
            r.quantity_lost, r.quantity_broken, r.quantity_decommissioned,
            LEAST(
              r.quantity_sent,
              COALESCE(delivered.quantity_returned, 0)
            )::int AS delivered_returns
     FROM ${context.schema}.water_distribution_route_items r
     LEFT JOIN (
       SELECT d.route_id, i.container_id,
              SUM(i.container_returned)::int AS quantity_returned
       FROM ${context.schema}.water_distribution_route_deliveries d
       JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
       WHERE d.route_id = $1
       GROUP BY d.route_id, i.container_id
     ) delivered
       ON delivered.route_id = r.route_id
      AND delivered.container_id = r.container_id
     WHERE r.route_id = $1
     FOR UPDATE OF r`,
    [route.id]
  );
  for (const item of routeItems) {
    const settlementReturns = Number(item.quantity_returned) - Number(item.delivered_returns);
    if (settlementReturns < 0) {
      throw createHttpError('Route container settlement data is inconsistent', 409);
    }
    const balanceRestoration = settlementReturns +
      Number(item.quantity_sold) +
      Number(item.quantity_lost) +
      Number(item.quantity_broken) +
      Number(item.quantity_decommissioned);
    if (balanceRestoration > 0) {
      await changeDistributorBalance(
        client,
        context,
        route.customer_id,
        item.container_id,
        balanceRestoration
      );
    }
  }

  await client.query(
    `DELETE FROM ${context.schema}.water_container_movements
     WHERE route_id = $1
       AND delivery_id IS NULL
       AND sale_id IS NULL
       AND movement_type IN ('return', 'sold', 'lost', 'broken', 'decommissioned')`,
    [route.id]
  );
  await client.query(
    `DELETE FROM ${context.schema}.water_distributor_bonus_ledger
     WHERE route_id = $1 AND entry_type = 'accrual'`,
    [route.id]
  );
  await client.query(
    `UPDATE ${context.schema}.water_distribution_routes
     SET status = 'open', settled_at = NULL
     WHERE id = $1`,
    [route.id]
  );
}

export async function listRouteDeliveries(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;

  const routeId = parseUuid(req.params.routeId);
  if (!routeId) return res.status(400).json(errorResponse('Invalid route ID', 400));

  try {
    const result = await runInTransaction(async client => {
      const { rows: routeRows } = await client.query(
        `SELECT r.id, c.name AS customer_name, r.route_date
         FROM ${context.schema}.water_distribution_routes r
         JOIN ${context.schema}.customers c ON c.id = r.customer_id
         WHERE r.id = $1 AND r.branch_id = $2`,
        [routeId, branchId]
      );
      if (!routeRows[0]) throw createHttpError('Route not found', 404);
      const deliveries = await loadRouteDeliveries(client, context.schema, routeId);
      return { route: routeRows[0], deliveries };
    });

    res.json(successResponse(result, 'Route deliveries loaded'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function getRouteDetails(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;

  const routeId = parseUuid(req.params.routeId);
  if (!routeId) return res.status(400).json(errorResponse('Invalid route ID', 400));

  try {
    const result = await runInTransaction(async client => {
      const storageMode = await resolveWaterStorageMode(client, context);
      const standalone = storageMode === 'standalone';
      const { rows: routeRows } = await client.query(
        `SELECT r.id, r.route_date, r.status, r.opened_at, r.settled_at, r.notes,
                c.name AS customer_name, c.document_number AS customer_document_number
         FROM ${context.schema}.water_distribution_routes r
         JOIN ${context.schema}.customers c ON c.id = r.customer_id
         WHERE r.id = $1 AND r.branch_id = $2`,
        [routeId, branchId]
      );
      if (!routeRows[0]) throw createHttpError('Route not found', 404);
      if (routeRows[0].status !== 'settled') {
        throw createHttpError('Full route details are available after settlement', 409);
      }

      const deliveries = await loadRouteDeliveries(client, context.schema, routeId);
      const { rows: containers } = await client.query(
        `SELECT wc.name AS "containerName",
                i.quantity_sent AS "quantitySent",
                i.quantity_returned AS "quantityReturned",
                i.quantity_sold AS "quantitySold",
                i.quantity_loaned AS "quantityLoaned",
                i.quantity_lost AS "quantityLost",
                i.quantity_broken AS "quantityBroken",
                i.quantity_decommissioned AS "quantityDecommissioned"
         FROM ${context.schema}.water_distribution_route_items i
         JOIN ${context.schema}.water_containers wc ON wc.id = i.container_id
         WHERE i.route_id = $1
         ORDER BY wc.name`,
        [routeId]
      );

      const { rows: sales } = await client.query(
        standalone
          ? `SELECT s.id AS "saleId", s.status AS "saleStatus",
                    s.total AS "saleTotal", s.created_at AS "saleCreatedAt",
                    s.id AS "orderId", s.order_number AS "orderNumber",
                    s.status AS "orderStatus", s.subtotal,
                    s.tax_amount AS "taxAmount", s.discount_amount AS "discountAmount",
                    s.total, s.created_at AS "orderCreatedAt"
             FROM ${context.schema}.water_sales s
             WHERE s.route_id = $1
             LIMIT 1`
          : `SELECT s.id AS "saleId", s.status AS "saleStatus",
                    s.total AS "saleTotal", s.created_at AS "saleCreatedAt",
                    o.id AS "orderId", o.order_number AS "orderNumber",
                    o.status AS "orderStatus", o.subtotal,
                    o.tax_amount AS "taxAmount", o.discount_amount AS "discountAmount",
                    o.total, o.created_at AS "orderCreatedAt"
             FROM ${context.schema}.water_pos_sales s
             LEFT JOIN ${context.schema}.pos_orders o ON o.id = s.order_id
             WHERE s.route_id = $1
             LIMIT 1`,
        [routeId]
      );
      const sale = sales[0] || null;
      let charge = null;
      let invoice = null;

      if (sale?.orderId) {
        const orderItemsTable = standalone ? 'water_sale_items' : 'pos_order_items';
        const paymentsTable = standalone ? 'water_sale_payments' : 'pos_payments';
        const discountsTable = standalone ? 'water_sale_discounts' : 'pos_order_discounts';
        const saleForeignKey = standalone ? 'sale_id' : 'order_id';
        const taxColumn = standalone ? 'tax_amount' : 'iva_amount';
        const receivableSourceType = standalone ? 'water_sale' : 'water_pos_sale';
        const { rows: invoiceTableRows } = standalone
          ? { rows: [{ is_present: false }] }
          : await client.query(
            `SELECT to_regclass(format('%I.%I', $1::text, 'einvoices')) IS NOT NULL AS is_present`,
            [context.schemaName]
          );
        const invoiceLookup = invoiceTableRows[0]?.is_present
          ? client.query(
            `SELECT id, invoice_number AS "invoiceNumber", access_key AS "accessKey",
                    auth_number AS "authorizationNumber", status, sri_message AS "sriMessage",
                    customer_name AS "customerName", customer_ruc AS "customerDocument",
                    subtotal, iva_amount AS "taxAmount", discount_amount AS "discountAmount",
                    total, items, emission_date AS "emissionDate", auth_date AS "authorizationDate"
             FROM ${context.schema}.einvoices
             WHERE order_id = $1
             ORDER BY created_at DESC
             LIMIT 1`,
            [sale.orderId]
          )
          : Promise.resolve({ rows: [] });
        const [
          { rows: orderItems },
          { rows: payments },
          { rows: discounts },
          { rows: receivables },
          { rows: invoices }
        ] = await Promise.all([
          client.query(
            `SELECT product_name AS "productName", code, quantity,
                    unit_price AS "unitPrice", tax_rate AS "taxRate",
                    ${taxColumn} AS "taxAmount", line_total AS "lineTotal", notes
             FROM ${context.schema}.${orderItemsTable}
             WHERE ${saleForeignKey} = $1
             ORDER BY created_at, id`,
            [sale.orderId]
          ),
          client.query(
            `SELECT payment_method AS method, amount, reference_number AS reference,
                    status, paid_at AS "paidAt"
             FROM ${context.schema}.${paymentsTable}
             WHERE ${saleForeignKey} = $1
             ORDER BY created_at, id`,
            [sale.orderId]
          ),
          client.query(
            `SELECT discount_name AS name, discount_type AS type, amount, coupon_code AS code
             FROM ${context.schema}.${discountsTable}
             WHERE ${saleForeignKey} = $1
             ORDER BY created_at, id`,
            [sale.orderId]
          ),
          client.query(
            `SELECT id, amount, paid_amount AS "paidAmount", balance, status,
                    due_date AS "dueDate"
             FROM ${context.schema}.accounts_receivable
             WHERE source_type = $2 AND source_id = $1
             ORDER BY created_at DESC
             LIMIT 1`,
            [sale.saleId, receivableSourceType]
          ),
          invoiceLookup
        ]);
        charge = {
          ...sale,
          items: orderItems,
          payments,
          discounts,
          receivable: receivables[0] || null
        };
        invoice = invoices[0] || null;
      }

      return { route: routeRows[0], deliveries, containers, charge, invoice };
    });

    res.json(successResponse(result, 'Full route detail loaded'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function createRoute(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const customerId = parseUuid(req.body.customerId);
  const warehouseId = parsePositiveInt(req.body.warehouseId);
  const containerId = parsePositiveInt(req.body.containerId);
  const quantity = parsePositiveInt(req.body.quantity);
  const mode = req.body.mode;
  const productId = req.body.productId ? parseUuid(req.body.productId) : null;
  const hasUnitPrice = Object.prototype.hasOwnProperty.call(req.body, 'unitPrice');
  const requestedUnitPrice = hasUnitPrice ? parseMoney(req.body.unitPrice) : null;
  const notes = typeof req.body.notes === 'string' ? req.body.notes.trim() : null;
  const idempotencyKey = typeof req.body.idempotencyKey === 'string'
    ? req.body.idempotencyKey.trim()
    : '';
  if (!customerId || !warehouseId || !containerId || !quantity ||
      !['full', 'refill', 'return'].includes(mode) ||
      ((mode === 'full' || mode === 'refill') && !productId) ||
      (hasUnitPrice && requestedUnitPrice === null) ||
      !idempotencyKey || idempotencyKey.length > 100 || !context.branchId) {
    return res.status(400).json(errorResponse(
      'Distributor, warehouse, container, quantity, delivery type and idempotency key are required',
      400
    ));
  }

  try {
    const result = await runInTransaction(async client => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext($1))`,
        [`water-route:${context.branchId}:${customerId}`]
      );
      const { rows: previousDelivery } = await client.query(
        `SELECT r.id, r.customer_id, r.branch_id, r.status, r.route_date, r.opened_at
         FROM ${context.schema}.water_distribution_route_deliveries d
         JOIN ${context.schema}.water_distribution_routes r ON r.id = d.route_id
         WHERE d.idempotency_key = $1`,
        [idempotencyKey]
      );
      if (previousDelivery[0]) {
        if (String(previousDelivery[0].customer_id) !== String(customerId) ||
            Number(previousDelivery[0].branch_id) !== Number(context.branchId)) {
          throw createHttpError('Idempotency key was already used for another route', 409);
        }
        return { ...previousDelivery[0], idempotent: true };
      }

      await validateRouteWarehouse(client, context, warehouseId);

      const customer = await validateCustomer(client, context.schema, customerId);
      if (!customer) throw createHttpError('Distributor not found', 404);

      const { rows: existingRoutes } = await client.query(
        `SELECT id, customer_id, status, route_date, opened_at
         FROM ${context.schema}.water_distribution_routes
         WHERE customer_id = $1 AND branch_id = $2
           AND route_date = (NOW() AT TIME ZONE 'America/Guayaquil')::date
         ORDER BY opened_at DESC
         LIMIT 1
         FOR UPDATE`,
        [customerId, context.branchId]
      );
      let route = existingRoutes[0];
      if (route && route.status !== 'open') {
        throw createHttpError('This distributor already has a closed route for today', 409);
      }
      if (!route) {
        const { rows: routeRows } = await client.query(
          `INSERT INTO ${context.schema}.water_distribution_routes
             (customer_id, branch_id, route_date, status, opened_by, notes)
           VALUES ($1, $2, (NOW() AT TIME ZONE 'America/Guayaquil')::date, 'open', $3, $4)
           RETURNING id, customer_id, status, route_date, opened_at`,
          [customerId, context.branchId, context.userId || null, notes]
        );
        route = routeRows[0];
      }

      const container = await validateContainer(client, context.schema, containerId);
      if (!container || !container.active) throw createHttpError('Container not found', 404);
      const product = mode === 'return'
        ? null
        : await validateProduct(client, context.schema, productId);
      if (mode !== 'return' && !product) {
        throw createHttpError('Active liquid product not found', 404);
      }

      const { rows: deliveryRows } = await client.query(
        `INSERT INTO ${context.schema}.water_distribution_route_deliveries
           (route_id, warehouse_id, delivery_type, idempotency_key, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [route.id, warehouseId, mode, idempotencyKey, notes, context.userId || null]
      );
      const deliveryId = deliveryRows[0].id;
      const issued = mode === 'full' ? quantity : 0;
      const returned = mode === 'return' ? quantity : 0;

      if (mode === 'full') {
        await changeDistributorBalance(client, context, customerId, containerId, quantity);
        await client.query(
          `INSERT INTO ${context.schema}.water_container_movements
             (route_id, delivery_id, warehouse_id, customer_id, container_id, movement_type,
              quantity, created_by, branch_id, observation)
           VALUES ($1, $2, $3, $4, $5, 'dispatch', $6, $7, $8, $9)`,
          [route.id, deliveryId, warehouseId, customerId, containerId, quantity, context.userId || null, context.branchId, notes]
        );
      } else if (mode === 'refill') {
        await changeDistributorBalance(client, context, customerId, containerId, -quantity);
        await client.query(
          `INSERT INTO ${context.schema}.water_container_movements
             (route_id, delivery_id, warehouse_id, customer_id, container_id, movement_type,
              quantity, created_by, branch_id, observation)
           VALUES ($1, $2, $3, $4, $5, 'return', $6, $7, $8, $9)`,
          [route.id, deliveryId, warehouseId, customerId, containerId, quantity, context.userId || null, context.branchId, notes]
        );
        await changeDistributorBalance(client, context, customerId, containerId, quantity);
        await client.query(
          `INSERT INTO ${context.schema}.water_container_movements
             (route_id, delivery_id, warehouse_id, customer_id, container_id, movement_type,
              quantity, created_by, branch_id, observation)
           VALUES ($1, $2, $3, $4, $5, 'dispatch', $6, $7, $8, $9)`,
          [route.id, deliveryId, warehouseId, customerId, containerId, quantity, context.userId || null, context.branchId, notes]
        );
      } else {
        await changeDistributorBalance(client, context, customerId, containerId, -quantity);
        await client.query(
          `INSERT INTO ${context.schema}.water_container_movements
             (route_id, delivery_id, warehouse_id, customer_id, container_id, movement_type,
              quantity, created_by, branch_id, observation)
           VALUES ($1, $2, $3, $4, $5, 'return', $6, $7, $8, $9)`,
          [route.id, deliveryId, warehouseId, customerId, containerId, quantity, context.userId || null, context.branchId, notes]
        );
      }

      const unitPrice = product
        ? requestedUnitPrice ?? (Number(product.selling_price) || 0)
        : 0;
      if (product && unitPrice <= 0) {
        throw createHttpError('The liquid unit price must be greater than zero', 400);
      }
      const taxRate = product ? getProductTaxRate(product) : 0;
      const unitTaxAmount = product ? getProductTaxAmount(product, unitPrice) : 0;
      const liquidQuantity = mode === 'return' ? 0 : quantity;
      const lineTotal = Number(((unitPrice + unitTaxAmount) * liquidQuantity).toFixed(2));
      const { rows: deliveryItemRows } = await client.query(
        `INSERT INTO ${context.schema}.water_distribution_delivery_items
           (delivery_id, product_id, product_name, product_code, container_id, container_name,
            liquid_quantity, container_issued, container_returned,
            unit_price, tax_rate, unit_tax_amount, line_total)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         RETURNING id`,
        [
          deliveryId,
          product?.id || null,
          product?.name || product?.description || null,
          product?.code || product?.sku || null,
          containerId,
          container.name,
          liquidQuantity,
          issued,
          returned,
          unitPrice,
          taxRate,
          unitTaxAmount,
          lineTotal
        ]
      );
      if (liquidQuantity > 0) {
        if (!product || !deliveryItemRows[0]?.id) {
          throw createHttpError('Route delivery item could not be saved', 500);
        }
      }
      if (mode === 'return') {
        await client.query(
          `UPDATE ${context.schema}.water_distribution_route_items
           SET quantity_returned = quantity_returned + LEAST(
             $3,
             quantity_sent - quantity_returned - quantity_sold
               - quantity_loaned - quantity_lost - quantity_broken - quantity_decommissioned
           )
           WHERE route_id = $1 AND container_id = $2`,
          [route.id, containerId, returned]
        );
      } else if (mode === 'full') {
        await client.query(
          `INSERT INTO ${context.schema}.water_distribution_route_items
             (route_id, container_id, quantity_sent, quantity_returned)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (route_id, container_id) DO UPDATE
           SET quantity_sent = ${context.schema}.water_distribution_route_items.quantity_sent + EXCLUDED.quantity_sent,
               quantity_returned = ${context.schema}.water_distribution_route_items.quantity_returned + EXCLUDED.quantity_returned`,
          [route.id, containerId, issued, returned]
        );
      }

      return { ...route, customer_name: customer.name, deliveryId, liquidQuantity, lineTotal, idempotent: false };
    });
    emitWaterChange(context, 'water_routes', result.idempotent ? 'already_created' : 'created', {
      routeId: result.route?.id
    });
    res.status(result.idempotent ? 200 : 201).json(
      successResponse(result, result.idempotent ? 'Delivery already registered' : 'Route delivery registered')
    );
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function updateRouteDelivery(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const routeId = parseUuid(req.params.routeId);
  const deliveryId = parseUuid(req.params.deliveryId);
  const quantity = parsePositiveInt(req.body.quantity);
  const hasUnitPrice = Object.prototype.hasOwnProperty.call(req.body, 'unitPrice');
  const requestedUnitPrice = hasUnitPrice ? parseMoney(req.body.unitPrice) : null;
  if (!routeId || !deliveryId || !quantity || quantity > 9999 ||
      (hasUnitPrice && (requestedUnitPrice === null || requestedUnitPrice <= 0))) {
    return res.status(400).json(errorResponse('Valid delivery quantity and price are required', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      const { rows: routeRows } = await client.query(
        `SELECT id, customer_id, status, settled_at
         FROM ${context.schema}.water_distribution_routes
         WHERE id = $1 AND branch_id = $2
         FOR UPDATE`,
        [routeId, context.branchId]
      );
      const route = routeRows[0];
      if (!route) throw createHttpError('Route not found', 404);
      if (!['open', 'settled'].includes(route.status)) {
        throw createHttpError('Only open or settled routes can be edited', 409);
      }

      const storageMode = await resolveWaterStorageMode(client, context);
      const salesTable = storageMode === 'standalone' ? 'water_sales' : 'water_pos_sales';
      const { rows: existingSales } = await client.query(
        `SELECT id
         FROM ${context.schema}.${salesTable}
         WHERE route_id = $1
         LIMIT 1
         FOR UPDATE`,
        [routeId]
      );
      if (existingSales.length > 0) {
        throw createHttpError('A collected route cannot be edited', 409);
      }

      await ensureRouteDeliveryMovementsLinked(client, context.schema, routeId);
      const { rows: deliveryRows } = await client.query(
        `SELECT d.id, d.warehouse_id, d.delivery_type, d.created_at,
                i.id AS item_id, i.product_id, i.container_id,
                i.liquid_quantity, i.liquid_quantity_returned,
                i.container_issued, i.container_returned,
                i.unit_price, i.tax_rate, i.unit_tax_amount,
                i.liquid_return_warehouse_id
         FROM ${context.schema}.water_distribution_route_deliveries d
         JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
         WHERE d.id = $1 AND d.route_id = $2
         FOR UPDATE OF d, i`,
        [deliveryId, routeId]
      );
      if (deliveryRows.length !== 1) {
        throw createHttpError('This delivery cannot be edited because it has no single editable item', 409);
      }
      const delivery = deliveryRows[0];
      if (route.status === 'settled') {
        await reopenSettledRouteForEdit(client, context, route);
      }

      const quantityBefore = delivery.delivery_type === 'return'
        ? Number(delivery.container_returned)
        : Number(delivery.liquid_quantity);
      if (!Number.isSafeInteger(quantityBefore) || quantityBefore <= 0) {
        throw createHttpError('Delivery quantity cannot be edited safely', 409);
      }
      const quantityDelta = quantity - quantityBefore;

      if (delivery.delivery_type !== 'return' &&
          hasUnitPrice &&
          requestedUnitPrice !== Number(delivery.unit_price)) {
        const product = await validateProduct(client, context.schema, delivery.product_id);
        if (!product) throw createHttpError('The delivery product is no longer active', 409);
        delivery.unit_price = requestedUnitPrice;
        delivery.tax_rate = getProductTaxRate(product);
        delivery.unit_tax_amount = getProductTaxAmount(product, requestedUnitPrice);
      } else if (delivery.delivery_type === 'return' && hasUnitPrice) {
        throw createHttpError('A container return does not have a liquid price', 400);
      }

      if (quantityDelta !== 0 &&
          ['full', 'refill'].includes(delivery.delivery_type)) {
        await validateRouteWarehouse(client, context, delivery.warehouse_id);
      }

      let balanceDelta = 0;
      if (delivery.delivery_type === 'full') balanceDelta = quantityDelta;
      if (delivery.delivery_type === 'return') balanceDelta = -quantityDelta;
      if (balanceDelta !== 0) {
        await changeDistributorBalance(
          client,
          context,
          route.customer_id,
          delivery.container_id,
          balanceDelta
        );
      }

      const movementSpecs = getDeliveryMovementSpecs(delivery);
      for (const spec of movementSpecs) {
        const { rows } = await client.query(
          `UPDATE ${context.schema}.water_container_movements
           SET quantity = $1
           WHERE delivery_id = $2 AND movement_type = $3
           RETURNING id`,
          [quantity, deliveryId, spec.movementType]
        );
        if (rows.length !== 1) {
          throw createHttpError('Delivery inventory movements could not be updated safely', 409);
        }
      }

      if (delivery.delivery_type === 'return') {
        await client.query(
          `UPDATE ${context.schema}.water_distribution_delivery_items
           SET container_returned = $1
           WHERE id = $2`,
          [quantity, delivery.item_id]
        );
      } else {
        const liquidQuantity = quantity;
        const unitPrice = Number(delivery.unit_price);
        const unitTaxAmount = Number(delivery.unit_tax_amount);
        const lineTotal = Number(((unitPrice + unitTaxAmount) * liquidQuantity).toFixed(2));
        await client.query(
          `UPDATE ${context.schema}.water_distribution_delivery_items
           SET liquid_quantity = $1,
               container_issued = CASE WHEN $2::TEXT = 'full' THEN $1 ELSE container_issued END,
               unit_price = $3,
               tax_rate = $4,
               unit_tax_amount = $5,
               line_total = $6
           WHERE id = $7`,
          [
            liquidQuantity,
            delivery.delivery_type,
            unitPrice,
            delivery.tax_rate,
            unitTaxAmount,
            lineTotal,
            delivery.item_id
          ]
        );
      }

      await rebuildRouteContainerItems(client, context.schema, routeId);
      return {
        routeId,
        deliveryId,
        reopened: route.status === 'settled'
      };
    });

    emitWaterChange(context, 'water_routes', 'delivery_updated', result);
    res.json(successResponse(
      result,
      result.reopened
        ? 'Delivery updated; route reopened and must be settled again'
        : 'Delivery updated'
    ));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function createContainer(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const sku = typeof req.body.sku === 'string' ? req.body.sku.trim() : '';
  const guaranteePrice = parseMoney(req.body.guaranteePrice);
  const productId = req.body.productId ? parseUuid(req.body.productId) : null;

  if (!name || !sku || guaranteePrice === null || !productId) {
    return res.status(400).json(errorResponse('Valid name, SKU, guarantee price and associated product are required', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      if (productId && !await validateProduct(client, context.schema, productId)) {
        throw createHttpError('Associated product not found or inactive', 400);
      }
      const result = await client.query(
        `INSERT INTO ${context.schema}.water_containers
           (name, sku, guarantee_price, product_id, active)
         VALUES ($1, $2, $3, $4, TRUE)
         RETURNING id, name, sku, guarantee_price, product_id, active`,
        [name, sku, guaranteePrice, productId]
      );
      return result.rows[0];
    });
    res.status(201).json(successResponse(result, 'Water container created'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    if (error.code === '23505') {
      return res.status(409).json(errorResponse('A container with this SKU already exists', 409));
    }
    next(error);
  }
}

export async function updateContainer(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const containerId = parsePositiveInt(req.params.id);
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const sku = typeof req.body.sku === 'string' ? req.body.sku.trim() : '';
  const guaranteePrice = parseMoney(req.body.guaranteePrice);
  const active = typeof req.body.active === 'boolean' ? req.body.active : undefined;
  const productId = req.body.productId === null || req.body.productId === ''
    ? null
    : parseUuid(req.body.productId);

  if (!containerId || !name || !sku || guaranteePrice === null || !productId) {
    return res.status(400).json(errorResponse('Valid container data and associated product are required', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      if (productId && !await validateProduct(client, context.schema, productId)) {
        return { invalidProduct: true };
      }
      const { rows } = await client.query(
        `UPDATE ${context.schema}.water_containers
         SET name = $1,
             sku = $2,
             guarantee_price = $3,
             product_id = $4,
             active = COALESCE($5, active),
             updated_at = NOW()
         WHERE id = $6
         RETURNING id, name, sku, guarantee_price, product_id, active`,
        [name, sku, guaranteePrice, productId, active ?? null, containerId]
      );
      return rows[0] ? { container: rows[0] } : null;
    });

    if (result?.invalidProduct) {
      return res.status(400).json(errorResponse('Associated product not found or inactive', 400));
    }
    if (!result?.container) {
      return res.status(404).json(errorResponse('Container not found', 404));
    }
    res.json(successResponse(result.container, 'Water container updated'));
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json(errorResponse('A container with this SKU already exists', 409));
    }
    next(error);
  }
}

export async function deactivateContainer(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const containerId = parsePositiveInt(req.params.id);
  if (!containerId) {
    return res.status(400).json(errorResponse('Valid container id is required', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      const { rows } = await client.query(
        `UPDATE ${context.schema}.water_containers
         SET active = FALSE, updated_at = NOW()
         WHERE id = $1
         RETURNING id`,
        [containerId]
      );
      return rows[0] || null;
    });
    if (!result) return res.status(404).json(errorResponse('Container not found', 404));
    res.json(successResponse(result, 'Water container deactivated'));
  } catch (error) {
    next(error);
  }
}

export async function listBalances(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;

  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const customerId = req.query.customerId ? parseUuid(req.query.customerId) : null;
  const containerId = req.query.containerId ? parsePositiveInt(req.query.containerId) : null;

  if (
    (req.query.customerId && !customerId) ||
    (req.query.containerId && !containerId)
  ) {
    return res.status(400).json(errorResponse('Invalid balance filters', 400));
  }

  try {
    const rows = await runInTransaction(async client => {
      const params = [];
      const conditions = [];
      if (branchId != null) {
        // Balances are tenant-wide; branch membership is tracked on movements.
        params.push(branchId);
        conditions.push(`EXISTS (
          SELECT 1
          FROM ${context.schema}.water_container_movements branch_movement
          WHERE branch_movement.customer_id = c.id
            AND branch_movement.container_id = wc.id
            AND branch_movement.branch_id = $${params.length}
        )`);
      }
      if (customerId) {
        params.push(customerId);
        conditions.push(`c.id = $${params.length}`);
      }
      if (containerId) {
        params.push(containerId);
        conditions.push(`wc.id = $${params.length}`);
      }
      if (search) {
        params.push(`%${search}%`);
        conditions.push(`(c.name ILIKE $${params.length} OR c.document_number ILIKE $${params.length})`);
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const movementBranchClause = branchId != null
        ? 'AND m.branch_id = $1'
        : '';

      const result = await client.query(
        `SELECT
           c.id AS customer_id,
           c.name AS customer_name,
           c.document_number,
           wc.id AS container_id,
           wc.name AS container_name,
           wc.sku AS container_sku,
           GREATEST(
             CASE
               WHEN EXISTS (
                 SELECT 1
                 FROM ${context.schema}.water_distribution_routes route_balance
                 JOIN ${context.schema}.water_distribution_route_items route_item
                   ON route_item.route_id = route_balance.id
                 WHERE route_balance.customer_id = c.id
                   AND route_item.container_id = wc.id
                   AND route_balance.status IN ('open', 'settled')
                   ${branchId != null ? 'AND route_balance.branch_id = $1' : ''}
               ) THEN COALESCE((
                 SELECT SUM(
                   route_item.quantity_sent
                   - route_item.quantity_returned
                   - route_item.quantity_sold
                   - route_item.quantity_lost
                   - route_item.quantity_broken
                   - route_item.quantity_decommissioned
                 )::int
                 FROM ${context.schema}.water_distribution_routes route_balance
                 JOIN ${context.schema}.water_distribution_route_items route_item
                   ON route_item.route_id = route_balance.id
                 WHERE route_balance.customer_id = c.id
                   AND route_item.container_id = wc.id
                   AND route_balance.status IN ('open', 'settled')
                   ${branchId != null ? 'AND route_balance.branch_id = $1' : ''}
               ), 0)
               + COALESCE((
                 SELECT SUM(CASE
                   WHEN m.movement_type = 'dispatch' THEN m.quantity
                   ELSE -m.quantity
                 END)::int
                 FROM ${context.schema}.water_container_movements m
                 WHERE m.customer_id = c.id
                   AND m.container_id = wc.id
                   AND m.route_id IS NULL
                   AND m.sale_id IS NULL
                   AND m.order_id IS NULL
                   AND m.movement_type IN (
                     'dispatch', 'return', 'lost', 'broken', 'decommissioned'
                   )
                   ${movementBranchClause}
               ), 0)
               ELSE wcb.quantity
             END,
             0
           )::int AS quantity,
           wcb.guarantee_balance,
           wcb.updated_at
         FROM ${context.schema}.customers c
         JOIN ${context.schema}.water_customer_balances wcb ON wcb.customer_id = c.id
         JOIN ${context.schema}.water_containers wc ON wc.id = wcb.container_id
         ${whereClause}
         ORDER BY c.name, wc.name`,
        params
      );
      return result.rows;
    });
    res.json(successResponse(rows, 'Water container balances listed'));
  } catch (error) {
    next(error);
  }
}

export async function getDistributorBonusSettings(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;
  if (!branchId) {
    return res.status(400).json(errorResponse('Active branch context required', 400));
  }

  try {
    const settings = await runInTransaction(async client => {
      let result;
      try {
        const { rows } = await client.query(
          `SELECT COALESCE(bs.bonus_product_id, wds.default_product_id) AS bonus_product_id,
                  bs.bonus_product_id AS configured_bonus_product_id,
                  COALESCE(bs.threshold_units, 100) AS threshold_units,
                  COALESCE(bs.reward_quantity, 10) AS reward_quantity,
                  COALESCE(bs.reward_products, '[]'::jsonb) AS reward_products
           FROM (SELECT 1) anchor
           LEFT JOIN ${context.schema}.water_distributor_bonus_settings bs
             ON bs.branch_id = $1
           LEFT JOIN ${context.schema}.water_distribution_settings wds
             ON wds.id = 1`,
          [branchId]
        );
        result = rows[0];
      } catch (settingsError) {
        if (!['42703', '42P01'].includes(settingsError.code)) throw settingsError;
        const { rows } = await client.query(
          `SELECT COALESCE(bs.bonus_product_id, wds.default_product_id) AS bonus_product_id,
                  bs.bonus_product_id AS configured_bonus_product_id,
                  100 AS threshold_units,
                  10 AS reward_quantity,
                  '[]'::jsonb AS reward_products
           FROM (SELECT 1) anchor
           LEFT JOIN ${context.schema}.water_distributor_bonus_settings bs
             ON bs.branch_id = $1
           LEFT JOIN ${context.schema}.water_distribution_settings wds
             ON wds.id = 1`,
          [branchId]
        );
        result = rows[0];
      }
      return result || {
        bonus_product_id: null,
        configured_bonus_product_id: null,
        threshold_units: 100,
        reward_quantity: 10,
        reward_products: []
      };
    });
    res.json(successResponse(settings, 'Distributor bonus settings loaded'));
  } catch (error) {
    next(error);
  }
}

export async function updateDistributorBonusSettings(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  if (!context.branchId) {
    return res.status(400).json(errorResponse('Active branch context required', 400));
  }

  const hasProduct = Object.prototype.hasOwnProperty.call(req.body, 'bonusProductId');
  const productId = req.body.bonusProductId === null
    ? null
    : parseUuid(req.body.bonusProductId);
  const thresholdUnits = parsePositiveInt(req.body.thresholdUnits);
  const rewardQuantity = parsePositiveInt(req.body.rewardQuantity);
  const rewardProductsRaw = Array.isArray(req.body.rewardProducts)
    ? req.body.rewardProducts
    : null;
  if (
    (!hasProduct && !rewardProductsRaw) ||
    (req.body.bonusProductId !== null && !productId) ||
    !thresholdUnits ||
    !rewardQuantity ||
    (rewardProductsRaw && rewardProductsRaw.length === 0)
  ) {
    return res.status(400).json(errorResponse(
      'Valid threshold, reward quantity and bonus product are required',
      400
    ));
  }

  try {
    const result = await runInTransaction(async client => {
      const normalizedRewardProducts = [];
      const rewardSources = rewardProductsRaw || (productId
        ? [{ productId, quantity: rewardQuantity }]
        : []);
      for (const reward of rewardSources) {
        const rewardProductId = parseUuid(reward?.productId);
        const quantity = parsePositiveInt(reward?.quantity);
        if (!rewardProductId || !quantity) {
          throw createHttpError('Valid reward product and quantity are required', 400);
        }
        if (!await validateProduct(client, context.schema, rewardProductId)) {
          throw createHttpError('Select active bonus products', 400);
        }
        normalizedRewardProducts.push({
          productId: rewardProductId,
          quantity
        });
      }
      if (normalizedRewardProducts.length === 0) {
        throw createHttpError('Add at least one bonus product', 400);
      }
      const primaryProductId = normalizedRewardProducts[0].productId;

      let rows;
      try {
        ({ rows } = await client.query(
          `INSERT INTO ${context.schema}.water_distributor_bonus_settings
             (branch_id, bonus_product_id, threshold_units, reward_quantity,
              reward_products, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, NOW())
           ON CONFLICT (branch_id) DO UPDATE
           SET bonus_product_id = EXCLUDED.bonus_product_id,
               threshold_units = EXCLUDED.threshold_units,
               reward_quantity = EXCLUDED.reward_quantity,
               reward_products = EXCLUDED.reward_products,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()
           RETURNING branch_id, bonus_product_id, threshold_units,
                     reward_quantity, reward_products, updated_at`,
          [
            context.branchId,
            primaryProductId,
            thresholdUnits,
            rewardQuantity,
            JSON.stringify(normalizedRewardProducts),
            context.userId || null
          ]
        ));
      } catch (settingsError) {
        if (!['42703', '42P01'].includes(settingsError.code)) throw settingsError;
        ({ rows } = await client.query(
          `INSERT INTO ${context.schema}.water_distributor_bonus_settings
             (branch_id, bonus_product_id, updated_by, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (branch_id) DO UPDATE
           SET bonus_product_id = EXCLUDED.bonus_product_id,
               updated_by = EXCLUDED.updated_by,
               updated_at = NOW()
           RETURNING branch_id, bonus_product_id, updated_at`,
          [context.branchId, primaryProductId, context.userId || null]
        ));
      }
      return rows[0];
    });
    res.json(successResponse(result, 'Default bonus product saved'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function listDistributorBonuses(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;
  if (!branchId) {
    return res.status(400).json(errorResponse('Active branch context required', 400));
  }

  try {
    const rows = await runInTransaction(async client => {
      let thresholdUnits = 100;
      try {
        const { rows: settingsRows } = await client.query(
          `SELECT threshold_units
           FROM ${context.schema}.water_distributor_bonus_settings
           WHERE branch_id = $1`,
          [branchId]
        );
        thresholdUnits = Number(settingsRows[0]?.threshold_units) || 100;
      } catch (settingsError) {
        if (!['42703', '42P01'].includes(settingsError.code)) throw settingsError;
      }
      const { rows: bonusRows } = await client.query(
        `SELECT c.id AS customer_id,
                c.name AS customer_name,
                c.document_number,
                SUM(l.eligible_units)::int AS balance_units,
                COALESCE(
                  SUM(l.eligible_units) FILTER (WHERE l.entry_type = 'accrual'),
                  0
                )::int AS total_accrued_units,
                COALESCE(
                  -SUM(l.eligible_units) FILTER (WHERE l.entry_type = 'redemption'),
                  0
                )::int AS redeemed_eligible_units,
                COALESCE(
                  SUM(l.bonus_quantity) FILTER (WHERE l.entry_type = 'redemption'),
                  0
                )::int AS bonus_quantity_delivered,
                MAX(l.created_at) AS last_activity
         FROM ${context.schema}.water_distributor_bonus_ledger l
         JOIN ${context.schema}.customers c ON c.id = l.customer_id
         WHERE l.branch_id = $1
         GROUP BY c.id, c.name, c.document_number
         ORDER BY c.name`,
        [branchId]
      );
      return bonusRows.map(row => {
        const progress = getBonusProgress(Number(row.balance_units), thresholdUnits);
        return {
          ...row,
          ...progress,
          redeemed_eligible_units: Number(row.redeemed_eligible_units),
          bonus_quantity_delivered: Number(row.bonus_quantity_delivered)
        };
      });
    });
    res.json(successResponse(rows, 'Distributor bonuses listed'));
  } catch (error) {
    next(error);
  }
}

export async function getDistributorBonusHistory(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;
  if (!branchId) {
    return res.status(400).json(errorResponse('Active branch context required', 400));
  }

  const customerId = parseUuid(req.params.customerId);
  const from = parseDateKey(req.query.from);
  const to = parseDateKey(req.query.to);
  if (!customerId || from === false || to === false || (from && to && from > to)) {
    return res.status(400).json(errorResponse('Invalid distributor or date range', 400));
  }

  try {
    const history = await runInTransaction(async client => {
      const { rows: customerRows } = await client.query(
        `SELECT c.id, c.name
         FROM ${context.schema}.customers c
         WHERE c.id = $1
           AND EXISTS (
             SELECT 1
             FROM ${context.schema}.water_distributor_bonus_ledger l
             WHERE l.customer_id = c.id
               AND l.branch_id = $2
           )
         LIMIT 1`,
        [customerId, branchId]
      );
      if (!customerRows[0]) throw createHttpError('Distributor not found', 404);

      const { rows } = await client.query(
        `SELECT l.id, l.entry_type, l.eligible_units, l.bonus_quantity,
                l.product_id, p.name AS product_name,
                l.warehouse_id, w.name AS warehouse_name,
                l.route_id, r.route_date, l.notes, l.created_at
         FROM ${context.schema}.water_distributor_bonus_ledger l
         LEFT JOIN ${context.schema}.products p ON p.id = l.product_id
         LEFT JOIN ${context.schema}.warehouses w ON w.id = l.warehouse_id
         LEFT JOIN ${context.schema}.water_distribution_routes r ON r.id = l.route_id
         WHERE l.branch_id = $1
           AND l.customer_id = $2
           AND ($3::date IS NULL OR (l.created_at AT TIME ZONE 'America/Guayaquil')::date >= $3::date)
           AND ($4::date IS NULL OR (l.created_at AT TIME ZONE 'America/Guayaquil')::date <= $4::date)
         ORDER BY l.created_at DESC, l.id DESC`,
        [branchId, customerId, from, to]
      );
      return { customer: customerRows[0], movements: rows };
    });
    res.json(successResponse(history, 'Distributor bonus history loaded'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function redeemDistributorBonus(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  if (!context.branchId) {
    return res.status(400).json(errorResponse('Active branch context required', 400));
  }

  const customerId = parseUuid(req.params.customerId);
  const productId = parseUuid(req.body.productId);
  const warehouseId = parsePositiveInt(req.body.warehouseId);
  const bonusCount = parsePositiveInt(req.body.bonusCount);
  const idempotencyKey = parseUuid(req.body.idempotencyKey);
  if (!customerId || !productId || !warehouseId || !bonusCount || !idempotencyKey) {
    return res.status(400).json(errorResponse(
      'Valid distributor, product, warehouse, bonus count and request key are required',
      400
    ));
  }

  try {
    const result = await runInTransaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [String(context.branchId), idempotencyKey]
      );
      const { rows: existingRows } = await client.query(
        `SELECT id, customer_id, product_id, warehouse_id, eligible_units,
                bonus_quantity, created_at
         FROM ${context.schema}.water_distributor_bonus_ledger
         WHERE branch_id = $1
           AND idempotency_key = $2
           AND entry_type = 'redemption'
         LIMIT 1`,
        [context.branchId, idempotencyKey]
      );
      const existing = existingRows[0];
      if (existing) {
        let configuredRewardQuantity = 10;
        try {
          const settingsResult = await client.query(
            `SELECT reward_quantity, reward_products
             FROM ${context.schema}.water_distributor_bonus_settings
             WHERE branch_id = $1`,
            [context.branchId]
          );
          const settingsRow = settingsResult.rows[0] || {};
          const rewardProducts = Array.isArray(settingsRow.reward_products)
            ? settingsRow.reward_products
            : [];
          configuredRewardQuantity = rewardProducts.length
            ? rewardProducts.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0)
            : Number(settingsRow.reward_quantity) || 10;
        } catch (settingsError) {
          if (!['42703', '42P01'].includes(settingsError.code)) throw settingsError;
        }
        const sameRequest = existing.customer_id === customerId &&
          existing.product_id === productId &&
          Number(existing.warehouse_id) === warehouseId &&
          Number(existing.bonus_quantity) === bonusCount * configuredRewardQuantity;
        if (!sameRequest) {
          throw createHttpError('Request key was already used for a different redemption', 409);
        }
        return { movement: existing, idempotent: true };
      }

      const { rows: customerRows } = await client.query(
        `SELECT id
         FROM ${context.schema}.customers
         WHERE id = $1 AND is_active = TRUE
         FOR UPDATE`,
        [customerId]
      );
      if (!customerRows[0]) throw createHttpError('Distributor not found', 404);
      if (!await validateProduct(client, context.schema, productId)) {
        throw createHttpError('Select an active bonus product', 400);
      }

      let settings = {};
      try {
        const { rows: settingsRows } = await client.query(
          `SELECT threshold_units, reward_quantity, reward_products
           FROM ${context.schema}.water_distributor_bonus_settings
           WHERE branch_id = $1`,
          [context.branchId]
        );
        settings = settingsRows[0] || {};
      } catch (settingsError) {
        if (!['42703', '42P01'].includes(settingsError.code)) throw settingsError;
      }
      const thresholdUnits = Number(settings.threshold_units) || BONUS_THRESHOLD_UNITS;
      const fallbackRewardQuantity = Number(settings.reward_quantity) || BONUS_REWARD_QUANTITY;
      const parsedRewardProducts = Array.isArray(settings.reward_products)
        ? settings.reward_products
        : [];
      const rewardProducts = parsedRewardProducts.length > 0
        ? parsedRewardProducts
        : [{ productId, quantity: fallbackRewardQuantity }];
      const normalizedRewardProducts = [];
      for (const reward of rewardProducts) {
        const rewardProductId = parseUuid(reward?.productId);
        const rewardQuantity = parsePositiveInt(reward?.quantity);
        if (!rewardProductId || !rewardQuantity ||
            !await validateProduct(client, context.schema, rewardProductId)) {
          throw createHttpError('Configured bonus products are invalid or inactive', 400);
        }
        normalizedRewardProducts.push({
          productId: rewardProductId,
          quantity: rewardQuantity
        });
      }

      const { rows: balanceRows } = await client.query(
        `SELECT COALESCE(SUM(eligible_units), 0)::int AS balance_units
         FROM ${context.schema}.water_distributor_bonus_ledger
         WHERE branch_id = $1 AND customer_id = $2`,
        [context.branchId, customerId]
      );
      const balanceUnits = Number(balanceRows[0].balance_units);
      const amounts = getRedemptionAmounts(
        balanceUnits,
        bonusCount,
        thresholdUnits,
        normalizedRewardProducts.reduce((sum, item) => sum + item.quantity, 0)
      );
      for (const reward of normalizedRewardProducts) {
        const rewardQuantity = reward.quantity * bonusCount;
        await changeProductStockAtWarehouse(
          client,
          context,
          reward.productId,
          -rewardQuantity,
          warehouseId,
          `Bonificación de ${rewardQuantity} unidad(es) para distribuidor`,
          false
        );
      }

      const { rows } = await client.query(
        `INSERT INTO ${context.schema}.water_distributor_bonus_ledger
           (branch_id, customer_id, entry_type, eligible_units, bonus_quantity,
            product_id, warehouse_id, idempotency_key, reward_items, created_by)
         VALUES ($1, $2, 'redemption', $3, $4, $5, $6, $7, $8::jsonb, $9)
         RETURNING id, customer_id, entry_type, eligible_units, bonus_quantity,
                   product_id, warehouse_id, created_at`,
        [
          context.branchId,
          customerId,
          -amounts.consumedUnits,
          amounts.rewardQuantity,
          productId,
          warehouseId,
          idempotencyKey,
          JSON.stringify(normalizedRewardProducts.map(reward => ({
            productId: reward.productId,
            quantity: reward.quantity * bonusCount
          }))),
          context.userId || null
        ]
      );
      return { movement: rows[0], idempotent: false };
    });
    emitWaterChange(context, 'water_distributor_bonuses', result.idempotent ? 'already_redeemed' : 'redeemed', {
      customerId,
      warehouseId,
      productId
    });
    res.status(result.idempotent ? 200 : 201).json(
      successResponse(result, 'Distributor bonus redeemed and stock updated')
    );
  } catch (error) {
    if (error instanceof RangeError) {
      return res.status(409).json(errorResponse(error.message, 409));
    }
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function listBalanceAdjustmentOptions(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;
  if (!branchId) {
    return res.status(400).json(errorResponse('Select a branch for container adjustments', 400));
  }

  try {
    const data = await runInTransaction(async client => {
      const [customers, containers, warehouses] = await Promise.all([
        client.query(
          `SELECT DISTINCT c.id, c.name, c.document_number
           FROM ${context.schema}.customers c
           WHERE c.is_active = TRUE
             AND (
               EXISTS (
                 SELECT 1
                 FROM ${context.schema}.water_distribution_routes r
                 WHERE r.customer_id = c.id AND r.branch_id = $1
               )
               OR EXISTS (
                 SELECT 1
                 FROM ${context.schema}.water_container_movements m
                 WHERE m.customer_id = c.id AND m.branch_id = $1
               )
             )
           ORDER BY c.name`,
          [branchId]
        ),
        client.query(
          `SELECT id, name, sku
           FROM ${context.schema}.water_containers
           WHERE active = TRUE
           ORDER BY name`
        ),
        client.query(
          `SELECT id, name
           FROM ${context.schema}.warehouses
           WHERE branch_id = $1
             AND type = 'SUCURSAL'
             AND active = TRUE
           ORDER BY name`,
          [branchId]
        )
      ]);
      return {
        branch_id: branchId,
        customers: customers.rows,
        containers: containers.rows,
        warehouses: warehouses.rows
      };
    });
    res.json(successResponse(data, 'Container adjustment options loaded'));
  } catch (error) {
    next(error);
  }
}

export async function getCustomerBalance(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;

  const customerId = parseUuid(req.params.customerId);
  const containerId = req.query.containerId ? parsePositiveInt(req.query.containerId) : null;
  if (!customerId || (req.query.containerId && !containerId)) {
    return res.status(400).json(errorResponse('Valid customer and container are required', 400));
  }

  try {
    const rows = await runInTransaction(async client => {
      const params = [customerId];
      let branchClause = '';
      if (branchId != null) {
        params.push(branchId);
        branchClause = `AND EXISTS (
            SELECT 1
            FROM ${context.schema}.water_container_movements branch_movement
            WHERE branch_movement.customer_id = wcb.customer_id
              AND branch_movement.container_id = wcb.container_id
              AND branch_movement.branch_id = $${params.length}
          )`;
      }
      const containerClause = containerId
        ? `AND wcb.container_id = $${params.push(containerId)}`
        : '';
      const movementBranchClause = branchId != null
        ? 'AND m.branch_id = $2'
        : '';
      const result = await client.query(
        `SELECT
           wcb.customer_id,
           wcb.container_id,
           wc.name AS container_name,
           wc.sku AS container_sku,
           GREATEST(
             CASE
               WHEN EXISTS (
                 SELECT 1
                 FROM ${context.schema}.water_distribution_routes route_balance
                 JOIN ${context.schema}.water_distribution_route_items route_item
                   ON route_item.route_id = route_balance.id
                 WHERE route_balance.customer_id = wcb.customer_id
                   AND route_item.container_id = wcb.container_id
                   AND route_balance.status IN ('open', 'settled')
                   ${branchId != null ? 'AND route_balance.branch_id = $2' : ''}
               ) THEN COALESCE((
                 SELECT SUM(
                   route_item.quantity_sent
                   - route_item.quantity_returned
                   - route_item.quantity_sold
                   - route_item.quantity_lost
                   - route_item.quantity_broken
                   - route_item.quantity_decommissioned
                 )::int
                 FROM ${context.schema}.water_distribution_routes route_balance
                 JOIN ${context.schema}.water_distribution_route_items route_item
                   ON route_item.route_id = route_balance.id
                 WHERE route_balance.customer_id = wcb.customer_id
                   AND route_item.container_id = wcb.container_id
                   AND route_balance.status IN ('open', 'settled')
                   ${branchId != null ? 'AND route_balance.branch_id = $2' : ''}
               ), 0)
               + COALESCE((
                 SELECT SUM(CASE
                   WHEN m.movement_type = 'dispatch' THEN m.quantity
                   ELSE -m.quantity
                 END)::int
                 FROM ${context.schema}.water_container_movements m
                 WHERE m.customer_id = wcb.customer_id
                   AND m.container_id = wcb.container_id
                   AND m.route_id IS NULL
                   AND m.sale_id IS NULL
                   AND m.order_id IS NULL
                   AND m.movement_type IN (
                     'dispatch', 'return', 'lost', 'broken', 'decommissioned'
                   )
                   ${movementBranchClause}
               ), 0)
               ELSE wcb.quantity
             END,
             0
           )::int AS quantity,
           wcb.guarantee_balance,
           wcb.updated_at
         FROM ${context.schema}.water_customer_balances wcb
         JOIN ${context.schema}.water_containers wc ON wc.id = wcb.container_id
         WHERE wcb.customer_id = $1
           ${branchClause}
           ${containerClause}
         ORDER BY wc.name`,
        params
      );
      const liquidationParams = [customerId];
      let liquidationBranchClause = '';
      if (branchId != null) {
        liquidationParams.push(branchId);
        liquidationBranchClause = 'AND r.branch_id = $2';
      }
      let liquidationContainerClause = '';
      if (containerId) {
        liquidationParams.push(containerId);
        liquidationContainerClause = `AND i.container_id = $${liquidationParams.length}`;
      }
      const liquidations = await client.query(
        `SELECT
           r.id AS route_id,
           r.route_date,
           r.settled_at,
           i.container_id,
           wc.name AS container_name,
           i.quantity_sent,
           i.quantity_returned,
           i.quantity_sold,
           i.quantity_loaned,
           i.quantity_lost,
           i.quantity_broken,
           i.quantity_decommissioned,
           GREATEST(
             i.quantity_sent - i.quantity_returned - i.quantity_sold
             - i.quantity_lost - i.quantity_broken - i.quantity_decommissioned,
             0
           )::int AS quantity_custody
         FROM ${context.schema}.water_distribution_routes r
         JOIN ${context.schema}.water_distribution_route_items i ON i.route_id = r.id
         JOIN ${context.schema}.water_containers wc ON wc.id = i.container_id
         WHERE r.customer_id = $1
           AND r.status = 'settled'
           ${liquidationBranchClause}
           ${liquidationContainerClause}
         ORDER BY r.settled_at DESC NULLS LAST, r.route_date DESC, wc.name`,
        liquidationParams
      );
      const movementParams = [customerId];
      let movementBranchFilter = '';
      if (branchId != null) {
        movementParams.push(branchId);
        movementBranchFilter = `AND m.branch_id = $${movementParams.length}`;
      }
      let movementContainerFilter = '';
      if (containerId) {
        movementParams.push(containerId);
        movementContainerFilter = `AND m.container_id = $${movementParams.length}`;
      }
      const movements = await client.query(
        `SELECT m.id, m.container_id, wc.name AS container_name,
                m.movement_type, m.quantity, m.reason, m.observation,
                m.created_at,
                COALESCE(
                  NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
                  u.email,
                  m.created_by::text,
                  'Usuario'
                ) AS created_by_name
         FROM ${context.schema}.water_container_movements m
         JOIN ${context.schema}.water_containers wc ON wc.id = m.container_id
         LEFT JOIN public.users u ON u.id::text = m.created_by::text
         WHERE m.customer_id = $1
           AND m.route_id IS NULL
           AND m.sale_id IS NULL
           AND m.order_id IS NULL
           AND m.movement_type IN (
             'dispatch', 'return', 'lost', 'broken', 'decommissioned'
           )
           ${movementBranchFilter}
           ${movementContainerFilter}
         ORDER BY m.created_at DESC
         LIMIT 200`,
        movementParams
      );
      return {
        balances: result.rows,
        liquidations: liquidations.rows,
        movements: movements.rows
      };
    });
    res.json(successResponse(rows, 'Customer container balance loaded'));
  } catch (error) {
    next(error);
  }
}

export async function adjustDistributorBalance(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;
  if (!branchId) {
    return res.status(400).json(errorResponse('Select a branch for container adjustments', 400));
  }

  const customerId = parseUuid(req.params.customerId);
  const containerId = parsePositiveInt(req.body.containerId);
  const warehouseId = parsePositiveInt(req.body.warehouseId);
  const quantity = parsePositiveInt(req.body.quantity);
  const direction = req.body.direction;
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  const observation = typeof req.body.observation === 'string'
    ? req.body.observation.trim()
    : '';
  if (!customerId || !containerId || !warehouseId || !quantity ||
      !['add', 'return'].includes(direction) ||
      !reason || reason.length > 100 || observation.length > 1000) {
    return res.status(400).json(errorResponse(
      'Distributor, container, warehouse, quantity, movement type and a reason are required',
      400
    ));
  }

  const writeContext = { ...context, branchId };
  try {
    const result = await runInTransaction(async client => {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [
          context.schemaName,
          `water-balance-adjustment:${branchId}:${customerId}:${containerId}`
        ]
      );
      const { rows: customerRows } = await client.query(
        `SELECT c.id
         FROM ${context.schema}.customers c
         WHERE c.id = $1
           AND c.is_active = TRUE
           AND (
             EXISTS (
               SELECT 1
               FROM ${context.schema}.water_distribution_routes r
               WHERE r.customer_id = c.id AND r.branch_id = $2
             )
             OR EXISTS (
               SELECT 1
               FROM ${context.schema}.water_container_movements m
               WHERE m.customer_id = c.id AND m.branch_id = $2
             )
           )
         LIMIT 1`,
        [customerId, branchId]
      );
      const customer = customerRows[0];
      if (!customer) throw createHttpError('Distributor not found', 404);
      const container = await validateContainer(client, context.schema, containerId);
      if (!container || !container.active) {
        throw createHttpError('Container not found', 404);
      }
      await validateRouteWarehouse(client, writeContext, warehouseId);

      const delta = direction === 'add' ? quantity : -quantity;
      await changeDistributorBalance(
        client,
        writeContext,
        customerId,
        containerId,
        delta
      );
      const movementType = direction === 'add' ? 'dispatch' : 'return';
      const movementResult = await client.query(
        `INSERT INTO ${context.schema}.water_container_movements
           (warehouse_id, customer_id, container_id, movement_type, quantity,
            reason, observation, created_by, branch_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, movement_type, quantity, reason, observation, created_at`,
        [
          warehouseId,
          customerId,
          containerId,
          movementType,
          quantity,
          reason,
          observation || null,
          context.userId || null,
          branchId
        ]
      );
      const movement = movementResult.rows[0];
      await changeLinkedProductStock(
        client,
        writeContext,
        containerId,
        -delta,
        warehouseId,
        { id: movement.id, type: 'water_container_balance_adjustment' }
      );
      const { rows: balanceRows } = await client.query(
        `SELECT quantity, guarantee_balance, updated_at
         FROM ${context.schema}.water_customer_balances
         WHERE customer_id = $1 AND container_id = $2`,
        [customerId, containerId]
      );
      return {
        movement: { ...movement, direction },
        balance: balanceRows[0]
      };
    });

    emitWaterChange(writeContext, 'water_container_balance_adjustments', 'registered', {
      movementId: result.movement.id,
      customerId,
      containerId,
      quantity,
      direction
    });
    res.status(201).json(successResponse(result, 'Distributor container balance adjusted'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function returnContainers(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const customerId = parseUuid(req.params.customerId);
  const containerId = parsePositiveInt(req.body.containerId);
  const quantity = parsePositiveInt(req.body.quantity);
  const warehouseId = parsePositiveInt(req.body.warehouseId);

  if (!customerId || !containerId || !quantity || !warehouseId) {
    return res.status(400).json(errorResponse('Valid customer, warehouse, container and quantity are required', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      const customer = await validateCustomer(client, context.schema, customerId);
      if (!customer) return { customerNotFound: true };
      const container = await validateContainer(client, context.schema, containerId);
      if (!container || !container.active) return { containerNotFound: true };

      const { rows: balanceRows } = await client.query(
        `SELECT quantity, guarantee_balance
         FROM ${context.schema}.water_customer_balances
         WHERE customer_id = $1 AND container_id = $2
         FOR UPDATE`,
        [customerId, containerId]
      );
      if (balanceRows.length === 0 || balanceRows[0].quantity < quantity) {
        return { insufficientBalance: true };
      }

      const guaranteeAmount = getContainerGuarantee(container) * quantity;
      const { rows } = await client.query(
        `UPDATE ${context.schema}.water_customer_balances
         SET quantity = quantity - $1,
             guarantee_balance = GREATEST(0, guarantee_balance - $2),
             updated_at = NOW()
         WHERE customer_id = $3 AND container_id = $4
         RETURNING quantity, guarantee_balance`,
        [quantity, guaranteeAmount, customerId, containerId]
      );

      await changeLinkedProductStock(client, context, containerId, quantity, warehouseId);
      await client.query(
        `INSERT INTO ${context.schema}.water_container_movements
           (warehouse_id, customer_id, container_id, movement_type, quantity,
            guarantee_amount, created_by, branch_id)
         VALUES ($1, $2, $3, 'return', $4, $5, $6, $7)`,
        [warehouseId, customerId, containerId, quantity, -guaranteeAmount, context.userId, context.branchId]
      );

      return { balance: rows[0] };
    });

    if (result.customerNotFound) {
      return res.status(404).json(errorResponse('Customer not found', 404));
    }
    if (result.containerNotFound) {
      return res.status(404).json(errorResponse('Container not found', 404));
    }
    if (result.insufficientBalance) {
      return res.status(400).json(errorResponse('Insufficient container balance', 400));
    }
    emitWaterChange(context, 'water_container_returns', 'registered', {
      customerId,
      warehouseId,
      containerId,
      quantity
    });
    res.json(successResponse(result.balance, 'Container return registered'));
  } catch (error) {
    next(error);
  }
}

export async function writeOffContainers(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const customerId = parseUuid(req.params.customerId);
  const containerId = parsePositiveInt(req.body.containerId);
  const quantity = parsePositiveInt(req.body.quantity);
  const warehouseId = parsePositiveInt(req.body.warehouseId);
  const movementType = req.body.movementType;
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  const observation = typeof req.body.observation === 'string'
    ? req.body.observation.trim()
    : '';

  if (!customerId || !containerId || !quantity || !warehouseId ||
      !['lost', 'broken', 'decommissioned'].includes(movementType) || !reason) {
    return res.status(400).json(errorResponse(
      'Distributor, warehouse, container, quantity, write-off type and reason are required',
      400
    ));
  }

  try {
    const result = await runInTransaction(async client => {
      const customer = await validateCustomer(client, context.schema, customerId);
      if (!customer) throw createHttpError('Distributor not found', 404);
      const container = await validateContainer(client, context.schema, containerId);
      if (!container) throw createHttpError('Container not found', 404);
      await changeDistributorBalance(client, context, customerId, containerId, -quantity);
      const { rows } = await client.query(
        `INSERT INTO ${context.schema}.water_container_movements
           (warehouse_id, customer_id, container_id, movement_type, quantity, reason, observation,
            created_by, branch_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, movement_type, quantity, created_at`,
        [
          warehouseId,
          customerId,
          containerId,
          movementType,
          quantity,
          reason,
          observation || null,
          context.userId || null,
          context.branchId || null
        ]
      );
      const charge = await createWriteoffReceivable(client, context, {
        customerId,
        containerId,
        movementId: rows[0].id,
        quantity,
        movementType,
        reason,
        observation
      });
      return {
        movement: rows[0],
        receivableAmount: charge.amount,
        receivableUnitPrice: charge.unitPrice
      };
    });
    emitWaterChange(context, 'water_container_writeoffs', 'registered', {
      movementId: result.movement?.id
    });
    res.status(201).json(successResponse(result, 'Container write-off and receivable registered'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function settleRoute(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const routeId = parseUuid(req.params.routeId);
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const liquidReturns = Array.isArray(req.body.liquidReturns) ? req.body.liquidReturns : [];
  const returnWarehouseId = req.body.returnWarehouseId
    ? parsePositiveInt(req.body.returnWarehouseId)
    : null;
  if (!routeId) {
    return res.status(400).json(errorResponse('Valid route is required', 400));
  }

  try {
    const result = await runInTransactionWithRetry(async client => {
      const { rows: routeRows } = await client.query(
        `SELECT id, customer_id, status
         FROM ${context.schema}.water_distribution_routes
         WHERE id = $1 AND branch_id = $2
         FOR UPDATE`,
        [routeId, context.branchId]
      );
      const route = routeRows[0];
      if (!route) throw createHttpError('Route not found', 404);
      if (route.status === 'settled') {
        const { rows: outstandingRows } = await client.query(
          `SELECT COALESCE(SUM(quantity_sent - quantity_returned - quantity_sold
             - quantity_lost - quantity_broken - quantity_decommissioned), 0)::int AS outstanding
           FROM ${context.schema}.water_distribution_route_items
           WHERE route_id = $1`,
          [routeId]
        );
        const { rows: liquidRows } = await client.query(
          `SELECT COALESCE(SUM(i.liquid_quantity_returned), 0)::int AS returned
           FROM ${context.schema}.water_distribution_route_deliveries d
           JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
           WHERE d.route_id = $1`,
          [routeId]
        );
        const { rows: chargeableRows } = await client.query(
          `SELECT COALESCE(SUM(quantity), 0)::int AS quantity
           FROM ${context.schema}.water_container_movements
           WHERE route_id = $1
             AND movement_type IN ('sold', 'lost', 'broken', 'decommissioned')`,
          [routeId]
        );
        return {
          routeId,
          settled: true,
          idempotent: true,
          outstandingContainers: Number(outstandingRows[0]?.outstanding) || 0,
          liquidReturned: Number(liquidRows[0]?.returned) || 0,
          chargeableContainerQuantity: Number(chargeableRows[0]?.quantity) || 0
        };
      }
      if (route.status !== 'open') throw createHttpError('Route is not open', 409);
      if (
        (items.some(item => Number(item?.quantityReturned) > 0) ||
          liquidReturns.some(item => Number(item?.quantityLiquidReturned) > 0)) &&
        !returnWarehouseId
      ) {
        throw createHttpError('Select a warehouse for returned containers or liquid', 400);
      }
      if (
        items.some(item => Number(item?.quantityReturned) > 0) ||
        liquidReturns.some(item => Number(item?.quantityLiquidReturned) > 0)
      ) {
        await validateRouteWarehouse(client, context, returnWarehouseId);
      }

      const seen = new Set();
      const seenLiquidReturns = new Set();
      const chargeableContainers = [];
      let totalLiquidReturned = 0;
      for (const rawItem of items) {
        const routeItemId = parseUuid(rawItem.routeItemId);
        if (!routeItemId || seen.has(routeItemId)) {
          throw createHttpError('Invalid or duplicate route item', 400);
        }
        seen.add(routeItemId);
        const quantities = {
          return: parseNonNegativeInt(rawItem.quantityReturned ?? 0),
          sold: parseNonNegativeInt(rawItem.quantitySold ?? 0),
          loaned: parseNonNegativeInt(rawItem.quantityLoaned ?? 0),
          lost: parseNonNegativeInt(rawItem.quantityLost ?? 0),
          broken: parseNonNegativeInt(rawItem.quantityBroken ?? 0),
          decommissioned: parseNonNegativeInt(rawItem.quantityDecommissioned ?? 0)
        };
        if (Object.values(quantities).some(value => value === null)) {
          throw createHttpError('Invalid settlement quantities', 400);
        }
        const settledQuantity = Object.values(quantities).reduce((sum, value) => sum + value, 0);
        if (settledQuantity === 0) continue;

        const { rows: itemRows } = await client.query(
          `SELECT i.*, c.name AS container_name
           FROM ${context.schema}.water_distribution_route_items i
           JOIN ${context.schema}.water_containers c ON c.id = i.container_id
           WHERE i.id = $1 AND i.route_id = $2
           FOR UPDATE OF i`,
          [routeItemId, routeId]
        );
        const routeItem = itemRows[0];
        if (!routeItem) throw createHttpError('Route item not found', 404);
        const alreadySettled = Number(routeItem.quantity_returned) +
          Number(routeItem.quantity_sold) + Number(routeItem.quantity_loaned) +
          Number(routeItem.quantity_lost) +
          Number(routeItem.quantity_broken) + Number(routeItem.quantity_decommissioned);
        if (alreadySettled + settledQuantity > Number(routeItem.quantity_sent)) {
          throw createHttpError('Settlement exceeds containers assigned to the route', 400);
        }

        const balanceReduction = settledQuantity - quantities.loaned;
        if (balanceReduction > 0) {
          await changeDistributorBalance(
            client,
            context,
            route.customer_id,
            routeItem.container_id,
            -balanceReduction
          );
        }
        for (const [movementType, quantity] of Object.entries(quantities)) {
          if (!quantity || movementType === 'loaned') continue;
          const reason = typeof rawItem[`${movementType}Reason`] === 'string'
            ? rawItem[`${movementType}Reason`].trim()
            : '';
          const observation = typeof rawItem.observation === 'string'
            ? rawItem.observation.trim()
            : '';
          if (['lost', 'broken', 'decommissioned', 'sold'].includes(movementType) &&
              ['lost', 'broken', 'decommissioned'].includes(movementType) && !reason) {
            throw createHttpError(`Reason is required for ${movementType} containers`, 400);
          }
          const { rows: movementRows } = await client.query(
            `INSERT INTO ${context.schema}.water_container_movements
               (route_id, warehouse_id, customer_id, container_id, movement_type, quantity,
                reason, observation, created_by, branch_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id`,
            [
              routeId,
              movementType === 'return' ? returnWarehouseId : null,
              route.customer_id,
              routeItem.container_id,
              movementType,
              quantity,
              reason || null,
              observation || null,
              context.userId || null,
              context.branchId
            ]
          );
          if (movementType !== 'return') {
            const charge = await setContainerMovementPrice(
              client,
              context.schema,
              routeItem.container_id,
              movementRows[0].id,
              quantity
            );
            chargeableContainers.push({
              movementId: movementRows[0].id,
              quantity,
              amount: charge.amount
            });
          }
        }

        await client.query(
          `UPDATE ${context.schema}.water_distribution_route_items
           SET quantity_returned = quantity_returned + $1,
               quantity_sold = quantity_sold + $2,
               quantity_loaned = quantity_loaned + $3,
               quantity_lost = quantity_lost + $4,
               quantity_broken = quantity_broken + $5,
               quantity_decommissioned = quantity_decommissioned + $6
           WHERE id = $7`,
          [
            quantities.return,
            quantities.sold,
            quantities.loaned,
            quantities.lost,
            quantities.broken,
            quantities.decommissioned,
            routeItemId
          ]
        );
      }

      for (const rawReturn of liquidReturns) {
        const containerId = parsePositiveInt(rawReturn?.containerId);
        const productId = parseUuid(rawReturn?.productId);
        const quantityLiquidReturned = parseNonNegativeInt(rawReturn?.quantityLiquidReturned);
        if (!containerId || !productId || quantityLiquidReturned === null) {
          throw createHttpError('Invalid returned liquid data', 400);
        }
        if (quantityLiquidReturned === 0) continue;

        const key = `${containerId}:${productId}`;
        if (seenLiquidReturns.has(key)) {
          throw createHttpError('Duplicate returned liquid item', 400);
        }
        seenLiquidReturns.add(key);

        const { rows: deliveryItems } = await client.query(
          `SELECT i.id, i.liquid_quantity, i.liquid_quantity_returned
           FROM ${context.schema}.water_distribution_route_deliveries d
           JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
           WHERE d.route_id = $1
             AND i.container_id = $2
             AND i.product_id = $3
             AND i.liquid_quantity > i.liquid_quantity_returned
           ORDER BY d.created_at, i.created_at, i.id
           FOR UPDATE OF i`,
          [routeId, containerId, productId]
        );
        const availableLiquid = deliveryItems.reduce(
          (sum, item) => sum + Number(item.liquid_quantity) - Number(item.liquid_quantity_returned),
          0
        );
        if (quantityLiquidReturned > availableLiquid) {
          throw createHttpError(
            'Returned liquid exceeds the quantity delivered for this product and container',
            400
          );
        }
        const { rows: containerRows } = await client.query(
          `SELECT quantity_returned
           FROM ${context.schema}.water_distribution_route_items
           WHERE route_id = $1 AND container_id = $2
           FOR UPDATE`,
          [routeId, containerId]
        );
        if (
          containerRows[0] &&
          quantityLiquidReturned > Number(containerRows[0].quantity_returned)
        ) {
          throw createHttpError(
            'Record the returned full containers in the container settlement as well',
            400
          );
        }

        let remainingToReturn = quantityLiquidReturned;
        for (const deliveryItem of deliveryItems) {
          if (remainingToReturn === 0) break;
          const itemPending = Number(deliveryItem.liquid_quantity) -
            Number(deliveryItem.liquid_quantity_returned);
          const itemReturn = Math.min(remainingToReturn, itemPending);
          await client.query(
            `UPDATE ${context.schema}.water_distribution_delivery_items
             SET liquid_quantity_returned = liquid_quantity_returned + $1,
                 liquid_return_warehouse_id = $2
             WHERE id = $3`,
            [itemReturn, returnWarehouseId, deliveryItem.id]
          );
          remainingToReturn -= itemReturn;
        }

        totalLiquidReturned += quantityLiquidReturned;
      }

      await client.query(
        `UPDATE ${context.schema}.water_distribution_routes
         SET status = 'settled', settled_at = NOW()
         WHERE id = $1`,
        [routeId]
      );
      const { rows: eligibleRows } = await client.query(
        `SELECT COALESCE(
                  SUM(i.liquid_quantity - i.liquid_quantity_returned),
                  0
                )::int AS eligible_units
         FROM ${context.schema}.water_distribution_route_deliveries d
         JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
         WHERE d.route_id = $1`,
        [routeId]
      );
      const eligibleUnits = Number(eligibleRows[0].eligible_units);
      let bonusCreditedUnits = 0;
      if (eligibleUnits > 0) {
        const { rows: bonusRows } = await client.query(
          `INSERT INTO ${context.schema}.water_distributor_bonus_ledger
             (branch_id, customer_id, route_id, entry_type, eligible_units, created_by)
           VALUES ($1, $2, $3, 'accrual', $4, $5)
           ON CONFLICT (route_id) WHERE entry_type = 'accrual' DO NOTHING
           RETURNING id`,
          [
            context.branchId,
            route.customer_id,
            routeId,
            eligibleUnits,
            context.userId || null
          ]
        );
        bonusCreditedUnits = bonusRows.length > 0 ? eligibleUnits : 0;
      }
      const { rows: outstandingRows } = await client.query(
        `SELECT COALESCE(SUM(quantity_sent - quantity_returned - quantity_sold
           - quantity_lost - quantity_broken - quantity_decommissioned), 0)::int AS outstanding
         FROM ${context.schema}.water_distribution_route_items
         WHERE route_id = $1`,
        [routeId]
      );
      const chargeableContainerAmount = chargeableContainers.reduce(
        (sum, item) => sum + Number(item.amount || 0),
        0
      );
      const chargeableContainerQuantity = chargeableContainers.reduce(
        (sum, item) => sum + item.quantity,
        0
      );
      return {
        routeId,
        settled: true,
        outstandingContainers: outstandingRows[0].outstanding,
        chargeableContainers,
        chargeableContainerAmount: Number(chargeableContainerAmount.toFixed(2)),
        chargeableContainerQuantity,
        liquidReturned: totalLiquidReturned,
        bonusCreditedUnits
      };
    });

    emitWaterChange(context, 'water_routes', 'settled', { routeId });
    res.json(successResponse(result, 'Route settlement registered'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    if (isTransientConnectionError(error)) {
      return res.status(503).json({
        ...errorResponse('La conexión con la base de datos se interrumpió. Confirma el estado de la ruta antes de reenviar.', 503),
        retryable: true
      });
    }
    next(error);
  }
}

export async function getRouteCheckout(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;
  const branchId = await getReadBranchId(req, context, res);
  if (branchId === false) return;

  const routeId = parseUuid(req.params.routeId);
  if (!routeId) return res.status(400).json(errorResponse('Valid route is required', 400));

  try {
    const data = await runInTransaction(async client => {
      const storageMode = await resolveWaterStorageMode(client, context);
      const { rows: routes } = await client.query(
        `SELECT r.id, r.status, r.route_date, r.customer_id,
                c.name AS customer_name, c.document_number AS customer_document_number,
                c.email AS customer_email
         FROM ${context.schema}.water_distribution_routes r
         JOIN ${context.schema}.customers c ON c.id = r.customer_id
         WHERE r.id = $1 AND r.branch_id = $2`,
        [routeId, branchId]
      );
      const route = routes[0];
      if (!route) throw createHttpError('Route not found', 404);
      if (route.status !== 'settled') {
        throw createHttpError('The route must be settled before it can be collected', 409);
      }

      const { rows: items } = await client.query(
        `SELECT i.product_id, p.category_id, i.product_name, i.product_code,
                i.unit_price, i.tax_rate, i.unit_tax_amount,
                SUM(i.liquid_quantity - i.liquid_quantity_returned)::int AS quantity,
                SUM(i.unit_price * (i.liquid_quantity - i.liquid_quantity_returned))::numeric(12,2) AS subtotal,
                SUM(i.unit_tax_amount * (i.liquid_quantity - i.liquid_quantity_returned))::numeric(12,2) AS tax_amount,
                SUM((i.unit_price + i.unit_tax_amount) *
                    (i.liquid_quantity - i.liquid_quantity_returned))::numeric(12,2) AS total
         FROM ${context.schema}.water_distribution_route_deliveries d
         JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
         LEFT JOIN ${context.schema}.products p ON p.id = i.product_id
         WHERE d.route_id = $1
           AND i.liquid_quantity > i.liquid_quantity_returned
         GROUP BY i.product_id, p.category_id, i.product_name, i.product_code,
                  i.unit_price, i.tax_rate, i.unit_tax_amount
         ORDER BY i.product_name`,
        [routeId]
      );
      const containerItems = await getRouteChargeableContainerItems(
        client,
        context.schema,
        routeId
      );
      const checkoutItems = [
        ...items,
        ...containerItems.map(item => ({
          product_id: item.product_id,
          category_id: item.category_id,
          product_name: item.product_name,
          product_code: item.product_code,
          container_id: item.container_id,
          container_name: item.container_name,
          quantity: item.quantity,
          unit_price: item.unit_price,
          tax_rate: item.tax_rate,
          subtotal: item.subtotal,
          tax_amount: item.tax_amount,
          total: item.total,
          is_container_sale: item.is_container_sale
        }))
      ];
      const { rows: sales } = await client.query(
        storageMode === 'standalone'
          ? `SELECT s.id, s.id AS order_id, s.total, s.created_at, s.status,
                    s.subtotal, s.tax_amount, s.discount_amount
             FROM ${context.schema}.water_sales s
             WHERE s.route_id = $1
             LIMIT 1`
          : `SELECT s.id, s.order_id, s.total, s.created_at, s.status,
                    o.subtotal, o.tax_amount, o.discount_amount
             FROM ${context.schema}.water_pos_sales s
             LEFT JOIN ${context.schema}.pos_orders o ON o.id = s.order_id
             WHERE s.route_id = $1
             LIMIT 1`,
        [routeId]
      );
      const subtotal = checkoutItems.reduce((sum, item) => sum + Number(item.subtotal), 0);
      const taxAmount = checkoutItems.reduce((sum, item) => sum + Number(item.tax_amount), 0);
      const total = checkoutItems.reduce((sum, item) => sum + Number(item.total), 0);
      return {
        route,
        items: checkoutItems,
        subtotal: Number(subtotal.toFixed(2)),
        taxAmount: Number(taxAmount.toFixed(2)),
        total: Number(total.toFixed(2)),
        sale: sales[0] || null
      };
    });
    res.json(successResponse(data, 'Settled route checkout loaded'));
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function collectRoute(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const routeId = parseUuid(req.params.routeId);
  const paymentMethod = req.body.paymentMethod;
  const paymentReference = typeof req.body.paymentReference === 'string'
    ? req.body.paymentReference.trim()
    : '';
  const requestedPayments = paymentMethod === 'mixed'
    ? Array.isArray(req.body.payments) ? req.body.payments : []
    : [{ method: paymentMethod, amount: 0, reference_number: paymentReference }];
  if (!routeId || !context.branchId || !context.emissionPointId || !context.userId ||
      !['cash', 'card', 'transfer', 'mixed'].includes(paymentMethod)) {
    return res.status(400).json(errorResponse('Valid route, payment method and active branch are required', 400));
  }
  if (paymentMethod === 'transfer' && !paymentReference) {
    return res.status(400).json(errorResponse('A transfer reference is required', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      const storageMode = await resolveWaterStorageMode(client, context);
      const standalone = storageMode === 'standalone';
      Object.assign(context, await lockOpenWaterCashSession(client, context));
      const { rows: routeRows } = await client.query(
        `SELECT r.id, r.status, r.customer_id, c.name AS customer_name
         FROM ${context.schema}.water_distribution_routes r
         JOIN ${context.schema}.customers c ON c.id = r.customer_id
         WHERE r.id = $1 AND r.branch_id = $2
         FOR UPDATE OF r`,
        [routeId, context.branchId]
      );
      const route = routeRows[0];
      if (!route) throw createHttpError('Route not found', 404);
      if (route.status !== 'settled') {
        throw createHttpError('The route must be settled before it can be collected', 409);
      }

      const { rows: existingSales } = await client.query(
        standalone
          ? `SELECT id, id AS order_id, total, created_at
             FROM ${context.schema}.water_sales
             WHERE route_id = $1
             LIMIT 1`
          : `SELECT id, order_id, total, created_at
             FROM ${context.schema}.water_pos_sales
             WHERE route_id = $1
             LIMIT 1`,
        [routeId]
      );
      if (existingSales[0]) {
        return { sale: existingSales[0], routeId, idempotent: true };
      }

      const { rows: items } = await client.query(
        `SELECT i.product_id, i.product_name, i.product_code,
                i.unit_price, i.tax_rate, i.unit_tax_amount,
                SUM(i.liquid_quantity - i.liquid_quantity_returned)::int AS quantity,
                SUM(i.unit_price * (i.liquid_quantity - i.liquid_quantity_returned))::numeric(12,2) AS subtotal,
                SUM(i.unit_tax_amount * (i.liquid_quantity - i.liquid_quantity_returned))::numeric(12,2) AS tax_amount,
                SUM((i.unit_price + i.unit_tax_amount) *
                    (i.liquid_quantity - i.liquid_quantity_returned))::numeric(12,2) AS line_total
         FROM ${context.schema}.water_distribution_route_deliveries d
         JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
         WHERE d.route_id = $1
           AND i.liquid_quantity > i.liquid_quantity_returned
         GROUP BY i.product_id, i.product_name, i.product_code,
                  i.unit_price, i.tax_rate, i.unit_tax_amount
         ORDER BY i.product_name`,
        [routeId]
      );
      const containerItems = await getRouteChargeableContainerItems(
        client,
        context.schema,
        routeId,
        true
      );
      if (items.length === 0 && containerItems.length === 0) {
        throw createHttpError('This route has no products to collect', 409);
      }

      const normalizedItems = [
        ...items.map(item => ({
          action: 'liquid',
          productId: item.product_id,
          productName: item.product_name,
          code: item.product_code,
          quantity: Number(item.quantity),
          unitPrice: Number(item.unit_price),
          taxRate: Number(item.tax_rate),
          taxAmount: Number(item.tax_amount),
          subtotal: Number(item.subtotal),
          lineTotal: Number(item.line_total),
          containerId: null,
          containerName: null,
          routeMovementId: null
        })),
        ...containerItems.map(item => ({
          action: 'sold',
          productId: item.product_id,
          productName: item.product_name,
          code: item.product_code,
          quantity: item.quantity,
          unitPrice: item.unit_price,
          taxRate: item.tax_rate,
          taxAmount: item.tax_amount,
          subtotal: item.subtotal,
          lineTotal: item.total,
          containerId: item.container_id,
          containerName: item.container_name,
          routeMovementId: item.movement_ids[0],
          routeMovementIds: item.movement_ids
        }))
      ];
      const routeContainerReceivables = containerItems
        .flatMap(item => item.receivables);
      const subtotal = normalizedItems.reduce((sum, item) => sum + Number(item.subtotal), 0);
      const taxAmount = normalizedItems.reduce((sum, item) => sum + Number(item.taxAmount), 0);
      const total = Number(normalizedItems.reduce((sum, item) => sum + Number(item.lineTotal), 0).toFixed(2));
      const payments = requestedPayments.map(payment => {
        const method = payment?.method;
        const amount = paymentMethod === 'mixed'
          ? parseMoney(payment?.amount)
          : total;
        const reference = typeof payment?.reference_number === 'string'
          ? payment.reference_number.trim()
          : paymentReference;
        if (!['cash', 'card', 'transfer'].includes(method) || amount === null || amount <= 0 ||
            (method === 'transfer' && !reference)) {
          throw createHttpError('Invalid payment details', 400);
        }
        return { method, amount, reference };
      });
      if (payments.length === 0 ||
          Math.abs(payments.reduce((sum, payment) => sum + payment.amount, 0) - total) > 0.01) {
        throw createHttpError('Payments must exactly match the route total', 400);
      }

      const { rows: numberRows } = await client.query(
        `SELECT ${context.schema}.${standalone
          ? 'get_next_water_sale_number'
          : 'get_next_order_number'}() AS next_number`
      );
      const nextNumber = Number(numberRows[0]?.next_number);
      if (!Number.isSafeInteger(nextNumber) || nextNumber <= 0) {
        throw createHttpError('Could not generate order number', 500);
      }
      const datePrefix = new Date()
        .toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' })
        .replace(/-/g, '')
        .slice(2);
      const orderNumber = `${datePrefix}-${String(nextNumber).padStart(3, '0')}`;
      const { rows: orderRows } = await client.query(
        standalone
          ? `INSERT INTO ${context.schema}.water_sales
               (order_number, route_id, customer_id, created_by, branch_id, emission_point_id,
                product_id, container_id, cart, subtotal, tax_amount, total, status, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, 'paid', $13)
             RETURNING id, order_number`
          : `INSERT INTO ${context.schema}.pos_orders
               (order_number, order_type, status, customer_id, customer_name,
                subtotal, tax_rate, tax_amount, total, discount_amount, created_by,
                branch_id, emission_point_id, notes, created_at, session_id, journey_id)
             VALUES ($1, 'takeout', 'paid', $2, $3, $4, 0, $5, $6, 0, $7, $8, $9, $10, NOW(), $11, $12)
             RETURNING id, order_number`,
        standalone
          ? [
            orderNumber,
            routeId,
            route.customer_id,
            context.userId,
            context.branchId,
            context.emissionPointId,
            normalizedItems[0].productId,
            normalizedItems[0].containerId,
            JSON.stringify(normalizedItems),
            Number(subtotal.toFixed(2)),
            Number(taxAmount.toFixed(2)),
            total,
            `Cobro ruta de distribuidor ${routeId}`
          ]
          : [
            orderNumber,
            route.customer_id,
            route.customer_name,
            Number(subtotal.toFixed(2)),
            Number(taxAmount.toFixed(2)),
            total,
            context.userId,
            context.branchId,
            context.emissionPointId,
            `Cobro ruta de distribuidor ${routeId}`,
            context.cashSessionId,
            context.journeyId
          ]
      );
      const order = orderRows[0];
      for (const line of normalizedItems) {
        await client.query(
          standalone
            ? `INSERT INTO ${context.schema}.water_sale_items
                 (sale_id, product_id, product_name, code, quantity,
                  unit_price, tax_rate, tax_amount, line_total, notes)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`
            : `INSERT INTO ${context.schema}.pos_order_items
                 (order_id, product_id, product_name, code, quantity,
                  unit_price, tax_rate, iva_amount, line_total, notes, paid)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE)`,
          [
            order.id,
            line.productId,
            line.productName,
            line.code,
            line.quantity,
            line.unitPrice,
            line.taxRate,
            line.taxAmount,
            line.lineTotal,
            `Ruta ${routeId}${line.containerName ? ` · Envase ${line.containerName}` : ''}`
          ]
        );
      }
      for (const payment of payments) {
        await client.query(
          standalone
            ? `INSERT INTO ${context.schema}.water_sale_payments
                 (sale_id, payment_method, amount, reference_number, status, paid_at)
               VALUES ($1, $2, $3, $4, 'completed', NOW())`
            : `INSERT INTO ${context.schema}.pos_payments
                 (order_id, payment_method, amount, reference_number, session_id, status, paid_at)
               VALUES ($1, $2, $3, $4, $5, 'completed', NOW())`,
          standalone
            ? [order.id, payment.method, payment.amount, payment.reference || null]
            : [
              order.id,
              payment.method,
              payment.amount,
              payment.reference || null,
              context.cashSessionId
            ]
        );
      }

      const saleCart = normalizedItems;
      let sale;
      if (standalone) {
        const { rows } = await client.query(
          `SELECT id, id AS order_id, total, created_at
           FROM ${context.schema}.water_sales
           WHERE id = $1`,
          [order.id]
        );
        sale = rows[0];
      } else {
        const { rows } = await client.query(
          `INSERT INTO ${context.schema}.water_pos_sales
             (route_id, order_id, customer_id, created_by, branch_id, emission_point_id,
              product_id, container_id, cart, total, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 'paid')
           RETURNING id, order_id, total, created_at`,
          [
            routeId,
            order.id,
            route.customer_id,
            context.userId,
            context.branchId,
            context.emissionPointId,
            normalizedItems[0].productId,
            normalizedItems[0].containerId,
            JSON.stringify(saleCart),
            total
          ]
        );
        sale = rows[0];
      }
      if (storageMode === 'shared_pos') {
        await client.query(
          `UPDATE ${context.schema}.pos_orders
           SET inventory_processed_at = NOW()
           WHERE id = $1 AND inventory_processed_at IS NULL`,
          [order.id]
        );
      }
      await applyRouteContainerReceivablePayments(
        client,
        context,
        routeContainerReceivables,
        payments.map(payment => ({
          method: payment.method,
          amount: payment.amount,
          reference_number: payment.reference
        })),
        total,
        orderNumber
      );
      for (const item of containerItems) {
        const { rows: linkedMovements } = await client.query(
          standalone
            ? `UPDATE ${context.schema}.water_container_movements
               SET sale_id = $1
               WHERE id = ANY($2::uuid[])
                 AND route_id = $3
                 AND movement_type IN ('sold', 'lost', 'broken', 'decommissioned')
                 AND sale_id IS NULL
               RETURNING id`
            : `UPDATE ${context.schema}.water_container_movements
               SET sale_id = $1, order_id = $2
               WHERE id = ANY($3::uuid[])
                 AND route_id = $4
                 AND movement_type IN ('sold', 'lost', 'broken', 'decommissioned')
                 AND sale_id IS NULL
               RETURNING id`,
          standalone
            ? [sale.id, item.movement_ids, routeId]
            : [sale.id, order.id, item.movement_ids, routeId]
        );
        if (linkedMovements.length !== item.movement_ids.length) {
          throw createHttpError('A chargeable route container was already collected', 409);
        }
      }
      return {
        sale,
        routeId,
        orderNumber,
        total,
        subtotal: Number(subtotal.toFixed(2)),
        taxAmount: Number(taxAmount.toFixed(2)),
        items: normalizedItems,
        idempotent: false
      };
    });
    emitWaterChange(context, 'water_routes', 'collected', {
      routeId,
      orderNumber: result.orderNumber
    });
    res.status(result.idempotent ? 200 : 201).json(
      successResponse(result, result.idempotent ? 'Route already collected' : 'Route collected')
    );
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}

export async function createSale(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const customerId = parseUuid(req.body.customerId);
  const productId = parseUuid(req.body.productId);
  context.emissionPointId = parsePositiveInt(context.emissionPointId) ||
    parsePositiveInt(req.headers['x-emission-point-id']);
  const targetRouteId = req.body.routeId ? parseUuid(req.body.routeId) : null;
  const discountIdFromBody = req.body.discountId ? parseUuid(req.body.discountId) : null;
  const hasDiscountList = Array.isArray(req.body.discounts);
  const requestedDiscounts = hasDiscountList
    ? req.body.discounts.map(entry => ({
      id: parseUuid(entry?.id),
      amount: parseMoney(entry?.amount),
      code: typeof entry?.code === 'string' ? entry.code.trim() : null
    }))
    : discountIdFromBody
      ? [{
        id: discountIdFromBody,
        amount: parseMoney(req.body.discountAmount ?? 0),
        code: typeof req.body.couponCode === 'string' ? req.body.couponCode.trim() : null
      }]
      : [];
  const discountId = discountIdFromBody || requestedDiscounts[0]?.id || null;
  const containerId = req.body.containerId ? parsePositiveInt(req.body.containerId) : null;
  const warehouseId = req.body.warehouseId ? parsePositiveInt(req.body.warehouseId) : null;
  let cart = Array.isArray(req.body.cart) ? req.body.cart : null;
  let discountAmount = parseMoney(req.body.discountAmount ?? 0);
  const saleMode = req.body.saleMode === 'credit' ? 'credit' : 'normal';
  const paymentMethod = req.body.paymentMethod || 'cash';
  const paidAmount = parseMoney(req.body.paidAmount ?? 0);
  const dueDate = typeof req.body.dueDate === 'string' ? req.body.dueDate : null;
  const payments = Array.isArray(req.body.payments) ? req.body.payments : [];

  if (!customerId) {
    return res.status(400).json(errorResponse('Distributor is required', 400));
  }
  if (!productId) {
    return res.status(400).json(errorResponse('Liquid product is required', 400));
  }
  if (!cart || cart.length === 0) {
    return res.status(400).json(errorResponse('Sale items are required', 400));
  }
  if (!context.branchId) {
    return res.status(400).json(errorResponse('Select an active branch', 400));
  }
  if (!context.userId) {
    return res.status(401).json(errorResponse('Authenticated user is required', 401));
  }
  if (
    (req.body.routeId !== undefined && !targetRouteId) ||
    (req.body.discountId && !discountIdFromBody) ||
    (req.body.discounts !== undefined && !hasDiscountList) ||
    requestedDiscounts.some(entry => !entry.id || entry.amount === null) ||
    new Set(requestedDiscounts.map(entry => entry.id?.toLowerCase())).size !== requestedDiscounts.length
  ) {
    return res.status(400).json(errorResponse('Invalid route or discount details', 400));
  }
  if (req.body.warehouseId !== undefined && !warehouseId) {
    return res.status(400).json(errorResponse('Invalid warehouse', 400));
  }
  if (discountAmount === null || paidAmount === null) {
    return res.status(400).json(errorResponse('Invalid sale amounts', 400));
  }

  if (saleMode === 'normal' && !['cash', 'card', 'transfer', 'mixed'].includes(paymentMethod)) {
    return res.status(400).json(errorResponse('Invalid payment method', 400));
  }
  if (saleMode === 'credit' && dueDate &&
      !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return res.status(400).json(errorResponse('Due date must use YYYY-MM-DD format', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      const storageMode = await resolveWaterStorageMode(client, context);
      const standalone = storageMode === 'standalone';
      Object.assign(context, await lockOpenWaterCashSession(client, context));
      const discountTable = standalone ? 'water_discounts' : 'pos_discounts';

      if (!context.emissionPointId) {
        const { rows: defaultEmissionPoints } = await client.query(
          `SELECT id
           FROM ${context.schema}.emission_points
           WHERE branch_id = $1
             AND active = TRUE
           ORDER BY is_default DESC, id ASC
           LIMIT 1`,
          [context.branchId]
        );
        context.emissionPointId = parsePositiveInt(defaultEmissionPoints[0]?.id);
      }
      if (!context.emissionPointId) {
        throw createHttpError('This branch has no active emission point', 400);
      }

      const { rows: emissionPoints } = await client.query(
        standalone
          ? `SELECT ep.id, TRUE AS available
             FROM ${context.schema}.emission_points ep
             JOIN ${context.schema}.branches b ON b.id = ep.branch_id
             WHERE ep.id = $1
               AND ep.branch_id = $2
               AND ep.active = TRUE
               AND b.active = TRUE
             LIMIT 1`
          : `SELECT ep.id,
                    NOT EXISTS (
                      SELECT 1
                      FROM ${context.schema}.cash_register_sessions crs
                      WHERE crs.emission_point_id = ep.id
                        AND crs.status = 'open'
                        AND crs.opened_by <> $3
                    ) AS available
             FROM ${context.schema}.emission_points ep
             JOIN ${context.schema}.branches b ON b.id = ep.branch_id
             WHERE ep.id = $1
               AND ep.branch_id = $2
               AND ep.active = TRUE
               AND b.active = TRUE
             LIMIT 1`,
        standalone
          ? [context.emissionPointId, context.branchId]
          : [context.emissionPointId, context.branchId, context.userId]
      );
      if (emissionPoints.length === 0) {
        throw createHttpError('Selected emission point is not active in this branch', 403);
      }
      if (emissionPoints[0].available !== true) {
        throw createHttpError('Selected emission point is occupied by another user', 409);
      }

      const customer = await validateCustomer(client, context.schema, customerId);
      if (!customer) throw createHttpError('Customer not found', 404);
      const product = await validateProduct(client, context.schema, productId);
      if (!product) throw createHttpError('Water product not found', 404);
      let saleProductId = productId;
      let routeContainerItems = [];
      let routeContainerReceivables = [];
      if (targetRouteId) {
        const { rows: routes } = await client.query(
          `SELECT id, customer_id, status
           FROM ${context.schema}.water_distribution_routes
           WHERE id = $1 AND branch_id = $2
           FOR UPDATE`,
          [targetRouteId, context.branchId]
        );
        const route = routes[0];
        if (!route) throw createHttpError('Route not found', 404);
        if (route.status !== 'settled') {
          throw createHttpError('The route must be settled before it can be collected', 409);
        }
        if (String(route.customer_id) !== String(customerId)) {
          throw createHttpError('The route customer does not match the sale customer', 400);
        }
        const { rows: existingSales } = await client.query(
          standalone
            ? `SELECT id, id AS order_id, total, created_at
               FROM ${context.schema}.water_sales
               WHERE route_id = $1
               LIMIT 1`
            : `SELECT id, order_id, total, created_at
               FROM ${context.schema}.water_pos_sales
               WHERE route_id = $1
               LIMIT 1`,
          [targetRouteId]
        );
        if (existingSales[0]) {
          return {
            sale: existingSales[0],
            orderNumber: null,
            routeId: targetRouteId,
            total: Number(existingSales[0].total),
            subtotal: 0,
            taxAmount: 0,
            discountAmount: 0,
            cart: [],
            items: [],
            idempotent: true
          };
        }
        const { rows: routeItems } = await client.query(
          `SELECT i.product_id, p.category_id, i.product_name, i.product_code,
                  i.unit_price, i.tax_rate, i.unit_tax_amount,
                  SUM(i.liquid_quantity - i.liquid_quantity_returned)::int AS quantity
           FROM ${context.schema}.water_distribution_route_deliveries d
           JOIN ${context.schema}.water_distribution_delivery_items i ON i.delivery_id = d.id
           LEFT JOIN ${context.schema}.products p ON p.id = i.product_id
           WHERE d.route_id = $1
             AND i.liquid_quantity > i.liquid_quantity_returned
           GROUP BY i.product_id, p.category_id, i.product_name, i.product_code,
                    i.unit_price, i.tax_rate, i.unit_tax_amount
           ORDER BY i.product_name`,
          [targetRouteId]
        );
        routeContainerItems = await getRouteChargeableContainerItems(
          client,
          context.schema,
          targetRouteId,
          true
        );
        if (routeItems.length === 0 && routeContainerItems.length === 0) {
          throw createHttpError('The route has no products pending collection', 400);
        }
        cart = [
          ...routeItems.map(item => ({
            action: 'liquid',
            productId: item.product_id,
            quantity: item.quantity,
            routeProductName: item.product_name,
            routeProductCode: item.product_code,
            routeUnitPrice: Number(item.unit_price),
            routeTaxRate: Number(item.tax_rate),
            routeUnitTaxAmount: Number(item.unit_tax_amount)
          })),
          ...routeContainerItems.map(item => ({
            action: 'sold',
            productId: item.product_id,
            containerId: item.container_id,
            quantity: item.quantity,
            routeMovementId: item.movement_ids[0],
            routeMovementIds: item.movement_ids,
            routeUnitPrice: item.unit_price,
            routeSubtotal: item.subtotal,
            routeTaxRate: item.tax_rate,
            routeUnitTaxAmount: item.quantity > 0
              ? item.tax_amount / item.quantity
              : 0
          }))
        ];
        routeContainerReceivables = routeContainerItems
          .flatMap(item => item.receivables);
        saleProductId = routeItems[0]?.product_id || routeContainerItems[0]?.product_id;
      }
      const normalizedCart = [];
      const orderItems = [];
      let subtotal = 0;
      let taxAmount = 0;

      for (const rawItem of cart) {
        const action = rawItem.action;
        const quantity = parsePositiveInt(rawItem.quantity);
        const rawRouteMovementIds = targetRouteId
          ? Array.isArray(rawItem.routeMovementIds)
            ? rawItem.routeMovementIds
            : rawItem.routeMovementId
              ? [rawItem.routeMovementId]
              : []
          : [];
        const routeMovementIds = rawRouteMovementIds.map(parseUuid);
        const hasInvalidRouteMovementIds = routeMovementIds.some(id => !id) ||
          new Set(routeMovementIds).size !== routeMovementIds.length;
        const routeMovementId = routeMovementIds[0] || null;
        const itemDiscountId = rawItem.discountId
          ? parseUuid(rawItem.discountId)
          : action === 'gift'
            ? discountId
            : null;
        const itemContainerId = action === 'liquid'
          ? null
          : action === 'gift'
            ? (rawItem.containerId ? parsePositiveInt(rawItem.containerId) : null)
            : parsePositiveInt(rawItem.containerId || req.body.containerId);
        if (!quantity ||
            hasInvalidRouteMovementIds ||
            (action === 'gift' && rawItem.discountId && !itemDiscountId) ||
            !['liquid', 'refill', 'custody', 'sold', 'return', 'new', 'gift'].includes(action)) {
          throw createHttpError('Invalid cart', 400);
        }

        const normalizedAction = action === 'new' ? 'custody' : action;
        const itemProductId = normalizedAction === 'liquid' || normalizedAction === 'refill'
          ? (rawItem.productId ? parseUuid(rawItem.productId) : productId)
          : null;
        if ((normalizedAction === 'liquid' || normalizedAction === 'refill') &&
            rawItem.productId && !itemProductId) {
          throw createHttpError('Invalid liquid product', 400);
        }
        let itemProduct = product;
        if (itemProductId && String(itemProductId) !== String(product.id)) {
          itemProduct = await validateProduct(client, context.schema, itemProductId);
          if (!itemProduct) throw createHttpError('Water product not found', 404);
        }
        const normalizedItem = {
          action: normalizedAction,
          discountId: itemDiscountId,
          quantity,
          containerId: itemContainerId,
          containerName: typeof rawItem.containerName === 'string' ? rawItem.containerName : null,
          unitPrice: 0,
          lineTotal: 0,
          productId: null,
          productName: null,
          categoryId: null,
          code: null,
          subtotal: 0,
          taxRate: 0,
          taxAmount: 0,
          routeMovementId,
          routeMovementIds
        };

        if (normalizedAction === 'liquid' || normalizedAction === 'refill') {
          const unitPrice = targetRouteId
            ? Number(rawItem.routeUnitPrice)
            : Number(itemProduct.selling_price) || 0;
          const taxRate = targetRouteId
            ? Number(rawItem.routeTaxRate)
            : getProductTaxRate(itemProduct);
          const lineSubtotal = quantity * unitPrice;
          const lineTax = targetRouteId
            ? Math.round(Number(rawItem.routeUnitTaxAmount) * quantity * 100) / 100
            : Math.round(getProductTaxAmount(itemProduct) * quantity * 100) / 100;
          normalizedItem.productId = itemProduct.id;
          normalizedItem.productName = targetRouteId
            ? rawItem.routeProductName || itemProduct.name || itemProduct.description
            : itemProduct.name || itemProduct.description;
          normalizedItem.categoryId = itemProduct.category_id || null;
          normalizedItem.code = targetRouteId
            ? rawItem.routeProductCode || itemProduct.code || itemProduct.sku || ''
            : itemProduct.code || itemProduct.sku || '';
          normalizedItem.unitPrice = unitPrice;
          normalizedItem.subtotal = lineSubtotal;
          normalizedItem.taxRate = taxRate;
          normalizedItem.taxAmount = lineTax;
          normalizedItem.lineTotal = lineSubtotal + lineTax;
          subtotal += lineSubtotal;
          taxAmount += lineTax;
          orderItems.push(normalizedItem);
        } else if (normalizedAction === 'sold') {
          if (!itemContainerId) throw createHttpError('Select the container type to sell', 400);
          const container = await validateContainer(client, context.schema, itemContainerId);
          const containerProduct = container?.product_id
            ? await validateProduct(client, context.schema, container.product_id)
            : null;
          if (!container || !container.active || !containerProduct) {
            throw createHttpError('Associate an active product with this container before selling it', 400);
          }
          const unitPrice = routeMovementId
            ? Number(rawItem.routeUnitPrice)
            : Number(containerProduct.selling_price) || 0;
          if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
            throw createHttpError('The container sale has no valid pending amount', 400);
          }
          const routeTaxProduct = { ...containerProduct, selling_price: unitPrice };
          const taxRate = routeMovementId
            ? Number(rawItem.routeTaxRate)
            : getProductTaxRate(containerProduct);
          const lineSubtotal = routeMovementId
            ? Number(rawItem.routeSubtotal)
            : quantity * unitPrice;
          const lineTax = routeMovementId
            ? Math.round(Number(rawItem.routeUnitTaxAmount) * quantity * 100) / 100
            : Math.round(getProductTaxAmount(routeTaxProduct) * quantity * 100) / 100;
          normalizedItem.containerName = container.name;
          normalizedItem.productId = containerProduct.id;
          normalizedItem.productName = containerProduct.name || containerProduct.description;
          normalizedItem.categoryId = containerProduct.category_id || null;
          normalizedItem.code = containerProduct.code || containerProduct.sku || '';
          normalizedItem.unitPrice = unitPrice;
          normalizedItem.subtotal = lineSubtotal;
          normalizedItem.taxRate = taxRate;
          normalizedItem.taxAmount = lineTax;
          normalizedItem.lineTotal = lineSubtotal + lineTax;
          subtotal += lineSubtotal;
          taxAmount += lineTax;
          orderItems.push(normalizedItem);
        } else if (normalizedAction === 'gift') {
          const giftProductId = parseUuid(rawItem.productId);
          const giftProduct = giftProductId
            ? await validateProduct(client, context.schema, giftProductId)
            : null;
          if (!giftProduct) throw createHttpError('Promotion gift product not found', 404);
          if (itemContainerId) {
            const container = await validateContainer(client, context.schema, itemContainerId);
            if (!container || !container.active ||
                String(container.product_id) !== String(giftProduct.id)) {
              throw createHttpError('The selected container is not linked to the promotion gift product', 400);
            }
            normalizedItem.containerName = container.name;
          }
          normalizedItem.productId = giftProduct.id;
          normalizedItem.productName = giftProduct.name || giftProduct.description;
          normalizedItem.categoryId = giftProduct.category_id || null;
          normalizedItem.code = giftProduct.code || giftProduct.sku || '';
          const unitPrice = Number(giftProduct.selling_price) || 0;
          const taxRate = getProductTaxRate(giftProduct);
          const lineSubtotal = quantity * unitPrice;
          const lineTax = Math.round(getProductTaxAmount(giftProduct) * quantity * 100) / 100;
          normalizedItem.unitPrice = unitPrice;
          normalizedItem.subtotal = lineSubtotal;
          normalizedItem.taxRate = taxRate;
          normalizedItem.taxAmount = lineTax;
          normalizedItem.lineTotal = lineSubtotal + lineTax;
          subtotal += lineSubtotal;
          taxAmount += lineTax;
          orderItems.push(normalizedItem);
        } else {
          if (!itemContainerId) throw createHttpError('Select a container type for this movement', 400);
          const container = await validateContainer(client, context.schema, itemContainerId);
          if (!container || !container.active) throw createHttpError('Container not found', 404);
          normalizedItem.containerName = container.name;
        }

        normalizedCart.push(normalizedItem);
      }

      const giftItems = normalizedCart.filter(item => item.action === 'gift');
      if (giftItems.length > 0 && !hasDiscountList && discountAmount === 0 &&
          requestedDiscounts.length === 1) {
        discountAmount = giftItems.reduce((sum, item) => sum + item.subtotal, 0);
        requestedDiscounts[0].amount = discountAmount;
      }

      const requestedDiscountTotal = requestedDiscounts.reduce((sum, entry) => sum + entry.amount, 0);
      if (Math.abs(requestedDiscountTotal - discountAmount) > 0.01 ||
          (giftItems.length > 0 && requestedDiscounts.length === 0)) {
        throw createHttpError('Applied discounts do not match the sale total', 400);
      }

      let discountRows = [];
      if (requestedDiscounts.length > 0) {
        const result = await client.query(
          `SELECT id, name, type, value, applies_to, product_id, category_id,
                  description, min_amount, max_discount, min_quantity,
                  free_quantity, reward_product_id, code, is_active,
                  start_date, end_date, start_time, end_time, days_of_week,
                  usage_limit, used_count, customer_segment
           FROM ${context.schema}.${discountTable}
           WHERE id = ANY($1::uuid[])
           FOR UPDATE`,
          [requestedDiscounts.map(entry => entry.id)]
        );
        discountRows = result.rows;
        if (discountRows.length !== requestedDiscounts.length) {
          throw createHttpError('One or more selected discounts no longer exist', 400);
        }
      }

      const purchasedItems = orderItems.filter(item => item.action !== 'gift');
      const billableItems = purchasedItems.filter(item => item.routeMovementIds.length === 0);
      const billableSubtotal = billableItems.reduce((sum, item) => sum + item.subtotal, 0);
      const billableTaxAmount = billableItems.reduce((sum, item) => sum + item.taxAmount, 0);
      const activeDaysNow = new Date().getDay();
      const currentTime = new Date().toTimeString().slice(0, 5);
      const rowsById = new Map(discountRows.map(row => [String(row.id).toLowerCase(), row]));
      const regularExpectedAmounts = [];
      let giftExpectedTotal = 0;

      for (const entry of requestedDiscounts) {
        const discount = rowsById.get(String(entry.id).toLowerCase());
        if (!discount || !discount.is_active ||
            (discount.customer_segment && discount.customer_segment !== 'all')) {
          throw createHttpError('One or more selected discounts are not active', 400);
        }
        if ((discount.start_date && new Date(discount.start_date) > new Date()) ||
            (discount.end_date && new Date(discount.end_date) < new Date()) ||
            (discount.start_time && currentTime < String(discount.start_time).slice(0, 5)) ||
            (discount.end_time && currentTime > String(discount.end_time).slice(0, 5)) ||
            (discount.days_of_week?.length > 0 && !discount.days_of_week.includes(activeDaysNow))) {
          throw createHttpError('One or more selected discounts are outside their schedule', 400);
        }
        if (Number(discount.usage_limit) > 0 &&
            Number(discount.used_count || 0) >= Number(discount.usage_limit)) {
          throw createHttpError('One or more selected discounts reached their usage limit', 400);
        }
        if (discount.type === 'coupon' &&
            String(entry.code || '').trim().toUpperCase() !==
              String(discount.code || '').trim().toUpperCase()) {
          throw createHttpError('A selected coupon code is invalid', 400);
        }

        let productsList = [];
        const description = String(discount.description || '');
        if (description.startsWith('__MULTIPRODUCT__')) {
          try {
            const products = JSON.parse(description.slice('__MULTIPRODUCT__'.length));
            productsList = Array.isArray(products) ? products.map(item => String(item.id)) : [];
          } catch {
            productsList = [];
          }
        }
        const targetItems = purchasedItems.filter(item => {
          if (item.routeMovementIds.length > 0) return false;
          if (discount.applies_to === 'product') {
            return String(item.productId) === String(discount.product_id);
          }
          if (discount.applies_to === 'category') {
            return String(item.categoryId) === String(discount.category_id);
          }
          if (discount.applies_to === 'products_list') {
            return productsList.includes(String(item.productId));
          }
          return discount.applies_to === 'order';
        });
        const targetSubtotal = targetItems.reduce((sum, item) => sum + item.subtotal, 0);
        const targetQuantity = targetItems.reduce((sum, item) => sum + item.quantity, 0);
        const minimumAmount = Number(discount.min_amount) || 0;
        const minimumQuantity = Number(discount.min_quantity) || 0;
        if (targetSubtotal <= 0 || targetSubtotal < minimumAmount ||
            (minimumQuantity > 0 && targetQuantity < minimumQuantity)) {
          throw createHttpError('One or more selected discounts do not apply to these items', 400);
        }

        let expectedAmount = 0;
        const value = Number(discount.value) || 0;
        if (discount.type === 'percentage' ||
            (discount.type === 'bulk' && targetQuantity >= (minimumQuantity || 1))) {
          expectedAmount = targetSubtotal * value / 100;
        } else if (discount.type === 'fixed') {
          if (discount.applies_to === 'category' && description.startsWith('__FPPU__')) {
            const requestedTaxRate = Number(req.body.ivaRate);
            const taxRate = Number.isFinite(requestedTaxRate) && requestedTaxRate >= 0
              ? requestedTaxRate
              : 15;
            const targetPrice = value / (1 + taxRate / 100);
            expectedAmount = targetItems.reduce(
              (sum, item) => sum + Math.max(0, item.unitPrice - targetPrice) * item.quantity,
              0
            );
          } else {
            expectedAmount = Math.min(value, targetSubtotal);
          }
        } else if (discount.type === 'coupon') {
          expectedAmount = discount.applies_to === 'category' || discount.applies_to === 'products_list'
            ? targetSubtotal * value / 100
            : Math.min(value, targetSubtotal);
        } else if (discount.type === 'buy_x_get_y') {
          const minimum = Number(discount.min_quantity) || 2;
          const freeQuantity = Number(discount.free_quantity) || 1;
          if (discount.reward_product_id) {
            const promotionGifts = giftItems.filter(item =>
              String(item.discountId).toLowerCase() === String(entry.id).toLowerCase()
            );
            const expectedQuantity = Math.floor(targetQuantity / minimum) * freeQuantity;
            if (promotionGifts.length === 0 ||
                promotionGifts.some(item => String(item.productId) !== String(discount.reward_product_id)) ||
                promotionGifts.reduce((sum, item) => sum + item.quantity, 0) !== expectedQuantity) {
              throw createHttpError('Gift quantities do not match the selected promotion', 400);
            }
            expectedAmount = promotionGifts.reduce((sum, item) => sum + item.subtotal, 0);
            giftExpectedTotal += expectedAmount;
          } else if (discount.applies_to === 'category' && value > 0) {
            let freeUnits = Math.floor(targetQuantity / minimum) * freeQuantity;
            for (const item of [...targetItems].sort((a, b) => a.unitPrice - b.unitPrice)) {
              const units = Math.min(freeUnits, item.quantity);
              expectedAmount += item.unitPrice * units * value / 100;
              freeUnits -= units;
              if (freeUnits <= 0) break;
            }
          }
        } else {
          throw createHttpError('One or more selected discount types are unsupported', 400);
        }

        if (!(discount.type === 'buy_x_get_y' && discount.reward_product_id) &&
            Number(discount.max_discount) > 0) {
          expectedAmount = Math.min(expectedAmount, Number(discount.max_discount));
        }
        if (discount.type === 'buy_x_get_y' && discount.reward_product_id) {
          if (Math.abs(entry.amount - expectedAmount) > 0.01) {
            throw createHttpError('Gift discount does not match the gift product value', 400);
          }
        } else {
          regularExpectedAmounts.push({
            entry,
            amount: Math.round(expectedAmount * 100) / 100
          });
        }
      }

      const matchedGiftIds = new Set(requestedDiscounts
        .filter(entry => {
          const discount = rowsById.get(String(entry.id).toLowerCase());
          return discount?.type === 'buy_x_get_y' && discount.reward_product_id;
        })
        .map(entry => String(entry.id).toLowerCase()));
      if (giftItems.some(item =>
        !item.discountId || !matchedGiftIds.has(String(item.discountId).toLowerCase())
      )) {
        throw createHttpError('A gift item is missing its promotion', 400);
      }
      if (Math.abs(giftExpectedTotal - giftItems.reduce((sum, item) => sum + item.subtotal, 0)) > 0.01) {
        throw createHttpError('Gift items do not match the selected promotions', 400);
      }

      const regularExpectedTotal = regularExpectedAmounts.reduce((sum, item) => sum + item.amount, 0);
      const cappedRegularTotal = Math.min(billableSubtotal, regularExpectedTotal);
      const regularScale = regularExpectedTotal > 0 ? cappedRegularTotal / regularExpectedTotal : 1;
      let allocatedRegularTotal = 0;
      for (let index = 0; index < regularExpectedAmounts.length; index += 1) {
        const expected = regularExpectedAmounts[index];
        const isLast = index === regularExpectedAmounts.length - 1;
        const amount = isLast
          ? Math.round((cappedRegularTotal - allocatedRegularTotal) * 100) / 100
          : Math.round(expected.amount * regularScale * 100) / 100;
        allocatedRegularTotal += amount;
        if (Math.abs(expected.entry.amount - amount) > 0.01) {
          throw createHttpError('Applied discount amounts do not match their configuration', 400);
        }
      }
      const expectedTotalDiscount = Math.min(subtotal, giftExpectedTotal + cappedRegularTotal);
      if (Math.abs(expectedTotalDiscount - discountAmount) > 0.01) {
        throw createHttpError('Applied discounts do not match the sale discount', 400);
      }

      if (requestedDiscounts.length > 0) {
        await client.query(
          `UPDATE ${context.schema}.${discountTable}
           SET used_count = COALESCE(used_count, 0) + 1, updated_at = NOW()
           WHERE id = ANY($1::uuid[])`,
          [requestedDiscounts.map(entry => entry.id)]
        );
      }

      if (discountAmount > subtotal) {
        throw createHttpError('Discount cannot exceed the sale subtotal', 400);
      }
      const giftTaxAmount = giftItems.reduce((sum, item) => sum + item.taxAmount, 0);
      const regularDiscountTaxAmount = billableSubtotal > 0
        ? (billableTaxAmount * (cappedRegularTotal / billableSubtotal))
        : 0;
      const discountTaxAmount = giftTaxAmount + regularDiscountTaxAmount;
      const finalTaxAmount = Math.max(
        0,
        Math.round((taxAmount - discountTaxAmount) * 100) / 100
      );
      const total = Math.max(
        0,
        Math.round((subtotal - discountAmount + finalTaxAmount) * 100) / 100
      );
      if (orderItems.length === 0 || total <= 0) {
        throw createHttpError('Add a liquid or sold container product before charging', 400);
      }
      if (saleMode === 'credit' && paidAmount > total) {
        throw createHttpError('Initial payment cannot exceed the sale total', 400);
      }

      const resolvedPayments = saleMode === 'credit'
        ? (paidAmount > 0 ? [{ method: req.body.initialPaymentMethod || 'cash', amount: paidAmount,
          reference_number: req.body.initialPaymentReference || null }] : [])
        : payments;
      if (saleMode === 'normal') {
        if (resolvedPayments.length === 0) {
          if (paymentMethod === 'mixed') {
            throw createHttpError('Enter the amounts for each mixed payment method', 400);
          }
          resolvedPayments.push({ method: paymentMethod, amount: total });
        }
        const paidTotal = resolvedPayments.reduce((sum, entry) => {
          const amount = parseMoney(entry.amount);
          if (amount === null || !['cash', 'card', 'transfer'].includes(entry.method)) {
            throw createHttpError('Invalid payment details', 400);
          }
          return sum + amount;
        }, 0);
        if (Math.abs(paidTotal - total) > 0.01) {
          throw createHttpError('Payments must match the sale total', 400);
        }
      }
      const commercialStatus = getWaterCommercialStatus(saleMode, resolvedPayments);

      const counterResult = await client.query(
        `SELECT ${context.schema}.${standalone
          ? 'get_next_water_sale_number'
          : 'get_next_order_number'}() AS next_number`
      );
      const dailyNumber = counterResult.rows[0]?.next_number;
      if (!dailyNumber) throw createHttpError('Could not generate order number', 500);
      const datePrefix = new Date()
        .toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' })
        .replace(/-/g, '')
        .slice(2);
      const orderNumber = `${datePrefix}-${String(dailyNumber).padStart(3, '0')}`;

      const orderResult = await client.query(
        standalone
          ? `INSERT INTO ${context.schema}.water_sales
               (order_number, route_id, customer_id, created_by, branch_id, emission_point_id,
                product_id, container_id, cart, subtotal, tax_amount, discount_id,
                discount_amount, total, status, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11,
                     $12, $13, $14, $15, $16)
             RETURNING id, order_number`
          : `INSERT INTO ${context.schema}.pos_orders
               (order_number, order_type, status, customer_id, customer_name,
                subtotal, tax_rate, tax_amount, total, discount_id, discount_amount, created_by, branch_id,
                emission_point_id, notes, created_at, session_id, journey_id)
             VALUES ($1, 'takeout', $2, $3, $4, $5, 0, $6, $7, $8, $9, $10, $11, $12,
                     'Water POS', NOW(), $13, $14)
             RETURNING id, order_number`,
        standalone
          ? [
            orderNumber,
            targetRouteId,
            customerId,
            context.userId,
            context.branchId,
            context.emissionPointId,
            saleProductId,
            containerId,
            JSON.stringify(normalizedCart),
            subtotal,
            finalTaxAmount,
            discountId,
            discountAmount,
            total,
            commercialStatus,
            req.body.notes || null
          ]
          : [
            orderNumber,
            commercialStatus,
            customerId,
            customer.name,
            subtotal,
            finalTaxAmount,
            total,
            discountId,
            discountAmount,
            context.userId,
            context.branchId,
            context.emissionPointId,
            context.cashSessionId,
            context.journeyId
          ]
      );
      const order = orderResult.rows[0];

      let subtotalBeforeAppliedDiscount = subtotal;
      for (const entry of requestedDiscounts) {
        const discount = rowsById.get(String(entry.id).toLowerCase());
        const finalSubtotal = Math.max(0, subtotalBeforeAppliedDiscount - entry.amount);
        await client.query(
          standalone
            ? `INSERT INTO ${context.schema}.water_sale_discounts
                 (sale_id, discount_id, discount_name, discount_type, discount_value,
                  amount, original_subtotal, final_subtotal, coupon_code)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`
            : `INSERT INTO ${context.schema}.pos_order_discounts
                 (order_id, discount_id, discount_name, discount_type, discount_value,
                  amount, original_subtotal, final_subtotal, coupon_code)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            order.id,
            entry.id,
            discount.name,
            discount.type,
            discount.value,
            entry.amount,
            subtotalBeforeAppliedDiscount,
            finalSubtotal,
            entry.code || null
          ]
        );
        subtotalBeforeAppliedDiscount = finalSubtotal;
      }

      for (const item of orderItems) {
        await client.query(
          standalone
            ? `INSERT INTO ${context.schema}.water_sale_items
                 (sale_id, product_id, product_name, code, quantity,
                  unit_price, tax_rate, tax_amount, line_total, notes)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`
            : `INSERT INTO ${context.schema}.pos_order_items
                 (order_id, product_id, product_name, code, quantity,
                  unit_price, tax_rate, iva_amount, line_total, notes)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            order.id,
            item.productId,
            item.productName,
            item.code,
            item.quantity,
            item.unitPrice,
            item.taxRate,
            item.taxAmount,
            item.lineTotal,
            item.action
          ]
        );
      }

      for (const payment of resolvedPayments) {
        if (Number(payment.amount) <= 0) continue;
        await client.query(
          standalone
            ? `INSERT INTO ${context.schema}.water_sale_payments
                 (sale_id, payment_method, amount, reference_number, status, paid_at)
               VALUES ($1, $2, $3, $4, 'completed', NOW())`
            : `INSERT INTO ${context.schema}.pos_payments
                 (order_id, payment_method, amount, reference_number, session_id, status, paid_at)
               VALUES ($1, $2, $3, $4, $5, 'completed', NOW())`,
          standalone
          ? [order.id, payment.method, payment.amount, payment.reference_number || null]
          : [
            order.id,
            payment.method,
            payment.amount,
            payment.reference_number || null,
            context.cashSessionId
          ]
        );
      }

      let sale;
      if (standalone) {
        sale = { id: order.id, order_id: order.id, total };
      } else {
        const saleResult = await client.query(
          `INSERT INTO ${context.schema}.water_pos_sales
             (route_id, order_id, customer_id, created_by, branch_id, emission_point_id,
              product_id, container_id, cart, total, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 'paid')
           RETURNING id, order_id, total`,
          [
            targetRouteId,
            order.id,
            customerId,
            context.userId,
            context.branchId,
            context.emissionPointId,
            saleProductId,
            containerId,
            JSON.stringify(normalizedCart),
            total
          ]
        );
        sale = saleResult.rows[0];
      }

      const custodyItems = normalizedCart.filter(item => item.action === 'custody');
      let routeId = null;
      if (custodyItems.length > 0) {
        const { rows: routeRows } = await client.query(
          `INSERT INTO ${context.schema}.water_distribution_routes
             (customer_id, branch_id, status, opened_by, notes)
           VALUES ($1, $2, 'open', $3, $4)
           RETURNING id`,
          [
            customerId,
            context.branchId,
            context.userId,
            `Entrega asociada a orden ${orderNumber}`
          ]
        );
        routeId = routeRows[0].id;
        for (const item of custodyItems) {
          await client.query(
            `INSERT INTO ${context.schema}.water_distribution_route_items
               (route_id, container_id, quantity_sent)
             VALUES ($1, $2, $3)`,
            [routeId, item.containerId, item.quantity]
          );
        }
      }

      for (const item of normalizedCart) {
        if (!item.containerId) continue;
        if (item.routeMovementIds.length > 0) {
          const { rows: linkedMovements } = await client.query(
            standalone
              ? `UPDATE ${context.schema}.water_container_movements
                 SET sale_id = $1
                 WHERE id = ANY($2::uuid[])
                   AND route_id = $3
                   AND container_id = $4
                   AND movement_type IN ('sold', 'lost', 'broken', 'decommissioned')
                   AND sale_id IS NULL
                 RETURNING id`
              : `UPDATE ${context.schema}.water_container_movements
                 SET sale_id = $1, order_id = $2
                 WHERE id = ANY($3::uuid[])
                   AND route_id = $4
                   AND container_id = $5
                   AND movement_type IN ('sold', 'lost', 'broken', 'decommissioned')
                   AND sale_id IS NULL
                 RETURNING id`,
            standalone
              ? [sale.id, item.routeMovementIds, targetRouteId, item.containerId]
              : [sale.id, order.id, item.routeMovementIds, targetRouteId, item.containerId]
          );
          if (linkedMovements.length !== item.routeMovementIds.length) {
            throw createHttpError('A chargeable route container was already collected', 409);
          }
          continue;
        }
        if (item.action === 'custody' || item.action === 'sold') {
          if (!warehouseId) throw createHttpError('Select a warehouse for this container movement', 400);
          await changeLinkedProductStock(
            client,
            context,
            item.containerId,
            -item.quantity,
            warehouseId,
            item.action === 'sold'
              ? { type: 'water_distribution', id: order.id }
              : null
          );
        }
        if (item.action === 'refill' || item.action === 'return') {
          if (!warehouseId) throw createHttpError('Select a warehouse for this container movement', 400);
          await changeDistributorBalance(client, context, customerId, item.containerId, -item.quantity);
          await changeLinkedProductStock(client, context, item.containerId, item.quantity, warehouseId);
        } else if (item.action === 'custody') {
          await changeDistributorBalance(client, context, customerId, item.containerId, item.quantity);
        }

        const movementType = item.action === 'custody' ? 'dispatch'
          : item.action === 'sold' || item.action === 'gift' ? 'sold'
            : item.action === 'refill' ? 'refill'
              : item.action === 'return' ? 'return'
              : null;
        if (!movementType) continue;
        await client.query(
          standalone
            ? `INSERT INTO ${context.schema}.water_container_movements
                 (sale_id, route_id, warehouse_id, customer_id, container_id, movement_type,
                  quantity, unit_price, total_amount, created_by, branch_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`
            : `INSERT INTO ${context.schema}.water_container_movements
                 (sale_id, order_id, route_id, warehouse_id, customer_id, container_id, movement_type,
                  quantity, unit_price, total_amount, created_by, branch_id)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          standalone
            ? [
              sale.id,
              item.action === 'custody' ? routeId : null,
              warehouseId,
              customerId,
              item.containerId,
              movementType,
              item.quantity,
              item.action === 'sold' || item.action === 'gift' ? item.unitPrice : 0,
              item.action === 'sold' || item.action === 'gift' ? item.lineTotal : 0,
              context.userId || null,
              context.branchId
            ]
            : [
              sale.id,
              order.id,
              item.action === 'custody' ? routeId : null,
              warehouseId,
              customerId,
              item.containerId,
              movementType,
              item.quantity,
              item.action === 'sold' || item.action === 'gift' ? item.unitPrice : 0,
              item.action === 'sold' || item.action === 'gift' ? item.lineTotal : 0,
              context.userId || null,
              context.branchId
            ]
        );
      }

      if (storageMode === 'shared_pos' && !targetRouteId) {
        for (const item of orderItems) {
          if (item.action !== 'liquid' &&
              item.action !== 'gift' &&
              !(item.action === 'refill' && !item.containerId)) continue;
          await changeProductStockAtWarehouse(
            client,
            context,
            item.productId,
            -item.quantity,
            warehouseId,
            item.action === 'gift'
              ? 'Salida de producto por obsequio Water POS'
              : 'Venta de líquido Water POS',
            false,
            { type: 'water_distribution', id: order.id }
          );
        }
      }

      const containerReceivableBalance = routeContainerReceivables.reduce(
        (sum, receivable) => sum + Math.max(0, Number(receivable.receivable_balance) || 0),
        0
      );
      const containerPaymentSummary = await applyRouteContainerReceivablePayments(
        client,
        context,
        routeContainerReceivables,
        resolvedPayments,
        saleMode === 'credit' ? paidAmount : total,
        orderNumber
      );
      const newReceivableAmount = targetRouteId
        ? Math.max(0, total - containerReceivableBalance)
        : total;
      const newReceivablePaidAmount = saleMode === 'credit'
        ? Math.min(
          newReceivableAmount,
          Math.max(0, paidAmount - containerPaymentSummary.appliedAmount)
        )
        : 0;
      const newReceivableBalance = saleMode === 'credit'
        ? Math.max(0, newReceivableAmount - newReceivablePaidAmount)
        : 0;
      let saleReceivable = null;
      if (saleMode === 'credit' && newReceivableAmount > 0) {
        saleReceivable = await createReceivable({
          schemaName: context.schemaName,
          businessId: context.businessId,
          branchId: context.branchId,
          emissionPointId: context.emissionPointId,
          customerId,
          customerName: customer.name,
          amount: newReceivableAmount,
          dueDate: dueDate || null,
          sourceType: standalone ? 'water_sale' : 'water_pos_sale',
          sourceId: sale.id,
          orderNumber,
          description: 'Venta distribución de agua',
          notes: req.body.notes || null,
          client
        });
        if (newReceivablePaidAmount > 0) {
          const initialPayment = resolvedPayments.find(payment =>
            Number(payment.amount) > 0
          );
          await registerPayment({
            schemaName: context.schemaName,
            businessId: context.businessId,
            branchId: context.branchId,
            emissionPointId: context.emissionPointId,
            userId: context.userId,
            receivableId: saleReceivable.id,
            amount: newReceivablePaidAmount,
            method: initialPayment?.method || 'efectivo',
            reference: initialPayment?.reference_number || null,
            idempotencyKey: `water-sale:${orderNumber}:initial`,
            notes: `Pago inicial en venta Water POS ${orderNumber}`,
            client
          });
        }
      }

      const receivableBalance = Math.max(
        0,
        containerPaymentSummary.balanceAfter + newReceivableBalance
      );
      const receivable = saleMode === 'credit'
        ? {
          ...(saleReceivable || {}),
          amount: total,
          paid_amount: Math.max(0, total - receivableBalance),
          balance: receivableBalance,
          status: receivableBalance > 0 ? 'pending' : 'paid'
        }
        : null;
      const saleStatus = receivableBalance > 0 ? 'pending' : 'paid';
      if (!standalone && saleMode === 'credit' && saleStatus === 'paid') {
        await client.query(
          `UPDATE ${context.schema}.pos_orders
           SET status = 'paid', updated_at = NOW()
           WHERE id = $1 AND status <> 'paid'`,
          [order.id]
        );
      }
      await client.query(
        standalone
          ? `UPDATE ${context.schema}.water_sales SET status = $1 WHERE id = $2`
          : `UPDATE ${context.schema}.water_pos_sales SET status = $1 WHERE id = $2`,
        [saleStatus, sale.id]
      );
      if (shouldMarkWaterSaleInventoryProcessed(storageMode, targetRouteId)) {
        await client.query(
          `UPDATE ${context.schema}.pos_orders
           SET inventory_processed_at = NOW()
           WHERE id = $1 AND inventory_processed_at IS NULL`,
          [order.id]
        );
      }

      return {
        sale,
        orderNumber,
        routeId: targetRouteId || routeId,
        total,
        subtotal,
        taxAmount: finalTaxAmount,
        discountAmount,
        cart: normalizedCart,
        items: orderItems,
        receivable
      };
    });

    if (!result.idempotent && result.receivable &&
        Number(result.receivable.balance) > 0.005) {
      await notifyReceivableCreated({
        schemaName: context.schemaName,
        receivable: result.receivable
      });
    }
    emitWaterChange(context, 'water_sales', 'registered', {
      saleId: result.sale?.id,
      orderNumber: result.orderNumber
    });
    res.status(result.idempotent ? 200 : 201).json(
      successResponse(result, result.idempotent ? 'Route already collected' : 'Water POS sale registered')
    );
  } catch (error) {
    if (error.statusCode) {
      return res.status(error.statusCode).json(errorResponse(error.message, error.statusCode));
    }
    next(error);
  }
}
