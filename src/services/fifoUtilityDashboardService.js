import { query } from '../config/database.js';
import { getPeriodProfitTotals } from './reportProfitService.js';
import { getOrderProductCosts } from './salesCostService.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';

const ECUADOR_TIME_ZONE = 'America/Guayaquil';
const WASTE_MOVEMENT_TYPES = ['waste_out'];

function roundMoney(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function productKey(productId) {
  return String(productId);
}

function isValidUnitCost(value) {
  const cost = Number(value);
  return value !== null && value !== undefined &&
    Number.isFinite(cost) && cost >= 0;
}

export async function getFifoUtilityDashboard({
  schemaName,
  from,
  to,
  branchId = null,
  productId = null,
  dbQuery = query,
  getCosts = getOrderProductCosts,
  getProfitTotals = getPeriodProfitTotals,
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw new Error('Invalid tenant schema for FIFO utility dashboard');
  if (!from || !to || from > to) {
    const error = new Error('Un rango de fechas válido es requerido');
    error.status = 400;
    throw error;
  }

  const salesResult = await dbQuery(
    `SELECT
       o.id AS order_id,
       (sale_movement.created_at AT TIME ZONE '${ECUADOR_TIME_ZONE}')::date AS date,
       oi.product_id,
       COALESCE(oi.product_name, p.name) AS product_name,
       SUM(oi.quantity)::numeric AS quantity,
       SUM(oi.line_total)::numeric AS sales
     FROM ${schema}.pos_orders o
     JOIN ${schema}.pos_order_items oi ON oi.order_id = o.id
     JOIN ${schema}.products p ON p.id = oi.product_id
     JOIN LATERAL (
       SELECT
         MIN(im.created_at) AS created_at,
         CASE
           WHEN BOOL_OR(im.reference_type = 'pos_order') THEN 'pos_order'
           ELSE 'cash_journey'
         END AS reference_type,
         EXISTS (
           SELECT 1
           FROM ${schema}.inventory_movements legacy
           LEFT JOIN ${schema}.warehouses legacy_warehouse
             ON legacy_warehouse.id = legacy.warehouse_id
           WHERE legacy.product_id = oi.product_id
             AND legacy.reference_id = o.id::text
             AND legacy.reference_type IS NULL
             AND legacy.applied = TRUE
             AND legacy.type IN ('sale', 'venta')
             AND ($3::integer IS NULL OR legacy_warehouse.branch_id = $3)
         ) AS has_legacy_movement
       FROM ${schema}.inventory_movements im
       LEFT JOIN ${schema}.warehouses w ON w.id = im.warehouse_id
       WHERE im.product_id = oi.product_id
         AND im.applied = TRUE
         AND im.type IN ('sale', 'venta')
         AND im.reference_type IN ('pos_order', 'cash_journey')
         AND (
           (im.reference_type = 'pos_order' AND im.reference_id = o.id::text)
           OR (
             im.reference_type = 'cash_journey'
             AND o.journey_id IS NOT NULL
             AND im.reference_id = o.journey_id::text
           )
         )
         AND (im.created_at AT TIME ZONE '${ECUADOR_TIME_ZONE}')::date
           BETWEEN $1::date AND $2::date
         AND ($3::integer IS NULL OR w.branch_id = $3)
     ) sale_movement ON sale_movement.created_at IS NOT NULL
     WHERE o.status = 'paid'
       AND ($3::integer IS NULL OR o.branch_id = $3)
       AND ($4::uuid IS NULL OR oi.product_id = $4::uuid)
     GROUP BY o.id,
              (sale_movement.created_at AT TIME ZONE '${ECUADOR_TIME_ZONE}')::date,
              sale_movement.reference_type,
              sale_movement.has_legacy_movement,
              oi.product_id,
              COALESCE(oi.product_name, p.name)
     ORDER BY date, product_name, oi.product_id`,
    [from, to, branchId, productId]
  );
  const orderIds = [...new Set(salesResult.rows.map(row => row.order_id))];
  const orderCosts = await getCosts(schemaName, orderIds, dbQuery);
  const costByOrderProduct = new Map(
    orderCosts.map(cost => [`${cost.order_id}:${cost.product_id}`, cost])
  );

  const salesByDate = new Map();
  const salesByProduct = new Map();
  let totalSales = 0;
  let verifiedFifoCost = 0;
  let verifiedCostRows = 0;
  const unavailableSalesCostRows = [];
  const productNames = new Map();

  for (const row of salesResult.rows) {
    const sales = Number(row.sales) || 0;
    const quantity = Number(row.quantity) || 0;
    const cost = costByOrderProduct.get(`${row.order_id}:${row.product_id}`);
    const hasMatchingCostSource =
      (row.reference_type === 'pos_order' && cost?.cost_source === 'order') ||
      (row.reference_type === 'cash_journey' && cost?.cost_source === 'cash_journey');
    const hasCost = hasMatchingCostSource &&
      row.has_legacy_movement !== true &&
      cost?.status === 'available' &&
      Number.isFinite(Number(cost.total_cost)) &&
      Number(cost.total_cost) >= 0;
    const fifoCost = hasCost ? Number(cost.total_cost) : null;
    const dateSummary = salesByDate.get(row.date) || {
      date: row.date,
      sales: 0,
      fifoCost: 0,
      verifiedCostRows: 0,
      unavailableCostRows: 0,
    };
    const productSummary = salesByProduct.get(productKey(row.product_id)) || {
      productId: row.product_id,
      productName: row.product_name || 'Producto',
      quantity: 0,
      sales: 0,
      fifoCost: 0,
      verifiedCostRows: 0,
      unavailableCostRows: 0,
    };

    dateSummary.sales += sales;
    productSummary.quantity += quantity;
    productSummary.sales += sales;
    totalSales += sales;
    if (hasCost) {
      dateSummary.fifoCost += fifoCost;
      dateSummary.verifiedCostRows += 1;
      productSummary.fifoCost += fifoCost;
      productSummary.verifiedCostRows += 1;
      verifiedFifoCost += fifoCost;
      verifiedCostRows += 1;
    } else {
      dateSummary.unavailableCostRows += 1;
      productSummary.unavailableCostRows += 1;
      unavailableSalesCostRows.push({
        orderId: row.order_id,
        productId: row.product_id,
        productName: row.product_name || 'Producto',
        reason: row.has_legacy_movement === true
          ? 'La orden también tiene movimientos sin reference_type; no se puede atribuir un costo FIFO sin ambigüedad.'
          : cost?.reason || (hasMatchingCostSource
            ? 'No se encontró un costo FIFO verificable vinculado a la venta.'
            : 'El costo FIFO no corresponde a la referencia de inventario vinculada a esta venta.'),
      });
    }

    salesByDate.set(row.date, dateSummary);
    salesByProduct.set(productKey(row.product_id), productSummary);
    productNames.set(productKey(row.product_id), row.product_name || 'Producto');
  }

  const wasteResult = await dbQuery(
    `SELECT
       im.id AS movement_id,
       im.product_id,
       p.name AS product_name,
       im.type,
       im.quantity,
       im.unit_cost,
       (im.created_at AT TIME ZONE '${ECUADOR_TIME_ZONE}')::date AS date
     FROM ${schema}.inventory_movements im
     LEFT JOIN ${schema}.products p ON p.id = im.product_id
     LEFT JOIN ${schema}.warehouses w ON w.id = im.warehouse_id
     WHERE im.applied = TRUE
       AND im.quantity < 0
       AND (im.created_at AT TIME ZONE '${ECUADOR_TIME_ZONE}')::date
         BETWEEN $1::date AND $2::date
       AND ($3::integer IS NULL OR w.branch_id = $3)
       AND ($4::uuid IS NULL OR im.product_id = $4::uuid)
       AND im.type = ANY($5::text[])
     ORDER BY date, product_name, im.id`,
    [from, to, branchId, productId, WASTE_MOVEMENT_TYPES]
  );
  const wasteByDate = new Map();
  const wasteByProduct = new Map();
  const unavailableWasteCostRows = [];
  let totalWasteQuantity = 0;
  let verifiedWasteCost = 0;

  for (const row of wasteResult.rows) {
    const quantity = Math.abs(Number(row.quantity));
    const hasCost = Number.isFinite(quantity) && quantity > 0 &&
      isValidUnitCost(row.unit_cost);
    const cost = hasCost ? quantity * Number(row.unit_cost) : null;
    const dateSummary = wasteByDate.get(row.date) || {
      date: row.date,
      quantity: 0,
      fifoCost: 0,
      unavailableCostRows: 0,
    };
    const productSummary = wasteByProduct.get(productKey(row.product_id)) || {
      productId: row.product_id,
      productName: row.product_name || 'Producto',
      quantity: 0,
      fifoCost: 0,
      unavailableCostRows: 0,
    };

    totalWasteQuantity += Number.isFinite(quantity) ? quantity : 0;
    dateSummary.quantity += Number.isFinite(quantity) ? quantity : 0;
    productSummary.quantity += Number.isFinite(quantity) ? quantity : 0;
    if (hasCost) {
      verifiedWasteCost += cost;
      dateSummary.fifoCost += cost;
      productSummary.fifoCost += cost;
    } else {
      dateSummary.unavailableCostRows += 1;
      productSummary.unavailableCostRows += 1;
      unavailableWasteCostRows.push({
        movementId: row.movement_id,
        productId: row.product_id,
        productName: row.product_name || 'Producto',
        reason: 'El movimiento de merma no tiene un unit_cost FIFO válido.',
      });
    }
    wasteByDate.set(row.date, dateSummary);
    wasteByProduct.set(productKey(row.product_id), productSummary);
    productNames.set(productKey(row.product_id), row.product_name || 'Producto');
  }

  const inventoryResult = await dbQuery(
    `SELECT
       fl.product_id,
       p.name AS product_name,
       p.selling_price,
       SUM(fl.remaining_quantity)::numeric AS remaining_quantity,
       SUM(
         CASE
           WHEN fl.unit_cost IS NOT NULL AND fl.unit_cost >= 0
           THEN fl.remaining_quantity * fl.unit_cost
           ELSE 0
         END
       )::numeric AS verified_fifo_value,
       COUNT(*) FILTER (
         WHERE fl.unit_cost IS NULL OR fl.unit_cost < 0
       )::integer AS invalid_cost_lots
     FROM ${schema}.fifo_lots fl
     JOIN ${schema}.products p ON p.id = fl.product_id
     LEFT JOIN ${schema}.warehouses w ON w.id = fl.warehouse_id
     WHERE fl.remaining_quantity > 0
       AND ($1::integer IS NULL OR w.branch_id = $1)
       AND ($2::uuid IS NULL OR fl.product_id = $2::uuid)
     GROUP BY fl.product_id, p.name, p.selling_price
     ORDER BY p.name, fl.product_id`,
    [branchId, productId]
  );
  const inventoryRows = [...inventoryResult.rows];
  if (productId && inventoryRows.length === 0) {
    const selectedProductResult = await dbQuery(
      `SELECT id AS product_id, name AS product_name, selling_price
       FROM ${schema}.products
       WHERE id = $1::uuid`,
      [productId]
    );
    if (selectedProductResult.rows.length > 0) {
      const selectedProduct = selectedProductResult.rows[0];
      inventoryRows.push({
        ...selectedProduct,
        remaining_quantity: 0,
        verified_fifo_value: 0,
        invalid_cost_lots: 0,
        no_fifo_stock: true,
      });
    }
  }
  const unsoldProducts = inventoryRows.map(row => {
    const remainingQuantity = Number(row.remaining_quantity);
    const fifoValue = Number(row.verified_fifo_value);
    const price = row.selling_price == null ? NaN : Number(row.selling_price);
    const invalidCostLots = Number(row.invalid_cost_lots) || 0;
    let reason = null;
    if (row.no_fifo_stock) {
      reason = 'No hay lotes FIFO con stock restante para este producto.';
    } else if (!Number.isFinite(remainingQuantity) || remainingQuantity <= 0) {
      reason = 'La cantidad FIFO restante no es válida.';
    } else if (invalidCostLots > 0) {
      reason = 'Uno o más lotes con stock tienen un costo FIFO no válido.';
    } else if (!Number.isFinite(fifoValue) || fifoValue < 0) {
      reason = 'El valor FIFO restante no es válido.';
    } else if (!Number.isFinite(price) || price <= 0) {
      reason = 'El producto no tiene un precio de venta vigente válido.';
    }
    const available = reason == null;
    const averageFifoCost = available ? fifoValue / remainingQuantity : null;
    const potentialProfit = available
      ? remainingQuantity * (price - averageFifoCost)
      : null;
    productNames.set(productKey(row.product_id), row.product_name || 'Producto');
    return {
      productId: row.product_id,
      productName: row.product_name || 'Producto',
      remainingQuantity,
      currentPrice: Number.isFinite(price) ? price : null,
      fifoValue: available ? roundMoney(fifoValue) : null,
      averageFifoCost: available ? Number(averageFifoCost.toFixed(4)) : null,
      potentialProfit: available ? roundMoney(potentialProfit) : null,
      available,
      reason,
    };
  });

  const productOptionsResult = await dbQuery(
    `SELECT id AS product_id, name AS product_name
     FROM ${schema}.products
     WHERE is_active = TRUE
     ORDER BY name, id`
  );
  const productOptions = new Map();
  for (const row of productOptionsResult.rows) {
    productOptions.set(productKey(row.product_id), {
      value: String(row.product_id),
      label: row.product_name || 'Producto',
    });
  }
  for (const [id, name] of productNames) {
    if (!productOptions.has(id)) {
      productOptions.set(id, { value: id, label: name });
    }
  }

  const utility = await getProfitTotals({
    schemaName,
    from,
    to,
    branchId,
    dbQuery,
  });
  const dailySales = [...salesByDate.values()].map(row => ({
    ...row,
    sales: roundMoney(row.sales),
    fifoCost: roundMoney(row.fifoCost),
  }));
  const dailyWaste = [...wasteByDate.values()].map(row => ({
    ...row,
    fifoCost: roundMoney(row.fifoCost),
  }));
  const saleProducts = [...salesByProduct.values()].map(row => ({
    ...row,
    sales: roundMoney(row.sales),
    fifoCost: roundMoney(row.fifoCost),
  }));
  const wasteProducts = [...wasteByProduct.values()].map(row => ({
    ...row,
    fifoCost: roundMoney(row.fifoCost),
  }));
  const availablePotentialProfit = unsoldProducts
    .filter(product => product.available)
    .reduce((sum, product) => sum + product.potentialProfit, 0);

  return {
    from,
    to,
    filters: { branchId, productId },
    utility,
    sales: {
      total: roundMoney(totalSales),
      fifoCost: roundMoney(verifiedFifoCost),
      verifiedCostRows,
      unavailableCostRows: unavailableSalesCostRows.length,
      unavailableCostDetails: unavailableSalesCostRows,
      byDate: dailySales,
      byProduct: saleProducts,
    },
    waste: {
      quantity: Number(totalWasteQuantity.toFixed(3)),
      fifoCost: roundMoney(verifiedWasteCost),
      unavailableCostRows: unavailableWasteCostRows.length,
      unavailableCostDetails: unavailableWasteCostRows,
      byDate: dailyWaste,
      byProduct: wasteProducts,
    },
    inventory: {
      remainingQuantity: Number(unsoldProducts
        .reduce((sum, product) => sum + product.remainingQuantity, 0)
        .toFixed(3)),
      potentialProfit: roundMoney(availablePotentialProfit),
      unavailableProducts: unsoldProducts.filter(product => !product.available).length,
      products: unsoldProducts,
    },
    productOptions: [...productOptions.values()],
  };
}
