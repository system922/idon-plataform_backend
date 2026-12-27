import { query } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';

const FIFO_ALLOCATION_TOLERANCE = 0.0001;

function orderProductKey(orderId, productId) {
  return `${orderId}:${productId}`;
}

function journeyProductKey(journeyId, productId) {
  return `${journeyId}:${productId}`;
}

function aggregateFifoMovementCosts(rows, referenceField) {
  const grouped = new Map();
  for (const row of rows) {
    const referenceId = String(row[referenceField]);
    const key = orderProductKey(referenceId, row.product_id);
    const current = grouped.get(key) || {
      referenceId,
      productId: row.product_id,
      totalCost: 0,
      totalQuantity: 0,
      missingCostRows: 0,
      reasons: new Set(),
    };
    const movementQuantity = Number(row.movement_quantity);
    const movementUnitCost = row.unit_cost == null ? NaN : Number(row.unit_cost);
    const allocatedQuantity = Number(row.allocated_quantity);
    const allocatedTotalCost = Number(row.allocated_total_cost);
    const allocationCount = Number(row.allocation_count) || 0;
    const expectedTotalCost = movementQuantity * movementUnitCost;
    let reason = null;

    if (!Number.isFinite(movementQuantity) || movementQuantity <= 0) {
      reason = 'FIFO movement quantity is invalid.';
    } else if (!Number.isFinite(movementUnitCost) || movementUnitCost < 0) {
      reason = 'FIFO movement has a NULL or invalid unit_cost.';
    } else if (!Number.isFinite(allocatedQuantity) ||
        !Number.isFinite(allocatedTotalCost) || allocatedQuantity < 0 ||
        allocatedTotalCost < 0) {
      reason = 'FIFO allocation quantities or costs are invalid.';
    } else if (allocationCount === 0) {
      reason = 'FIFO movement has no allocation rows.';
    } else if (Math.abs(allocatedQuantity - movementQuantity) >
        FIFO_ALLOCATION_TOLERANCE) {
      reason = 'FIFO allocated quantity does not reconcile with the movement.';
    } else if (Math.abs(allocatedTotalCost - expectedTotalCost) >
        FIFO_ALLOCATION_TOLERANCE) {
      reason = 'FIFO allocated cost does not reconcile with the movement unit_cost.';
    }

    if (Number.isFinite(movementQuantity) && movementQuantity > 0) {
      current.totalQuantity += movementQuantity;
    }
    if (reason) {
      current.missingCostRows += 1;
      current.reasons.add(reason);
    } else {
      current.totalCost += allocatedTotalCost;
    }
    grouped.set(key, current);
  }

  return [...grouped.values()].map(group => ({
    [referenceField]: group.referenceId,
    product_id: group.productId,
    total_cost: group.missingCostRows ? null : group.totalCost,
    total_quantity: group.totalQuantity,
    missing_cost_rows: group.missingCostRows,
    reason: group.reasons.size ? [...group.reasons].join(' ') : null,
  }));
}

function aggregateLinkedMovementCosts(rows, referenceField) {
  const grouped = new Map();
  for (const row of rows) {
    const referenceId = String(row[referenceField]);
    const key = orderProductKey(referenceId, row.product_id);
    const current = grouped.get(key) || {
      referenceId,
      productId: row.product_id,
      totalCost: 0,
      totalQuantity: 0,
      missingCostRows: 0,
      reasons: new Set(),
    };
    const movementQuantity = Number(row.movement_quantity);
    const movementUnitCost = row.unit_cost == null ? NaN : Number(row.unit_cost);
    let reason = null;

    if (!Number.isFinite(movementQuantity) || movementQuantity <= 0) {
      reason = 'Linked inventory movement quantity is invalid.';
    } else if (!Number.isFinite(movementUnitCost) || movementUnitCost < 0) {
      reason = 'Linked inventory movement has a NULL or invalid unit_cost.';
    }

    if (Number.isFinite(movementQuantity) && movementQuantity > 0) {
      current.totalQuantity += movementQuantity;
    }
    if (reason) {
      current.missingCostRows += 1;
      current.reasons.add(reason);
    } else {
      current.totalCost += movementQuantity * movementUnitCost;
    }
    grouped.set(key, current);
  }

  return [...grouped.values()].map(group => ({
    [referenceField]: group.referenceId,
    product_id: group.productId,
    total_cost: group.missingCostRows ? null : group.totalCost,
    total_quantity: group.totalQuantity,
    missing_cost_rows: group.missingCostRows,
    reason: group.reasons.size ? [...group.reasons].join(' ') : null,
    is_water_pos: true,
  }));
}

