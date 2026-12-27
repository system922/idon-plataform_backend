import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { reconcileFifoAllocationCosts } from '../utils/fifoAllocationCost.js';

const FIFO_EPSILON = 0.0005;
const ALLOCATION_RECONCILIATION_TOLERANCE = 0.0001;

function costError(message) {
  const error = new Error(message);
  error.status = 422;
  error.code = 'FIFO_COST_INVALID';
  return error;
}

async function planRawMaterialFifoLots({
  client,
  schema,
  rawMaterialId,
  warehouseId,
  quantity
}) {
  const requested = Number(quantity);
  if (!rawMaterialId ||
      !Number.isSafeInteger(Number(warehouseId)) || Number(warehouseId) <= 0 ||
      !Number.isFinite(requested) || requested <= 0) {
    throw new Error('A valid raw material, warehouse, and positive quantity are required');
  }

  const lots = await client.query(
    `SELECT id, remaining_quantity, unit_cost, purchase_date::text AS purchase_date
     FROM ${schema}.raw_material_fifo_lots
     WHERE raw_material_id = $1
       AND warehouse_id = $2
       AND remaining_quantity > 0
     ORDER BY purchase_date ASC, created_at ASC, id ASC
     FOR UPDATE`,
    [rawMaterialId, warehouseId]
  );

  let available = 0;
  for (const lot of lots.rows) {
    const lotQuantity = Number(lot.remaining_quantity);
    if (!Number.isFinite(lotQuantity) || lotQuantity <= 0) {
      throw new Error(`Cantidad FIFO inválida para la capa de materia prima ${lot.id}`);
    }
    available += lotQuantity;
  }
  if (available + FIFO_EPSILON < requested) {
    const error = new Error(`Stock FIFO insuficiente para la materia prima ${rawMaterialId}`);
    error.status = 409;
    throw error;
  }

  let remaining = requested;
  let totalCost = 0;
  const usedLots = [];
  const updates = [];
  for (const lot of lots.rows) {
    if (remaining <= FIFO_EPSILON) break;

    const lotQuantity = Number(lot.remaining_quantity);
    const unitCost = lot.unit_cost == null ? NaN : Number(lot.unit_cost);
    if (!Number.isFinite(unitCost) || unitCost < 0) {
      throw costError(`Costo FIFO inválido para la capa de materia prima ${lot.id}`);
    }

    const taken = Math.min(lotQuantity, remaining);
    totalCost += taken * unitCost;
    remaining -= taken;
    updates.push({
      lotId: lot.id,
      remainingQuantity: Math.max(0, lotQuantity - taken)
    });
    usedLots.push({
      lotId: lot.id,
      quantity: taken,
      unitCost,
      purchaseDate: lot.purchase_date
    });
  }

  if (remaining > FIFO_EPSILON) {
    const error = new Error(`Stock FIFO insuficiente para la materia prima ${rawMaterialId}`);
    error.status = 409;
    throw error;
  }

  const averageCost = totalCost / requested;
  if (!Number.isFinite(totalCost) || totalCost < 0 ||
      !Number.isFinite(averageCost) || averageCost < 0) {
    throw costError(`Costo FIFO inválido para la materia prima ${rawMaterialId}`);
  }

  return {
    result: {
      quantity: requested,
      totalCost,
      averageCost,
      usedLots
    },
    updates
  };
}

