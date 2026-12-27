// services/fifoService.js
import { query } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { reconcileFifoAllocationCosts } from '../utils/fifoAllocationCost.js';

const FIFO_ALLOCATION_TOLERANCE = 0.0001;

export async function persistInventoryMovementFifoAllocations({
  client,
  schema: tenantSchema,
  movement,
  usedLots
}) {
  const schema = quoteTenantSchema(tenantSchema);
  const dbQuery = client ? client.query.bind(client) : query;
  const movementId = movement?.id;
  const expectedQuantity = movement?.quantity == null
    ? NaN
    : Math.abs(Number(movement.quantity));
  const unitCost = movement?.unit_cost == null
    ? NaN
    : Number(movement.unit_cost);
  if (!schema || movementId == null ||
      !Number.isFinite(expectedQuantity) || expectedQuantity <= 0 ||
      !Number.isFinite(unitCost) || unitCost < 0 ||
      !Array.isArray(usedLots) || usedLots.length === 0) {
    throw new Error('Movement FIFO allocations require a valid movement and used lots');
  }

  const normalizedLots = usedLots.map(lot => {
    const quantity = Number(lot.quantity);
    const lotUnitCost = lot.unitCost == null ? NaN : Number(lot.unitCost);
    if (!lot.lotId || !Number.isFinite(quantity) || quantity <= 0 ||
        !Number.isFinite(lotUnitCost) || lotUnitCost < 0) {
      const error = new Error(`Costo o cantidad inválida para el lote FIFO ${lot.lotId || ''}`);
      error.status = 422;
      error.code = 'FIFO_COST_INVALID';
      throw error;
    }
    return { lotId: lot.lotId, quantity, unitCost: lotUnitCost };
  });
  const usedQuantity = normalizedLots.reduce((sum, lot) => sum + lot.quantity, 0);
  if (Math.abs(usedQuantity - expectedQuantity) > FIFO_ALLOCATION_TOLERANCE) {
    throw new Error('La cantidad de asignaciones FIFO no reconcilia con el movimiento');
  }

  const expectedTotalCost = Number((expectedQuantity * unitCost).toFixed(4));
  const allocationCosts = reconcileFifoAllocationCosts(normalizedLots, expectedTotalCost);
  for (const [index, lot] of normalizedLots.entries()) {
    const totalCost = allocationCosts[index];
    if (!Number.isFinite(totalCost) || totalCost < 0) {
      const error = new Error(`Costo FIFO inválido para el lote ${lot.lotId}`);
      error.status = 422;
      error.code = 'FIFO_COST_INVALID';
      throw error;
    }
    await dbQuery(
      `INSERT INTO ${schema}.inventory_movement_fifo_allocations (
         inventory_movement_id, fifo_lot_id, quantity, unit_cost, total_cost
       )
       VALUES ($1, $2, $3, $4, $5)`,
      [movementId, lot.lotId, lot.quantity, lot.unitCost, totalCost]
    );
  }

  const reconciliation = await dbQuery(
    `SELECT ABS(im.quantity)::numeric AS expected_quantity,
            (ABS(im.quantity) * im.unit_cost)::numeric AS expected_total_cost,
            COALESCE(SUM(a.quantity), 0)::numeric AS allocated_quantity,
            COALESCE(SUM(a.total_cost), 0)::numeric AS allocated_total_cost
     FROM ${schema}.inventory_movements im
     LEFT JOIN ${schema}.inventory_movement_fifo_allocations a
       ON a.inventory_movement_id = im.id
     WHERE im.id = $1
     GROUP BY im.id`,
    [movementId]
  );
  const row = reconciliation.rows[0];
  const expectedMovementQuantity = Number(row?.expected_quantity);
  const allocatedMovementQuantity = Number(row?.allocated_quantity);
  const expectedMovementCost = Number(row?.expected_total_cost);
  const allocatedMovementCost = Number(row?.allocated_total_cost);
  if (!Number.isFinite(expectedMovementQuantity) ||
      !Number.isFinite(allocatedMovementQuantity) ||
      !Number.isFinite(expectedMovementCost) ||
      !Number.isFinite(allocatedMovementCost) ||
      Math.abs(expectedMovementQuantity - allocatedMovementQuantity) >
        FIFO_ALLOCATION_TOLERANCE ||
      Math.abs(expectedMovementCost - allocatedMovementCost) >
        FIFO_ALLOCATION_TOLERANCE) {
    throw new Error(
      `Las asignaciones FIFO no reconcilian con el movimiento (cantidad: ${
        allocatedMovementQuantity
      }/${expectedMovementQuantity}, costo: ${allocatedMovementCost}/${expectedMovementCost})`
    );
  }
}