export function buildOrderProductCosts({
  orderItems,
  directCosts,
  journeyCosts,
  journeyQuantities
}) {
  const directCostByOrderProduct = new Map(
    directCosts.map(row => [
      orderProductKey(row.order_id, row.product_id),
      {
        totalCost: row.total_cost == null ? null : Number(row.total_cost),
        totalQuantity: row.total_quantity == null
          ? null
          : Number(row.total_quantity),
        hasMissingCost: Number(row.missing_cost_rows) > 0 || row.total_cost == null,
        reason: row.reason || null,
        source: row.is_water_pos ? 'water_pos' : 'order'
      }
    ])
  );
  const costByJourneyProduct = new Map(
    journeyCosts.map(row => [
      journeyProductKey(row.journey_id, row.product_id),
      {
        totalCost: row.total_cost == null ? null : Number(row.total_cost),
        totalQuantity: row.total_quantity == null ? null : Number(row.total_quantity),
        hasMissingCost: Number(row.missing_cost_rows) > 0 || row.total_cost == null,
        reason: row.reason || null,
      }
    ])
  );
  const quantityByJourneyProduct = new Map(
    journeyQuantities.map(row => [
      journeyProductKey(row.journey_id, row.product_id),
      Number(row.total_quantity) || 0
    ])
  );

  return orderItems.map(item => {
    const quantity = Number(item.quantity) || 0;
    const orderKey = orderProductKey(item.order_id, item.product_id);
    const journeyKey = journeyProductKey(item.journey_id, item.product_id);
    let totalCost;
    let source;
    let reason = null;
    let costSource = null;

    if (directCostByOrderProduct.has(orderKey)) {
      const directCost = directCostByOrderProduct.get(orderKey);
      costSource = directCost.source;
      if (directCost.hasMissingCost || !Number.isFinite(directCost.totalCost) ||
          directCost.totalCost < 0) {
        totalCost = null;
        source = 'cost_unavailable';
        reason = directCost.reason ||
          'One or more linked inventory movements have a NULL or invalid unit_cost.';
      } else if (directCost.source === 'water_pos' &&
          (!Number.isFinite(directCost.totalQuantity) ||
            Math.abs(directCost.totalQuantity - quantity) >
              FIFO_ALLOCATION_TOLERANCE)) {
        totalCost = null;
        source = 'cost_unavailable';
        reason = 'Water POS movement quantity does not reconcile with order item quantity.';
      } else {
        totalCost = directCost.totalCost;
        source = directCost.source;
      }
    } else if (String(item.order_notes || '').toLowerCase().includes('water pos')) {
      totalCost = null;
      source = 'cost_unavailable';
      costSource = 'water_pos';
      reason = 'No linked Water POS inventory movement was found for this order and product.';
    } else {
      const journeyCost = costByJourneyProduct.get(journeyKey);
      const journeyQuantity = quantityByJourneyProduct.get(journeyKey);
      if (journeyCost && journeyCost.hasMissingCost) {
        totalCost = null;
        source = 'cost_unavailable';
        costSource = 'cash_journey';
        reason = journeyCost.reason ||
          'One or more linked cash_journey inventory movements have invalid FIFO costs.';
      } else if (journeyCost &&
          (!Number.isFinite(journeyQuantity) || journeyQuantity <= 0)) {
        totalCost = null;
        source = 'cost_unavailable';
        costSource = 'cash_journey';
        reason = 'No linked POS item quantity was found for the cash_journey FIFO cost.';
      } else if (journeyCost &&
          (!Number.isFinite(journeyCost.totalQuantity) ||
            Math.abs(journeyCost.totalQuantity - journeyQuantity) >
              FIFO_ALLOCATION_TOLERANCE)) {
        totalCost = null;
        source = 'cost_unavailable';
        costSource = 'cash_journey';
        reason = 'Cash journey FIFO quantity does not reconcile with linked POS items.';
      } else if (journeyCost && Number.isFinite(journeyCost.totalCost) &&
          journeyCost.totalCost >= 0 && journeyQuantity > 0) {
        totalCost = journeyCost.totalCost * quantity / journeyQuantity;
        source = 'cash_journey';
        costSource = 'cash_journey';
      } else {
        totalCost = null;
        source = 'missing';
        reason = 'No linked FIFO inventory movement cost was found.';
      }
    }

    return {
      order_id: item.order_id,
      product_id: item.product_id,
      quantity,
      total_cost: totalCost,
      unit_cost: totalCost != null && quantity > 0
        ? Number((totalCost / quantity).toFixed(4))
        : null,
      source,
      cost_source: costSource,
      status: totalCost == null ? 'cost_unavailable' : 'available',
      reason
    };
  });
}

