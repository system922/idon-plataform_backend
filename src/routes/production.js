import { createHash, randomUUID } from 'crypto';
import express from 'express';
import { getClient } from '../config/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { getProductionRequirements } from '../services/productionRecipeService.js';
import { changeProductStock, changeRawMaterialStock } from '../services/inventoryStockService.js';
import {
  consumeRawMaterialFifoRequirements,
  persistProductionBatchItemFifoAllocations
} from '../services/rawMaterialFifoService.js';

const router = express.Router();
const quantityPattern = /^\d+$/;

const idempotentUuid = value => {
  const hash = createHash('sha256').update(value).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
};

router.get('/batches', authMiddleware, async (req, res) => {
  let client;
  try {
    const schema = await getSchemaName(req);
    const branchId = Number(req.branchId || req.user?.branchId);
    const limit = req.query.limit == null ? 100 : Number(req.query.limit);
    if (!Number.isSafeInteger(branchId) || branchId <= 0 ||
        !Number.isSafeInteger(limit) || limit <= 0 || limit > 500) {
      return res.status(400).json({ error: 'Sucursal o límite de historial inválido' });
    }

    client = await getClient();
    const result = await client.query(
      `SELECT
         pb.id,
         pb.batch_number,
         pb.product_id,
         p.name AS product_name,
         pb.recipe_id,
         r.yield_unit,
         pb.warehouse_id AS product_warehouse_id,
         product_warehouse.name AS product_warehouse_name,
         product_warehouse.type AS product_warehouse_type,
         input_warehouse.id AS raw_material_warehouse_id,
         input_warehouse.name AS raw_material_warehouse_name,
         pb.quantity,
         pb.unit_cost,
         pb.total_cost,
         pb.status,
         pb.created_by,
         COALESCE(
           NULLIF(TRIM(CONCAT_WS(' ', creator.first_name, creator.last_name)), ''),
           creator.email
         ) AS created_by_name,
         pb.created_at
       FROM "${schema}".production_batches pb
       JOIN "${schema}".products p ON p.id = pb.product_id
       JOIN "${schema}".recipes r ON r.id = pb.recipe_id
       JOIN "${schema}".warehouses product_warehouse ON product_warehouse.id = pb.warehouse_id
       LEFT JOIN "${schema}".users creator ON creator.id = pb.created_by
       LEFT JOIN LATERAL (
         SELECT MIN(movement.warehouse_id) AS warehouse_id
         FROM "${schema}".raw_material_movements movement
         WHERE movement.reference_id = pb.id
           AND movement.reference_type = 'production_batch'
       ) input_location ON TRUE
       LEFT JOIN "${schema}".warehouses input_warehouse
         ON input_warehouse.id = input_location.warehouse_id
       WHERE product_warehouse.type = 'CENTRAL'
          OR product_warehouse.branch_id = $1
          OR (product_warehouse.type = 'ADICIONAL' AND product_warehouse.branch_id IS NULL)
       ORDER BY pb.created_at DESC, pb.id DESC
       LIMIT $2`,
      [branchId, limit]
    );
    return res.json(result.rows);
  } catch (error) {
    console.error('Production batch history failed:', error);
    return res.status(error.status || 500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

router.get('/batches/:id', authMiddleware, async (req, res) => {
  let client;
  try {
    const schema = await getSchemaName(req);
    const branchId = Number(req.branchId || req.user?.branchId);
    const batchId = req.params.id;
    if (!Number.isSafeInteger(branchId) || branchId <= 0 ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(batchId)) {
      return res.status(400).json({ error: 'Producción o sucursal inválida' });
    }

    client = await getClient();
    const batchResult = await client.query(
      `SELECT
         pb.*,
         p.name AS product_name,
         r.yield_unit,
         product_warehouse.name AS product_warehouse_name,
         product_warehouse.type AS product_warehouse_type,
         input_warehouse.id AS raw_material_warehouse_id,
         input_warehouse.name AS raw_material_warehouse_name,
         COALESCE(
           NULLIF(TRIM(CONCAT_WS(' ', creator.first_name, creator.last_name)), ''),
           creator.email
         ) AS created_by_name
       FROM "${schema}".production_batches pb
       JOIN "${schema}".products p ON p.id = pb.product_id
       JOIN "${schema}".recipes r ON r.id = pb.recipe_id
       JOIN "${schema}".warehouses product_warehouse ON product_warehouse.id = pb.warehouse_id
       LEFT JOIN "${schema}".users creator ON creator.id = pb.created_by
       LEFT JOIN LATERAL (
         SELECT MIN(movement.warehouse_id) AS warehouse_id
         FROM "${schema}".raw_material_movements movement
         WHERE movement.reference_id = pb.id
           AND movement.reference_type = 'production_batch'
       ) input_location ON TRUE
       LEFT JOIN "${schema}".warehouses input_warehouse
         ON input_warehouse.id = input_location.warehouse_id
       WHERE pb.id = $1
         AND (
           product_warehouse.type = 'CENTRAL'
           OR product_warehouse.branch_id = $2
           OR (product_warehouse.type = 'ADICIONAL' AND product_warehouse.branch_id IS NULL)
         )`,
      [batchId, branchId]
    );
    if (!batchResult.rows.length) {
      return res.status(404).json({ error: 'Producción no encontrada' });
    }

    const allocationTable = await client.query(
      'SELECT to_regclass($1) IS NOT NULL AS available',
      [`${schema}.production_batch_item_fifo_allocations`]
    );
    const hasFifoAllocations = allocationTable.rows[0]?.available === true;
    const allocationSelect = hasFifoAllocations
      ? `COALESCE(
           jsonb_agg(
             jsonb_build_object(
               'fifo_lot_id', allocation.raw_material_fifo_lot_id,
               'quantity', allocation.quantity,
               'unit_cost', allocation.unit_cost,
               'total_cost', allocation.total_cost,
               'purchase_date', fifo_lot.purchase_date,
               'source_reference', fifo_lot.source_reference
             )
             ORDER BY allocation.created_at, allocation.id
           ) FILTER (WHERE allocation.id IS NOT NULL),
           '[]'::jsonb
         )`
      : `'[]'::jsonb`;
    const allocationJoins = hasFifoAllocations
      ? `LEFT JOIN "${schema}".production_batch_item_fifo_allocations allocation
           ON allocation.production_batch_item_id = item.id
         LEFT JOIN "${schema}".raw_material_fifo_lots fifo_lot
           ON fifo_lot.id = allocation.raw_material_fifo_lot_id`
      : '';
    const allocationGroupBy = hasFifoAllocations
      ? `GROUP BY item.id, item.raw_material_id, item.source_recipe_id,
                  item.quantity, item.unit_cost, item.total_cost,
                  material.name, material.code, material.unit, source_product.name`
      : '';
    const [materialsResult, finishedLotsResult] = await Promise.all([
      client.query(
        `SELECT
           item.id,
           item.raw_material_id,
           material.name AS raw_material_name,
           material.code AS raw_material_code,
           material.unit AS raw_material_unit,
           item.source_recipe_id,
           source_product.name AS source_recipe_product_name,
           item.quantity,
           item.unit_cost,
           item.total_cost,
           ${allocationSelect} AS fifo_allocations
         FROM "${schema}".production_batch_items item
         JOIN "${schema}".raw_materials material ON material.id = item.raw_material_id
         LEFT JOIN "${schema}".recipes source_recipe ON source_recipe.id = item.source_recipe_id
         LEFT JOIN "${schema}".products source_product ON source_product.id = source_recipe.product_id
         ${allocationJoins}
         WHERE item.production_batch_id = $1
         ${allocationGroupBy}
         ORDER BY material.name, item.id`,
        [batchId]
      ),
      client.query(
        `SELECT
           lot.id,
           lot.quantity,
           lot.remaining_quantity,
           lot.unit_cost,
           lot.purchase_date,
           lot.created_at,
           warehouse.name AS warehouse_name
         FROM "${schema}".fifo_lots lot
         LEFT JOIN "${schema}".warehouses warehouse ON warehouse.id = lot.warehouse_id
         WHERE lot.production_batch_id = $1
         ORDER BY lot.created_at, lot.id`,
        [batchId]
      )
    ]);

    return res.json({
      batch: batchResult.rows[0],
      consumed_materials: materialsResult.rows,
      finished_lots: finishedLotsResult.rows
    });
  } catch (error) {
    console.error('Production batch detail failed:', error);
    return res.status(error.status || 500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

router.post('/batches', authMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;

  try {
    const schema = await getSchemaName(req);
    const { product_id: productId } = req.body;
    const rawMaterialWarehouseId = Number(
      req.body.raw_material_warehouse_id ?? req.body.warehouse_id
    );
    const productWarehouseId = Number(
      req.body.product_warehouse_id ?? req.body.warehouse_id
    );
    const quantityText = String(req.body.quantity ?? '');
    const quantity = Number(quantityText);
    const branchIdValue = Number(req.user?.branchId);
    const branchId = Number.isSafeInteger(branchIdValue) && branchIdValue > 0
      ? branchIdValue
      : null;
    const suppliedIdempotencyKey = req.get('Idempotency-Key');

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(productId || '') ||
        !Number.isSafeInteger(rawMaterialWarehouseId) || rawMaterialWarehouseId <= 0 ||
        !Number.isSafeInteger(productWarehouseId) || productWarehouseId <= 0 ||
        !quantityPattern.test(quantityText) || !Number.isSafeInteger(quantity) || quantity <= 0) {
      return res.status(400).json({
        error: 'Producto, bodegas activas para insumos y producto terminado, y cantidad entera positiva son requeridos'
      });
    }
    if (suppliedIdempotencyKey && !/^[A-Za-z0-9._:-]{1,100}$/.test(suppliedIdempotencyKey)) {
      return res.status(400).json({ error: 'Idempotency-Key inválida' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const batchId = suppliedIdempotencyKey
      ? idempotentUuid(`${schema}:${req.user.userId}:production:${suppliedIdempotencyKey}`)
      : randomUUID();

    if (suppliedIdempotencyKey) {
      await client.query(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        [`${schema}:${req.user.userId}:production:${suppliedIdempotencyKey}`]
      );
      const priorBatch = await client.query(
        `SELECT *
         FROM "${schema}".production_batches
         WHERE id = $1
         FOR UPDATE`,
        [batchId]
      );
      if (priorBatch.rows.length) {
        const batch = priorBatch.rows[0];
        const priorMaterialWarehouses = await client.query(
          `SELECT DISTINCT warehouse_id
           FROM "${schema}".raw_material_movements
           WHERE reference_id = $1 AND reference_type = 'production_batch'`,
          [batchId]
        );
        const sameMaterialWarehouse = priorMaterialWarehouses.rows.length
          ? priorMaterialWarehouses.rows.length === 1 &&
            Number(priorMaterialWarehouses.rows[0].warehouse_id) === rawMaterialWarehouseId
          : Number(batch.warehouse_id) === rawMaterialWarehouseId;
        if (batch.product_id !== productId ||
            Number(batch.warehouse_id) !== productWarehouseId ||
            !sameMaterialWarehouse ||
            Number(batch.quantity) !== quantity ||
            batch.created_by !== req.user.userId) {
          await client.query('ROLLBACK');
          transactionStarted = false;
          return res.status(409).json({ error: 'La clave de idempotencia ya se usó con otra producción' });
        }
        const [productStock, consumedMaterials] = await Promise.all([
          client.query(
            `SELECT stock FROM "${schema}".products WHERE id = $1`,
            [productId]
          ),
          client.query(
            `SELECT pbi.*, rm.name AS raw_material_name
             FROM "${schema}".production_batch_items pbi
             JOIN "${schema}".raw_materials rm ON rm.id = pbi.raw_material_id
             WHERE pbi.production_batch_id = $1
             ORDER BY pbi.raw_material_id`,
            [batchId]
          )
        ]);
        await client.query('COMMIT');
        transactionStarted = false;
        return res.status(200).json({
          batch,
          product_stock: Number(productStock.rows[0]?.stock || 0),
          consumed_materials: consumedMaterials.rows,
          idempotent: true
        });
      }
    }

    const warehouseIds = [...new Set([rawMaterialWarehouseId, productWarehouseId])];
    const warehousesResult = await client.query(
      `SELECT id, name, type, branch_id
       FROM "${schema}".warehouses
       WHERE id = ANY($1::int[])
         AND active = TRUE
         AND (
           (type = 'CENTRAL' AND branch_id IS NULL)
           OR (type = 'SUCURSAL' AND branch_id = $2)
           OR (type = 'ADICIONAL' AND (branch_id IS NULL OR branch_id = $2))
         )
       ORDER BY id
       FOR SHARE`,
      [warehouseIds, branchId]
    );
    if (warehousesResult.rows.length !== warehouseIds.length) {
      const error = new Error('Una de las bodegas seleccionadas no existe o está inactiva');
      error.status = 409;
      throw error;
    }
    const rawMaterialWarehouse = warehousesResult.rows.find(
      warehouse => Number(warehouse.id) === rawMaterialWarehouseId
    );
    const productWarehouse = warehousesResult.rows.find(
      warehouse => Number(warehouse.id) === productWarehouseId
    );

    const productResult = await client.query(
      `SELECT p.id, p.name, p.stock, p.unit_cost, r.id AS recipe_id
       FROM "${schema}".products p
       JOIN "${schema}".recipes r ON r.product_id = p.id AND r.is_active = TRUE
       WHERE p.id = $1
       ORDER BY r.created_at DESC
       LIMIT 1
       FOR UPDATE OF p, r`,
      [productId]
    );
    if (!productResult.rows.length) {
      const error = new Error('El producto no existe o no tiene una receta activa');
      error.status = 404;
      throw error;
    }
    const product = productResult.rows[0];
    const requirements = await getProductionRequirements(
      client.query.bind(client),
      schema,
      product.recipe_id,
      quantity
    );
    if (!requirements.length) {
      throw new Error('La receta no produjo requerimientos de materias primas');
    }

    const rawMaterialIds = requirements.map(item => item.raw_material_id).sort();
    const rawMaterialsResult = await client.query(
      `SELECT id, stock, unit
       FROM "${schema}".raw_materials
       WHERE id = ANY($1::uuid[])
       ORDER BY id
       FOR UPDATE`,
      [rawMaterialIds]
    );
    if (rawMaterialsResult.rows.length !== rawMaterialIds.length) {
      throw new Error('Una o más materias primas de la receta ya no existen');
    }

    const warehouseStocksResult = await client.query(
      `SELECT raw_material_id, quantity
       FROM "${schema}".raw_material_stock
       WHERE warehouse_id = $1 AND raw_material_id = ANY($2::uuid[])
       ORDER BY raw_material_id
       FOR UPDATE`,
      [rawMaterialWarehouseId, rawMaterialIds]
    );
    const warehouseStocks = new Map(
      warehouseStocksResult.rows.map(row => [row.raw_material_id, row])
    );
    const rawMaterials = new Map(
      rawMaterialsResult.rows.map(row => [row.id, row])
    );

    const missingComponents = [];
    for (const requirement of requirements) {
      const warehouseStock = warehouseStocks.get(requirement.raw_material_id);
      const rawMaterial = rawMaterials.get(requirement.raw_material_id);
      const available = Number(warehouseStock?.quantity || 0);
      if (!warehouseStock || available < requirement.quantity ||
          Number(rawMaterial.stock) < requirement.quantity) {
        missingComponents.push({
          raw_material_id: requirement.raw_material_id,
          raw_material_name: requirement.raw_material_name,
          unit: rawMaterial.unit,
          required_quantity: Number(requirement.quantity),
          warehouse_available_quantity: available,
          total_available_quantity: Number(rawMaterial.stock || 0)
        });
      }
    }
    if (missingComponents.length) {
      const error = new Error(
        `Stock insuficiente en ${rawMaterialWarehouse.name} para: ${
          missingComponents.map(component => component.raw_material_name).join(', ')
        }`
      );
      error.status = 409;
      error.missing_components = missingComponents;
      error.warehouse_name = rawMaterialWarehouse.name;
      throw error;
    }

    let totalCost = 0;
    const fifoLotsByMaterial = new Map();
    const fifoCosts = await consumeRawMaterialFifoRequirements({
      client,
      schema,
      warehouseId: rawMaterialWarehouseId,
      requirements
    });
    for (const [index, requirement] of requirements.entries()) {
      const fifoCost = fifoCosts[index];
      const averageCost = fifoCost?.averageCost == null
        ? NaN
        : Number(fifoCost.averageCost);
      const ingredientTotalCost = fifoCost?.totalCost == null
        ? NaN
        : Number(fifoCost.totalCost);
      if (!Number.isFinite(ingredientTotalCost) || ingredientTotalCost < 0 ||
          !Number.isFinite(averageCost) || averageCost < 0 ||
          !Array.isArray(fifoCost?.usedLots) || fifoCost.usedLots.length === 0) {
        const error = new Error(
          `Costo FIFO inválido para la materia prima ${requirement.raw_material_id}`
        );
        error.status = 422;
        throw error;
      }
      requirement.unit_cost = fifoCost.averageCost;
      requirement.total_cost = Number(ingredientTotalCost.toFixed(4));
      fifoLotsByMaterial.set(requirement.raw_material_id, fifoCost.usedLots);
      totalCost += requirement.total_cost;
    }

    const batchNumber = `PR-${batchId}`;
    const unitCost = quantity > 0 ? totalCost / quantity : 0;
    if (!Number.isFinite(totalCost) || totalCost < 0 ||
        !Number.isFinite(unitCost) || unitCost < 0) {
      const error = new Error('El costo FIFO de la producción no es válido');
      error.status = 422;
      throw error;
    }
    const batchResult = await client.query(
      `INSERT INTO "${schema}".production_batches (
         id, batch_number, product_id, recipe_id, warehouse_id,
         quantity, unit_cost, total_cost, created_by
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        batchId,
        batchNumber,
        productId,
        product.recipe_id,
        productWarehouseId,
        quantity,
        unitCost,
        totalCost,
        req.user.userId
      ]
    );

    for (const requirement of requirements) {
      const stock = await changeRawMaterialStock(client, {
        schema,
        rawMaterialId: requirement.raw_material_id,
        warehouseId: rawMaterialWarehouseId,
        delta: -requirement.quantity,
        unitCost: requirement.unit_cost,
        branchId: rawMaterialWarehouse.type === 'CENTRAL' ? null : branchId,
        allowCentral: true
      });

      const productionItemResult = await client.query(
        `INSERT INTO "${schema}".production_batch_items (
           production_batch_id, raw_material_id, source_recipe_id,
           quantity, unit_cost, total_cost
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          batchId,
          requirement.raw_material_id,
          requirement.source_recipe_id,
          requirement.quantity,
          requirement.unit_cost,
          requirement.total_cost
        ]
      );
      await persistProductionBatchItemFifoAllocations({
        client,
        schema,
        productionBatchItemId: productionItemResult.rows[0]?.id,
        quantity: requirement.quantity,
        totalCost: requirement.total_cost,
        usedLots: fifoLotsByMaterial.get(requirement.raw_material_id)
      });
      await client.query(
        `INSERT INTO "${schema}".raw_material_movements (
           raw_material_id, movement_type, quantity, previous_stock, current_stock,
           reference_id, reference_type, notes, warehouse_id, unit_cost
         )
         VALUES (
           $1, 'production', $2, $3, $4, $5, 'production_batch', $6, $7, $8
         )`,
        [
          requirement.raw_material_id,
          -requirement.quantity,
          stock.previousTotal,
          stock.total,
          batchId,
          `Consumo para lote ${batchNumber}`,
          rawMaterialWarehouseId,
          requirement.unit_cost
        ]
      );
    }

    const productStock = await changeProductStock(client, {
      schema,
      productId,
      warehouseId: productWarehouseId,
      delta: quantity,
      unitCost,
      branchId: productWarehouse.type === 'CENTRAL' ? null : branchId,
      allowCentral: true
    });
    await client.query(
      `INSERT INTO "${schema}".inventory_movements (
         product_id, type, quantity, unit_cost, reference_id, reference_type, notes, applied, warehouse_id
       )
       VALUES ($1, 'production_in', $2, $3, $4, 'production_batch', $5, TRUE, $6)`,
      [
        productId,
        quantity,
        unitCost,
        batchId,
        `Producción ${batchNumber} en bodega ${productWarehouseId}`,
        productWarehouseId
      ]
    );
    await client.query(
      `INSERT INTO "${schema}".fifo_lots (
         product_id, warehouse_id, production_batch_id, quantity,
         remaining_quantity, unit_cost, purchase_date, is_active
       )
       VALUES ($1, $2, $3, $4, $4, $5, CURRENT_DATE, TRUE)`,
      [productId, productWarehouseId, batchId, quantity, unitCost]
    );

    await client.query('COMMIT');
    transactionStarted = false;
    return res.status(201).json({
      batch: batchResult.rows[0],
      product_stock: productStock.total,
      consumed_materials: requirements
    });
  } catch (error) {
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Production rollback failed:', rollbackError);
      }
    }
    console.error('Production batch failed:', error);
    return res.status(error.status || 500).json({
      error: error.message,
      ...(error.missing_components
        ? {
            missing_components: error.missing_components,
            warehouse_name: error.warehouse_name
          }
        : {})
    });
  } finally {
    if (client) client.release();
  }
});

export default router;