export async function consumeFifoLots({
  client,
  schema,
  productId,
  warehouseId,
  quantity
}) {
  const dbQuery = client ? client.query.bind(client) : query;
  const lots = await dbQuery(`
    SELECT id, remaining_quantity, unit_cost, purchase_date
    FROM "${schema}".fifo_lots
    WHERE product_id = $1
      AND warehouse_id = $2
      AND is_active = TRUE
      AND remaining_quantity > 0
    ORDER BY purchase_date ASC, created_at ASC, id ASC
    FOR UPDATE
  `, [productId, warehouseId]);

  const requestedQuantity = Number(quantity);
  let remaining = requestedQuantity;
  if (!Number.isFinite(requestedQuantity) || requestedQuantity <= 0) {
    throw new Error('A valid positive FIFO sale quantity is required');
  }
  let totalCost = 0;
  const usedLots = [];

  for (const lot of lots.rows) {
    if (remaining <= 0.0005) break;
    const lotRemaining = Number(lot.remaining_quantity);
    const lotCost = lot.unit_cost == null ? NaN : Number(lot.unit_cost);
    if (!Number.isFinite(lotRemaining) || lotRemaining <= 0) {
      throw new Error(`Cantidad FIFO inválida para el lote ${lot.id}`);
    }
    const take = Math.min(lotRemaining, remaining);
    if (!Number.isFinite(lotCost) || lotCost < 0) {
      const error = new Error(`Costo FIFO inválido para el lote ${lot.id}`);
      error.status = 422;
      error.code = 'FIFO_COST_INVALID';
      throw error;
    }

    remaining -= take;
    totalCost += take * lotCost;
    const nextRemaining = lotRemaining - take;
    await dbQuery(`
      UPDATE "${schema}".fifo_lots
      SET remaining_quantity = $1,
          is_active = ($1::numeric > 0),
          updated_at = NOW()
      WHERE id = $2
    `, [nextRemaining, lot.id]);

    usedLots.push({
      lotId: lot.id,
      quantity: take,
      unitCost: lotCost,
      purchaseDate: lot.purchase_date
    });
  }

  if (remaining > 0.0005) {
    throw new Error(`Stock FIFO insuficiente para el producto ${productId}`);
  }
  const averageCost = totalCost / requestedQuantity;
  if (!Number.isFinite(totalCost) || totalCost < 0 ||
      !Number.isFinite(averageCost) || averageCost < 0) {
    const error = new Error(`Costo FIFO inválido para el producto ${productId}`);
    error.status = 422;
    error.code = 'FIFO_COST_INVALID';
    throw error;
  }

  return {
    averageCost,
    usedLots
  };
}

class FIFOService {
  constructor(schema, client = null) {
    this.schema = schema;
    this.client = client;
    this.dbQuery = client ? client.query.bind(client) : query;
  }