export async function persistProductionBatchItemFifoAllocations({
  client,
  schema: tenantSchema,
  productionBatchItemId,
  quantity,
  totalCost,
  usedLots
}) {
  const schema = quoteTenantSchema(tenantSchema);
  const expectedQuantity = Number(quantity);
  const expectedCost = Number(totalCost);
  if (!schema || !productionBatchItemId ||
      !Number.isFinite(expectedQuantity) || expectedQuantity <= 0 ||
      !Number.isFinite(expectedCost) || expectedCost < 0 ||
      !Array.isArray(usedLots) || usedLots.length === 0) {
    throw new Error('Production FIFO allocations require a valid item, quantity, cost, and used lots');
  }

  const normalizedLots = usedLots.map(lot => {
    const lotQuantity = Number(lot.quantity);
    const unitCost = lot.unitCost == null ? NaN : Number(lot.unitCost);
    if (!lot.lotId || !Number.isFinite(lotQuantity) || lotQuantity <= 0 ||
        !Number.isFinite(unitCost) || unitCost < 0) {
      throw costError(`Costo o cantidad inválida para la capa FIFO ${lot.lotId || ''}`);
    }
    return { lotId: lot.lotId, quantity: lotQuantity, unitCost };
  });

  const usedQuantity = normalizedLots.reduce((sum, lot) => sum + lot.quantity, 0);
  if (Math.abs(usedQuantity - expectedQuantity) > ALLOCATION_RECONCILIATION_TOLERANCE) {
    throw new Error('La cantidad de asignaciones FIFO no reconcilia con la materia prima producida');
  }

  const allocationCosts = reconcileFifoAllocationCosts(normalizedLots, expectedCost);
  for (const [index, lot] of normalizedLots.entries()) {
    const allocationCost = allocationCosts[index];
    if (!Number.isFinite(allocationCost) || allocationCost < 0) {
      throw costError(`Costo FIFO inválido para la capa de materia prima ${lot.lotId}`);
    }
    await client.query(
      `INSERT INTO ${schema}.production_batch_item_fifo_allocations (
         production_batch_item_id, raw_material_fifo_lot_id, quantity, unit_cost, total_cost
       )
       VALUES ($1, $2, $3, $4, $5)`,
      [productionBatchItemId, lot.lotId, lot.quantity, lot.unitCost, allocationCost]
    );
  }

  const reconciliation = await client.query(
    `SELECT pbi.quantity AS expected_quantity,
            pbi.total_cost AS expected_total_cost,
            COALESCE(SUM(a.quantity), 0)::numeric AS allocated_quantity,
            COALESCE(SUM(a.total_cost), 0)::numeric AS allocated_total_cost
     FROM ${schema}.production_batch_items pbi
     LEFT JOIN ${schema}.production_batch_item_fifo_allocations a
       ON a.production_batch_item_id = pbi.id
     WHERE pbi.id = $1
     GROUP BY pbi.id`,
    [productionBatchItemId]
  );
  const row = reconciliation.rows[0];
  const expectedQuantityValue = Number(row?.expected_quantity);
  const allocatedQuantityValue = Number(row?.allocated_quantity);
  const expectedCostValue = Number(row?.expected_total_cost);
  const allocatedCostValue = Number(row?.allocated_total_cost);
  if (!Number.isFinite(expectedQuantityValue) ||
      !Number.isFinite(allocatedQuantityValue) ||
      !Number.isFinite(expectedCostValue) ||
      !Number.isFinite(allocatedCostValue) ||
      Math.abs(expectedQuantityValue - allocatedQuantityValue) >
        ALLOCATION_RECONCILIATION_TOLERANCE ||
      Math.abs(expectedCostValue - allocatedCostValue) >
        ALLOCATION_RECONCILIATION_TOLERANCE) {
    throw new Error(
      `Las asignaciones FIFO no reconcilian con el detalle de producción (cantidad: ${
        allocatedQuantityValue
      }/${expectedQuantityValue}, costo: ${allocatedCostValue}/${expectedCostValue})`
    );
  }
}

async function persistRawMaterialFifoPlans(client, schema, plans) {
  for (const plan of plans) {
    for (const lot of plan.updates) {
      await client.query(
        `UPDATE ${schema}.raw_material_fifo_lots
         SET remaining_quantity = $1, updated_at = NOW()
         WHERE id = $2`,
        [lot.remainingQuantity, lot.lotId]
      );
    }
  }
}

export async function consumeRawMaterialFifoLots(options) {
  const schema = quoteTenantSchema(options.schema);
  if (!schema) throw new Error('Invalid tenant schema');
  const plan = await planRawMaterialFifoLots({
    ...options,
    schema
  });
  await persistRawMaterialFifoPlans(options.client, schema, [plan]);
  return plan.result;
}

export async function consumeRawMaterialFifoRequirements({
  client,
  schema: tenantSchema,
  warehouseId,
  requirements
}) {
  const schema = quoteTenantSchema(tenantSchema);
  if (!schema || !Array.isArray(requirements) || requirements.length === 0) {
    throw new Error('A valid tenant schema and raw-material requirements are required');
  }

  const plans = [];
  for (const requirement of requirements) {
    plans.push(await planRawMaterialFifoLots({
      client,
      schema,
      rawMaterialId: requirement.raw_material_id,
      warehouseId,
      quantity: requirement.quantity
    }));
  }
  await persistRawMaterialFifoPlans(client, schema, plans);
  return plans.map(plan => plan.result);
}

export async function transferRawMaterialFifoLots({
  client,
  schema: tenantSchema,
  rawMaterialId,
  fromWarehouseId,
  toWarehouseId,
  quantity,
  referenceId
}) {
  const schema = quoteTenantSchema(tenantSchema);
  if (!schema || !referenceId || Number(fromWarehouseId) === Number(toWarehouseId)) {
    throw new Error('A valid tenant schema, transfer reference, and two different warehouses are required');
  }

  const plan = await planRawMaterialFifoLots({
    client,
    schema,
    rawMaterialId,
    warehouseId: fromWarehouseId,
    quantity
  });
  await persistRawMaterialFifoPlans(client, schema, [plan]);

  for (const lot of plan.result.usedLots) {
    await client.query(
      `INSERT INTO ${schema}.raw_material_fifo_lots (
         raw_material_id, warehouse_id, quantity, remaining_quantity,
         unit_cost, purchase_date, source_reference
       )
       VALUES ($1, $2, $3, $3, $4, $5, $6)`,
      [
        rawMaterialId,
        toWarehouseId,
        lot.quantity,
        lot.unitCost,
        lot.purchaseDate,
        `stock_transfer:${referenceId}:${lot.lotId}`
      ]
    );
  }

  return plan.result;
}