export async function getOrderProductCosts(schemaName, orderIds, dbQuery = query) {
  if (!Array.isArray(orderIds) || orderIds.length === 0) return [];
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw new Error('Invalid tenant schema for sales cost lookup');

  const journeyColumnResult = await dbQuery(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'pos_orders'
         AND column_name = 'journey_id'
     ) AS has_journey_id,
     EXISTS (
       SELECT 1
       FROM information_schema.tables
       WHERE table_schema = $1
         AND table_name = 'accounts_receivable'
     ) AS has_accounts_receivable`,
    [schemaName]
  );
  const hasJourneyId = journeyColumnResult.rows[0]?.has_journey_id === true;
  const hasAccountsReceivable =
    journeyColumnResult.rows[0]?.has_accounts_receivable === true;
  const draftReceivableCondition = hasAccountsReceivable
    ? `OR (
         o.status = 'draft'
         AND EXISTS (
           SELECT 1
           FROM ${schema}.accounts_receivable ar
           WHERE ar.order_number = o.order_number
         )
       )`
    : '';
  const journeySelection = hasJourneyId ? 'o.journey_id' : 'NULL::uuid';
  const journeyGroup = hasJourneyId ? ', o.journey_id' : '';
  const orderItemsResult = await dbQuery(
    `SELECT
       o.id AS order_id,
       ${journeySelection} AS journey_id,
       o.notes AS order_notes,
       oi.product_id,
       SUM(oi.quantity)::numeric AS quantity
     FROM ${schema}.pos_orders o
     JOIN ${schema}.pos_order_items oi ON oi.order_id = o.id
     WHERE o.id = ANY($1::uuid[])
       AND oi.product_id IS NOT NULL
     GROUP BY o.id${journeyGroup}, oi.product_id`,
    [orderIds]
  );

  const directFifoMovementsResult = await dbQuery(
    `SELECT
       im.reference_id AS order_id,
       im.product_id,
       ABS(im.quantity)::numeric AS movement_quantity,
       im.unit_cost,
       COUNT(a.id)::integer AS allocation_count,
       COALESCE(SUM(a.quantity), 0)::numeric AS allocated_quantity,
       COALESCE(SUM(a.total_cost), 0)::numeric AS allocated_total_cost
     FROM ${schema}.inventory_movements im
     LEFT JOIN ${schema}.inventory_movement_fifo_allocations a
       ON a.inventory_movement_id = im.id
     WHERE im.reference_id::text = ANY($1::text[])
       AND (im.reference_type = 'pos_order' OR im.reference_type IS NULL)
       AND im.type IN ('sale', 'venta')
       AND im.applied = TRUE
     GROUP BY im.id, im.reference_id, im.product_id, im.quantity, im.unit_cost`,
    [orderIds.map(String)]
  );
  const directFifoCosts = aggregateFifoMovementCosts(
    directFifoMovementsResult.rows,
    'order_id'
  );
  const waterMovementsResult = await dbQuery(
    `SELECT
       im.reference_id AS order_id,
       im.product_id,
       ABS(im.quantity)::numeric AS movement_quantity,
       im.unit_cost
     FROM ${schema}.inventory_movements im
     WHERE im.reference_id::text = ANY($1::text[])
       AND im.reference_type IN (
         'water_distribution',
         'water_route_delivery_item',
         'adjustment_out'
       )
       AND im.type IN ('sale', 'venta', 'adjustment_out')
       AND im.applied = TRUE
     GROUP BY im.id, im.reference_id, im.product_id, im.quantity, im.unit_cost`,
    [orderIds.map(String)]
  );
  const waterCosts = aggregateLinkedMovementCosts(
    waterMovementsResult.rows,
    'order_id'
  );
  const directCosts = [...waterCosts, ...directFifoCosts];

  const journeyIds = [...new Set(
    orderItemsResult.rows
      .map(row => row.journey_id)
      .filter(Boolean)
      .map(String)
  )];
  if (!hasJourneyId || journeyIds.length === 0) {
    return buildOrderProductCosts({
      orderItems: orderItemsResult.rows,
      directCosts,
      journeyCosts: [],
      journeyQuantities: []
    });
  }

  const journeyMovementsResult = await dbQuery(
    `SELECT
       im.reference_id AS journey_id,
       im.product_id,
       ABS(im.quantity)::numeric AS movement_quantity,
       im.unit_cost,
       COUNT(a.id)::integer AS allocation_count,
       COALESCE(SUM(a.quantity), 0)::numeric AS allocated_quantity,
       COALESCE(SUM(a.total_cost), 0)::numeric AS allocated_total_cost
     FROM ${schema}.inventory_movements im
     LEFT JOIN ${schema}.inventory_movement_fifo_allocations a
       ON a.inventory_movement_id = im.id
     WHERE im.reference_id::text = ANY($1::text[])
       AND im.reference_type = 'cash_journey'
       AND im.type IN ('sale', 'venta')
       AND im.applied = TRUE
     GROUP BY im.id, im.reference_id, im.product_id, im.quantity, im.unit_cost`,
    [journeyIds]
  );
  const journeyCosts = aggregateFifoMovementCosts(
    journeyMovementsResult.rows,
    'journey_id'
  );

  // Consolidated orders are marked processed; retain them to reconcile the journey movements.
  const journeyQuantitiesResult = await dbQuery(
    `SELECT
       o.journey_id,
       oi.product_id,
       SUM(oi.quantity)::numeric AS total_quantity
     FROM ${schema}.pos_orders o
     JOIN ${schema}.pos_order_items oi ON oi.order_id = o.id
     WHERE o.journey_id = ANY($1::uuid[])
       AND (o.status = 'paid' ${draftReceivableCondition})
       AND oi.product_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ${schema}.inventory_movements dm
         WHERE dm.reference_id::text = o.id::text
           AND dm.product_id = oi.product_id
           AND dm.type IN ('sale', 'venta')
           AND (dm.reference_type = 'pos_order' OR dm.reference_type IS NULL)
           AND dm.applied = TRUE
       )
     GROUP BY o.journey_id, oi.product_id`,
    [journeyIds]
  );

  return buildOrderProductCosts({
    orderItems: orderItemsResult.rows,
    directCosts,
    journeyCosts,
    journeyQuantities: journeyQuantitiesResult.rows
  });
}