  /**
   * Registrar salida FIFO - Cuando se paga una orden
   */
  async registerSale(productId, orderId, quantity, warehouseId) {
    if (!this.client) {
      throw new Error('A transaction client is required for FIFO sales');
    }
    if (!Number.isSafeInteger(Number(warehouseId)) || Number(warehouseId) <= 0) {
      throw new Error('A valid warehouse is required for FIFO sales');
    }

    // 1. Obtener lotes activos (más antiguos primero)
    const lots = await this.dbQuery(`
      SELECT id, remaining_quantity, unit_cost, purchase_date
      FROM "${this.schema}".fifo_lots
      WHERE product_id = $1 
        AND warehouse_id = $2
        AND is_active = true 
        AND remaining_quantity > 0
      ORDER BY purchase_date ASC, created_at ASC, id ASC
      FOR UPDATE
    `, [productId, warehouseId]);

    if (lots.rows.length === 0) {
      throw new Error(`No hay stock disponible para el producto ${productId}`);
    }

    const saleQuantity = Number(quantity);
    let remaining = saleQuantity;
    if (!Number.isFinite(saleQuantity) || saleQuantity <= 0) {
      throw new Error('A valid positive FIFO sale quantity is required');
    }
    let totalCost = 0;
    const usedLots = [];

    // 2. Recorrer lotes hasta cubrir la cantidad vendida
    for (const lot of lots.rows) {
      if (remaining <= 0) break;

      const lotRemaining = Number(lot.remaining_quantity);
      const lotCost = lot.unit_cost == null ? NaN : Number(lot.unit_cost);
      if (!Number.isFinite(lotRemaining) || lotRemaining <= 0) {
        throw new Error(`Cantidad FIFO inválida para el lote ${lot.id}`);
      }
      if (!Number.isFinite(lotCost) || lotCost < 0) {
        const error = new Error(`Costo FIFO inválido para el lote ${lot.id}`);
        error.status = 422;
        error.code = 'FIFO_COST_INVALID';
        throw error;
      }
      const take = Math.min(lotRemaining, remaining);
      const cost = take * lotCost;
      totalCost += cost;
      remaining -= take;

      // 3. Actualizar lote
      const newRemaining = Number(lot.remaining_quantity) - take;
      await this.dbQuery(`
        UPDATE "${this.schema}".fifo_lots
        SET remaining_quantity = $1, 
            is_active = $2,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $3 AND warehouse_id = $4
      `, [newRemaining, newRemaining > 0, lot.id, warehouseId]);

      usedLots.push({
        lotId: lot.id,
        quantity: take,
        unitCost: lotCost,
        purchaseDate: lot.purchase_date
      });
    }

    if (remaining > 0) {
      throw new Error(`Stock insuficiente. Faltan ${remaining} unidades del producto ${productId}`);
    }

    // 4. Registrar movimiento en inventory_movements
    const averageCost = totalCost / saleQuantity;
    if (!Number.isFinite(totalCost) || totalCost < 0 ||
        !Number.isFinite(averageCost) || averageCost < 0) {
      const error = new Error(`Costo FIFO inválido para el producto ${productId}`);
      error.status = 422;
      error.code = 'FIFO_COST_INVALID';
      throw error;
    }
    const notes = `Venta #${orderId} - FIFO: ${usedLots.length} lotes - Costo total: $${totalCost.toFixed(2)}`;
    
    // ✅ quantity negativo (salida), reference_id = orderId (UUID como texto)
    const result = await this.dbQuery(`
        INSERT INTO "${this.schema}".inventory_movements (
        product_id,
        type,
        quantity,
        unit_cost,
        reference_id,
        reference_type,
        notes,
        applied,
        warehouse_id,
        created_at
        ) VALUES ($1, 'sale', $2, $3, $4, 'pos_order', $5, true, $6, NOW())
        RETURNING *
    `, [productId, -saleQuantity, averageCost, orderId, notes, warehouseId]);

    await persistInventoryMovementFifoAllocations({
      client: this.client,
      schema: this.schema,
      movement: result.rows[0],
      usedLots
    });

    return {
        totalCost,
        averageCost,
        usedLots,
        quantity: saleQuantity,
        movement: result.rows[0]
    };
    }

