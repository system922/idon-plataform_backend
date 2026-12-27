import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { createLowStockNotification } from './lowStockNotificationService.js';

const STOCK_EPSILON = 0.0005;

function assertTenantSchema(schema) {
  const quotedSchema = quoteTenantSchema(schema);
  if (!quotedSchema) throw new Error('Invalid tenant schema');
  return quotedSchema;
}

function inventoryConflict(message) {
  const error = new Error(message);
  error.status = 409;
  return error;
}

function toFiniteNumber(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${label} must be a finite number`);
  return number;
}

function validateQuantity(value) {
  if (Math.abs(value * 1000 - Math.round(value * 1000)) > 1e-8) {
    throw new Error('Stock changes support at most three decimal places');
  }
}

async function lockActiveWarehouse(client, schema, warehouseId) {
  const result = await client.query(
    `SELECT id, type, branch_id, active
     FROM ${schema}.warehouses
     WHERE id = $1 AND active = TRUE
     FOR SHARE`,
    [warehouseId]
  );
  if (!result.rows.length) {
    throw inventoryConflict('La bodega no existe o está inactiva');
  }
  return result.rows[0];
}

export async function validateWarehouseForBranch(client, {
  schema: tenantSchema,
  warehouseId,
  branchId = null,
  allowCentral = false
}) {
  const schema = assertTenantSchema(tenantSchema);
  if (!Number.isSafeInteger(Number(warehouseId)) || Number(warehouseId) <= 0) {
    throw inventoryConflict('Una bodega válida es requerida');
  }
  const warehouse = await lockActiveWarehouse(client, schema, Number(warehouseId));
  const warehouseBranchId = warehouse.branch_id == null ? null : Number(warehouse.branch_id);

  if (warehouse.type === 'CENTRAL') {
    if (!allowCentral || branchId != null) {
      throw inventoryConflict('La bodega central no puede usarse en operaciones de sucursal');
    }
    return warehouse;
  }

  if (branchId == null) {
    if (warehouse.type === 'SUCURSAL') {
      throw inventoryConflict('Una bodega de sucursal requiere contexto de sucursal');
    }
    return warehouse;
  }

  const normalizedBranchId = Number(branchId);
  if (!Number.isSafeInteger(normalizedBranchId) || normalizedBranchId <= 0) {
    throw inventoryConflict('Un contexto de sucursal válido es requerido');
  }
  if (warehouse.type === 'SUCURSAL' && warehouseBranchId !== normalizedBranchId) {
    throw inventoryConflict('La bodega no pertenece a la sucursal seleccionada');
  }
  if (warehouse.type === 'ADICIONAL' && warehouseBranchId !== null &&
      warehouseBranchId !== normalizedBranchId) {
    throw inventoryConflict('La bodega adicional no pertenece a la sucursal seleccionada');
  }
  return warehouse;
}

function assertLegacyBalance(total, assigned, label) {
  const legacyBalance = total - assigned;
  if (legacyBalance < -STOCK_EPSILON) {
    throw inventoryConflict(
      `El agregado de ${label} es menor que las existencias asignadas a bodegas; requiere conciliación`
    );
  }
  return Math.max(0, legacyBalance);
}

function calculateWeightedCost(currentQuantity, currentCost, delta, unitCost, nextQuantity) {
  if (delta <= 0 || nextQuantity <= 0) return currentCost;
  const incomingCost = unitCost == null ? currentCost : toFiniteNumber(unitCost, 'unitCost');
  if (incomingCost < 0) throw new Error('unitCost must not be negative');
  return ((currentQuantity * currentCost) + (delta * incomingCost)) / nextQuantity;
}

/**
 * Apply one location movement and its aggregate update. The caller must pass
 * the same PostgreSQL client that owns the surrounding transaction.
 */
export async function changeProductStock(client, {
  schema: tenantSchema,
  productId,
  warehouseId,
  delta,
  unitCost = null,
  updateAggregateCost = true,
  branchId = null,
  allowCentral = false
}) {
  const schema = assertTenantSchema(tenantSchema);
  const movement = toFiniteNumber(delta, 'delta');
  validateQuantity(movement);
  if (!Number.isSafeInteger(Number(warehouseId)) || Number(warehouseId) <= 0 || movement === 0) {
    throw new Error('A valid warehouse and non-zero stock change are required');
  }

  await validateWarehouseForBranch(client, {
    schema: tenantSchema,
    warehouseId,
    branchId,
    allowCentral
  });
  const productResult = await client.query(
    `SELECT id, stock, unit_cost, name, code, min_stock
     FROM ${schema}.products
     WHERE id = $1
     FOR UPDATE`,
    [productId]
  );
  if (!productResult.rows.length) throw inventoryConflict('Producto no encontrado');

  const product = productResult.rows[0];
  const currentTotal = Number(product.stock || 0);
  const minimumStock = Number(product.min_stock || 0);
  const currentCost = Number(product.unit_cost || 0);
  const locationResult = await client.query(
    `SELECT warehouse_id, quantity
     FROM ${schema}.product_stock
     WHERE product_id = $1
       AND (warehouse_id IS NOT NULL OR branch_id IS NOT NULL)
     ORDER BY warehouse_id
     FOR UPDATE`,
    [productId]
  );
  const assignedTotal = locationResult.rows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
  const location = locationResult.rows.find(row => Number(row.warehouse_id) === Number(warehouseId));
  const currentLocation = Number(location?.quantity || 0);
  const nextLocation = currentLocation + movement;
  if (nextLocation < -STOCK_EPSILON) {
    throw inventoryConflict(`Stock insuficiente en la bodega para ${product.name || productId}`);
  }
  const normalizedNextLocation = Math.max(0, nextLocation);
  const normalizedNextTotal = Math.max(0, assignedTotal + movement);
  const effectiveUnitCost = unitCost == null ? currentCost : unitCost;
  const nextCost = updateAggregateCost
    ? calculateWeightedCost(currentTotal, currentCost, movement, effectiveUnitCost, normalizedNextTotal)
    : currentCost;

  if (movement > 0) {
    await client.query(
      `INSERT INTO ${schema}.product_stock AS existing_stock
         (product_id, warehouse_id, quantity, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (warehouse_id, product_id) WHERE warehouse_id IS NOT NULL
       DO UPDATE SET quantity = $3, updated_at = NOW()`,
      [productId, warehouseId, normalizedNextLocation]
    );
  } else {
    const updatedLocation = await client.query(
      `UPDATE ${schema}.product_stock
       SET quantity = $1, updated_at = NOW()
       WHERE product_id = $2 AND warehouse_id = $3
       RETURNING quantity`,
      [normalizedNextLocation, productId, warehouseId]
    );
    if (!updatedLocation.rowCount) throw inventoryConflict('No existe stock en la bodega seleccionada');
  }

  const updatedProduct = await client.query(
    `SELECT COALESCE(SUM(quantity), 0)::numeric AS quantity
     FROM ${schema}.product_stock
     WHERE product_id = $1
       AND (warehouse_id IS NOT NULL OR branch_id IS NOT NULL)`,
    [productId]
  );
  const reconciledTotal = Number(updatedProduct.rows[0].quantity);
  if (reconciledTotal < -STOCK_EPSILON) {
    throw inventoryConflict(`El stock reconciliado del producto ${productId} no puede ser negativo`);
  }
  await client.query(
    `UPDATE ${schema}.products
     SET stock = $1, unit_cost = $2, updated_at = NOW()
     WHERE id = $3`,
    [Math.max(0, reconciledTotal), nextCost, productId]
  );

  const nextTotal = Math.max(0, reconciledTotal);
  const alertType = nextTotal <= STOCK_EPSILON
    ? 'INVENTORY_OUT_OF_STOCK'
    : minimumStock > 0 && nextTotal <= minimumStock
      ? 'INVENTORY_LOW_STOCK'
      : null;

  if (alertType) {
    await createLowStockNotification({
      client,
      schemaName: tenantSchema,
      product,
      stockActual: nextTotal,
      stockMinimo: minimumStock,
    });
  }

  return {
    name: product.name,
    minStock: minimumStock,
    alertType,
    previousLocation: currentLocation,
    location: normalizedNextLocation,
    previousTotal: currentTotal,
    total: Math.max(0, reconciledTotal),
    unitCost: nextCost
  };
}

export async function applyMovement(client, {
  schemaName,
  productId,
  warehouseId,
  branchId = null,
  type,
  quantity,
  referenceType = null,
  referenceId = null,
  userId = null,
  notes = null,
  unitCost = null,
  allowCentral = false
}) {
  if (!type || typeof type !== 'string') throw new Error('Movement type is required');
  const rawQuantity = toFiniteNumber(quantity, 'quantity');
  if (rawQuantity === 0) throw inventoryConflict('El movimiento debe tener una cantidad distinta de cero');

  const outgoingTypes = new Set([
    'sale',
    'transfer_out',
    'loss',
    'adjustment_out',
    'production_out'
  ]);
  const delta = outgoingTypes.has(type) ? -Math.abs(rawQuantity) : rawQuantity;
  const stock = await changeProductStock(client, {
    schema: schemaName,
    productId,
    warehouseId,
    branchId,
    delta,
    unitCost,
    updateAggregateCost: true,
    allowCentral
  });
  const schema = assertTenantSchema(schemaName);
  const movement = await client.query(
    `INSERT INTO ${schema}.inventory_movements (
       product_id, type, quantity, unit_cost, reference_id, reference_type,
       notes, applied, warehouse_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
     RETURNING *`,
    [
      productId,
      type,
      delta,
      unitCost == null ? stock.unitCost : unitCost,
      referenceId == null ? null : String(referenceId),
      referenceType,
      notes,
      warehouseId
    ]
  );
  return { ...stock, movement: movement.rows[0], userId };
}

export async function changeRawMaterialStock(client, {
  schema: tenantSchema,
  rawMaterialId,
  warehouseId,
  delta,
  unitCost = null,
  updateAggregateCost = true,
  branchId = null,
  allowCentral = false
}) {
  const schema = assertTenantSchema(tenantSchema);
  const movement = toFiniteNumber(delta, 'delta');
  validateQuantity(movement);
  if (!Number.isSafeInteger(Number(warehouseId)) || Number(warehouseId) <= 0 || movement === 0) {
    throw new Error('A valid warehouse and non-zero stock change are required');
  }

  await validateWarehouseForBranch(client, {
    schema: tenantSchema,
    warehouseId,
    branchId,
    allowCentral
  });
  const materialResult = await client.query(
    `SELECT id, stock, unit_cost, name
     FROM ${schema}.raw_materials
     WHERE id = $1 AND is_active = TRUE
     FOR UPDATE`,
    [rawMaterialId]
  );
  if (!materialResult.rows.length) throw inventoryConflict('Materia prima no encontrada o inactiva');

  const material = materialResult.rows[0];
  const currentTotal = Number(material.stock || 0);
  const currentCost = Number(material.unit_cost || 0);
  const locationResult = await client.query(
    `SELECT warehouse_id, quantity, average_unit_cost
     FROM ${schema}.raw_material_stock
     WHERE raw_material_id = $1
     ORDER BY warehouse_id
     FOR UPDATE`,
    [rawMaterialId]
  );
  const assignedTotal = locationResult.rows.reduce((sum, row) => sum + Number(row.quantity || 0), 0);
  const location = locationResult.rows.find(row => Number(row.warehouse_id) === Number(warehouseId));
  const currentLocation = Number(location?.quantity || 0);
  const currentLocationCost = Number(location?.average_unit_cost || 0);
  const nextLocation = currentLocation + movement;
  if (nextLocation < -STOCK_EPSILON) {
    throw inventoryConflict(`Stock insuficiente en la bodega para ${material.name || rawMaterialId}`);
  }
  const normalizedNextLocation = Math.max(0, nextLocation);
  const normalizedNextTotal = Math.max(0, assignedTotal + movement);
  const effectiveUnitCost = unitCost == null ? currentCost : unitCost;
  const locationCost = calculateWeightedCost(
    currentLocation,
    currentLocationCost,
    movement,
    effectiveUnitCost,
    normalizedNextLocation
  );
  const nextCost = updateAggregateCost
    ? calculateWeightedCost(currentTotal, currentCost, movement, effectiveUnitCost, normalizedNextTotal)
    : currentCost;

  await client.query(
    `INSERT INTO ${schema}.raw_material_stock AS existing_stock
       (raw_material_id, warehouse_id, quantity, average_unit_cost, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (raw_material_id, warehouse_id)
     DO UPDATE SET quantity = $3, average_unit_cost = $4, updated_at = NOW()`,
    [rawMaterialId, warehouseId, normalizedNextLocation, locationCost]
  );
  const updatedMaterial = await client.query(
    `SELECT COALESCE(SUM(quantity), 0)::numeric AS quantity
     FROM ${schema}.raw_material_stock
     WHERE raw_material_id = $1`,
    [rawMaterialId]
  );
  const reconciledTotal = Number(updatedMaterial.rows[0].quantity);
  if (reconciledTotal < -STOCK_EPSILON) {
    throw inventoryConflict(`El stock reconciliado de la materia prima ${rawMaterialId} no puede ser negativo`);
  }
  await client.query(
    `UPDATE ${schema}.raw_materials
     SET stock = $1, unit_cost = $2, updated_at = NOW()
     WHERE id = $3`,
    [Math.max(0, reconciledTotal), nextCost, rawMaterialId]
  );

  return {
    name: material.name,
    previousLocation: currentLocation,
    location: normalizedNextLocation,
    previousTotal: currentTotal,
    total: Math.max(0, reconciledTotal),
    unitCost: locationCost
  };
}