  async registerAdjustment(
    productId,
    warehouseId,
    delta,
    unitCost,
    referenceId,
    notes,
    movementType = 'adjustment',
    referenceType = 'manual_adjustment'
  ) {
    if (!Number.isSafeInteger(Number(warehouseId)) || Number(warehouseId) <= 0 ||
        !Number.isFinite(Number(delta)) || Number(delta) === 0) {
      throw new Error('A valid warehouse and non-zero adjustment are required');
    }

    const quantity = Math.abs(Number(delta));
    let averageCost = Number(unitCost);

    if (delta < 0) {
      const lots = await this.dbQuery(`
        SELECT id, remaining_quantity, unit_cost
        FROM "${this.schema}".fifo_lots
        WHERE product_id = $1 AND warehouse_id = $2
          AND is_active = TRUE AND remaining_quantity > 0
        ORDER BY purchase_date, created_at, id
        FOR UPDATE
      `, [productId, warehouseId]);

      let remaining = quantity;
      let totalCost = 0;
      for (const lot of lots.rows) {
        if (remaining <= 0) break;
        const lotRemaining = Number(lot.remaining_quantity);
        const lotCost = lot.unit_cost == null ? NaN : Number(lot.unit_cost);
        if (!Number.isFinite(lotRemaining) || lotRemaining <= 0) {
          throw new Error(`Cantidad FIFO inválida para el lote ${lot.id}`);
        }
        if (!Number.isFinite(lotCost) || lotCost < 0) {
          const error = new Error(`Costo FIFO inválido para el lote ${lot.id}`);
          error.status = 422;
          error.code = 'FIFO_COST_INVALID';
          throw error;
        }
        const take = Math.min(lotRemaining, remaining);
        totalCost += take * lotCost;
        remaining -= take;
        const newRemaining = Number(lot.remaining_quantity) - take;
        await this.dbQuery(`
          UPDATE "${this.schema}".fifo_lots
          SET remaining_quantity = $1, is_active = ($1::numeric > 0), updated_at = NOW()
          WHERE id = $2 AND warehouse_id = $3
        `, [newRemaining, lot.id, warehouseId]);
      }
      if (remaining > 0.0005) {
        throw new Error(`Lotes FIFO insuficientes para ajustar el producto ${productId}`);
      }
      averageCost = totalCost / quantity;
    } else {
      if (!Number.isFinite(averageCost) || averageCost < 0) {
        throw new Error('A valid unit cost is required for an inventory increase');
      }
      await this.dbQuery(`
        INSERT INTO "${this.schema}".fifo_lots (
          product_id, warehouse_id, quantity, remaining_quantity,
          unit_cost, purchase_date, is_active
        )
        VALUES ($1, $2, $3, $3, $4, CURRENT_DATE, TRUE)
      `, [productId, warehouseId, quantity, averageCost]);
    }

    const movement = await this.dbQuery(`
      INSERT INTO "${this.schema}".inventory_movements (
        product_id, type, quantity, unit_cost, reference_id, reference_type, notes, applied, warehouse_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8)
      RETURNING *
    `, [
      productId,
      movementType,
      delta,
      averageCost,
      referenceId == null ? null : String(referenceId),
      referenceType,
      notes || null,
      warehouseId
    ]);

    return { movement: movement.rows[0], averageCost };
  }
    
  /**
   * Calcular ganancia de una orden específica
   */
  async getOrderProfit(orderId) {
    // Total de la orden
    const order = await this.dbQuery(`
      SELECT total, subtotal, tax_amount 
      FROM "${this.schema}".pos_orders 
      WHERE id = $1
    `, [orderId]);

    if (order.rows.length === 0) {
      throw new Error('Orden no encontrada');
    }

    // Costo total de los items vendidos
    const cost = await this.dbQuery(`
      SELECT 
        SUM(ABS(quantity) * unit_cost) as total_cost,
        COUNT(*) as items_count
      FROM "${this.schema}".inventory_movements
      WHERE reference_id = $1 AND type = 'sale'
    `, [orderId]);

    const total = parseFloat(order.rows[0].total) || 0;
    const totalCost = parseFloat(cost.rows[0]?.total_cost) || 0;
    const itemsCount = parseInt(cost.rows[0]?.items_count) || 0;

    return {
      orderId,
      total,
      totalCost,
      profit: total - totalCost,
      margin: total > 0 ? ((total - totalCost) / total) * 100 : 0,
      itemsCount
    };
  }

  /**
   * Calcular ganancia neta por período
   */
  async getPeriodProfit(from, to) {
    // 1. Ventas totales del período
    const sales = await this.dbQuery(`
      SELECT 
        COALESCE(SUM(total), 0) as total_sales,
        COUNT(*) as total_orders
      FROM "${this.schema}".pos_orders
      WHERE status = 'paid'
        AND DATE(created_at) >= $1::DATE
        AND DATE(created_at) <= $2::DATE
    `, [from, to]);

    // 2. Costo total de ventas (FIFO)
    const cost = await this.dbQuery(`
      SELECT 
        COALESCE(SUM(ABS(quantity) * unit_cost), 0) as total_cost
      FROM "${this.schema}".inventory_movements
      WHERE type = 'sale'
        AND applied = true
        AND created_at >= $1::TIMESTAMP
        AND created_at <= $2::TIMESTAMP
    `, [from + ' 00:00:00', to + ' 23:59:59']);

    // 3. Gastos operativos
    const expenses = await this.dbQuery(`
      SELECT COALESCE(SUM(amount), 0) as total_expenses
      FROM "${this.schema}".expenses
      WHERE DATE(date) >= $1::DATE AND DATE(date) <= $2::DATE
    `, [from, to]);

    const totalSales = parseFloat(sales.rows[0]?.total_sales) || 0;
    const totalCost = parseFloat(cost.rows[0]?.total_cost) || 0;
    const totalExpenses = parseFloat(expenses.rows[0]?.total_expenses) || 0;
    const totalOrders = parseInt(sales.rows[0]?.total_orders) || 0;

    const grossProfit = totalSales - totalCost;
    const netProfit = grossProfit - totalExpenses;

    return {
      totalSales,
      totalCost,
      grossProfit,
      totalExpenses,
      netProfit,
      margin: totalSales > 0 ? (netProfit / totalSales) * 100 : 0,
      totalOrders,
      period: { from, to }
    };
  }

  /**
   * Obtener detalle de ganancia por día
   */
  async getDailyProfit(from, to) {
    const result = await this.dbQuery(`
      SELECT 
        DATE(created_at) as date,
        COALESCE(SUM(ABS(quantity) * unit_cost), 0) as daily_cost,
        COUNT(*) as transactions
      FROM "${this.schema}".inventory_movements
      WHERE type = 'sale'
        AND applied = true
        AND DATE(created_at) >= $1::DATE
        AND DATE(created_at) <= $2::DATE
      GROUP BY DATE(created_at)
      ORDER BY date ASC
    `, [from, to]);

    return result.rows;
  }

  /**
   * Obtener stock actual con costo FIFO promedio
   */
  async getCurrentStockWithCost(productId, warehouseId) {
    const lots = await this.dbQuery(`
      SELECT 
        SUM(remaining_quantity) as total_quantity,
        AVG(unit_cost) as avg_cost
      FROM "${this.schema}".fifo_lots
      WHERE product_id = $1 
        AND ($2::integer IS NULL OR warehouse_id = $2)
        AND is_active = true 
        AND remaining_quantity > 0
    `, [productId, warehouseId || null]);

    return {
      productId,
      totalQuantity: Number(lots.rows[0]?.total_quantity) || 0,
      avgCost: parseFloat(lots.rows[0]?.avg_cost) || 0
    };
  }
}

export default FIFOService;