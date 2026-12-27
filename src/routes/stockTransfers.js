import { createHash, randomUUID } from 'crypto';
import express from 'express';
import { getClient } from '../config/database.js';
import { authMiddleware } from '../middleware/auth.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import {
  applyMovement,
  changeRawMaterialStock
} from '../services/inventoryStockService.js';
import { consumeFifoLots } from '../services/fifoService.js';
import { transferRawMaterialFifoLots } from '../services/rawMaterialFifoService.js';
import {
  loadCurrentRole,
  requireFeatureAction
} from '../middleware/requireFeatureAction.js';
import { emitRealtimeOperation } from '../socket.js';

const router = express.Router();
const quantityPattern = /^\d+(?:\.\d{1,3})?$/;
const businessWideRoleNames = new Set([
  'admin',
  'administrator',
  'administrador',
  'owner',
  'bodeguero',
  'warehouse',
  'almacenero',
  'inventory'
]);

const idempotentUuid = value => {
  const hash = createHash('sha256').update(value).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;
};

router.post('/', authMiddleware, requireFeatureAction('inventory.adjustments', 'create'), async (req, res) => {
  let client;
  let transactionStarted = false;

  try {
    const schema = await getSchemaName(req);
    const fromWarehouseId = Number(req.body.from_warehouse_id);
    const toWarehouseId = Number(req.body.to_warehouse_id);
    const items = req.body.items;
    const suppliedIdempotencyKey = req.get('Idempotency-Key');

    if (!Number.isSafeInteger(fromWarehouseId) || !Number.isSafeInteger(toWarehouseId) ||
        fromWarehouseId <= 0 || toWarehouseId <= 0 || fromWarehouseId === toWarehouseId) {
      return res.status(400).json({ error: 'Selecciona dos bodegas distintas y válidas' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Agrega al menos un producto a la transferencia' });
    }
    if (suppliedIdempotencyKey && !/^[A-Za-z0-9._:-]{1,100}$/.test(suppliedIdempotencyKey)) {
      return res.status(400).json({ error: 'Idempotency-Key inválida' });
    }

    const quantities = new Map();
    for (const item of items) {
      const quantityText = String(item.quantity ?? '');
      const quantity = Number(quantityText);
      const itemType = item.item_type;
      const itemId = itemType === 'raw_material' ? item.raw_material_id : item.product_id;
      if (!['product', 'raw_material'].includes(itemType) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId || '') ||
          !quantityPattern.test(quantityText) || !Number.isFinite(quantity) || quantity <= 0) {
        return res.status(400).json({ error: 'Cada ítem requiere un tipo, ID válido y cantidad positiva de hasta 3 decimales' });
      }
      const key = `${itemType}:${itemId}`;
      quantities.set(key, {
        item_type: itemType,
        item_id: itemId,
        quantity: (quantities.get(key)?.quantity || 0) + quantity
      });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const idempotencyScope = suppliedIdempotencyKey
      ? `${schema}:${req.user.userId}:transfer:${suppliedIdempotencyKey}`
      : null;
    const transferId = idempotencyScope ? idempotentUuid(idempotencyScope) : randomUUID();

    if (idempotencyScope) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [idempotencyScope]);
      const priorTransfer = await client.query(
        `SELECT *
         FROM "${schema}".stock_transfers
         WHERE id = $1
         FOR UPDATE`,
        [transferId]
      );
      if (priorTransfer.rows.length) {
        const transfer = priorTransfer.rows[0];
        const priorItems = await client.query(
          `SELECT product_id, raw_material_id, quantity
           FROM "${schema}".stock_transfer_items
           WHERE transfer_id = $1
           ORDER BY product_id NULLS LAST, raw_material_id NULLS LAST`,
          [transferId]
        );
        const expectedItems = [...quantities.values()]
          .map(item => ({
            product_id: item.item_type === 'product' ? item.item_id : null,
            raw_material_id: item.item_type === 'raw_material' ? item.item_id : null,
            quantity: item.quantity
          }))
          .sort((a, b) => `${a.product_id || ''}:${a.raw_material_id || ''}`.localeCompare(`${b.product_id || ''}:${b.raw_material_id || ''}`));
        const actualItems = priorItems.rows.map(item => ({
          product_id: item.product_id,
          raw_material_id: item.raw_material_id,
          quantity: Number(item.quantity)
        })).sort((a, b) =>
          `${a.product_id || ''}:${a.raw_material_id || ''}`.localeCompare(`${b.product_id || ''}:${b.raw_material_id || ''}`)
        );
        const sameRequest =
          Number(transfer.from_warehouse_id) === fromWarehouseId &&
          Number(transfer.to_warehouse_id) === toWarehouseId &&
          transfer.created_by === req.user.userId &&
          JSON.stringify(actualItems) === JSON.stringify(expectedItems);
        if (!sameRequest) {
          await client.query('ROLLBACK');
          transactionStarted = false;
          return res.status(409).json({ error: 'La clave de idempotencia ya se usó con otra transferencia' });
        }
        await client.query('COMMIT');
        transactionStarted = false;
        emitRealtimeOperation({
          businessId: req.businessId || req.user?.businessId,
          branchId: req.branchId || req.user?.branchId,
          operation: 'transfer',
          action: 'created',
          context: { transferId: transferResult.rows[0].id }
        });
        return res.status(200).json({
          transfer,
          items: priorItems.rows,
          idempotent: true
        });
      }
    }

    const warehouseRows = await client.query(
      `SELECT id, name, type, branch_id
       FROM "${schema}".warehouses
       WHERE id = ANY($1::integer[])
         AND active = TRUE
         AND type IN ('CENTRAL', 'SUCURSAL', 'ADICIONAL')
       ORDER BY id
       FOR SHARE`,
      [[fromWarehouseId, toWarehouseId]]
    );
    if (warehouseRows.rows.length !== 2) {
      const error = new Error('Las bodegas deben existir y estar activas');
      error.status = 409;
      throw error;
    }
    const fromWarehouse = warehouseRows.rows.find(row => Number(row.id) === fromWarehouseId);
    const toWarehouse = warehouseRows.rows.find(row => Number(row.id) === toWarehouseId);
    const normalizeWarehouseBranch = warehouse => {
      if (warehouse.type === 'CENTRAL') {
        if (warehouse.branch_id != null) {
          throw Object.assign(
            new Error('La bodega central no puede tener sucursal'),
            { status: 409 }
          );
        }
        return null;
      }
      if (warehouse.branch_id == null) {
        throw Object.assign(
          new Error('Las bodegas de sucursal requieren una sucursal activa'),
          { status: 409 }
        );
      }
      return Number(warehouse.branch_id);
    };
    const fromBranchId = normalizeWarehouseBranch(fromWarehouse);
    const toBranchId = normalizeWarehouseBranch(toWarehouse);
    const branchIds = [...new Set([fromBranchId, toBranchId].filter(Boolean))];
    if (branchIds.length) {
      const activeBranches = await client.query(
        `SELECT id
         FROM "${schema}".branches
         WHERE id = ANY($1::integer[])
           AND active = TRUE
         ORDER BY id`,
        [branchIds]
      );
      if (activeBranches.rows.length !== branchIds.length) {
        const error = new Error('Las bodegas deben pertenecer a sucursales activas');
        error.status = 409;
        throw error;
      }
    }

    const role = await loadCurrentRole(req);
    const roleNames = [role?.roleCode, role?.roleName]
      .filter(Boolean)
      .map(value => String(value).trim().toLowerCase());
    const hasBusinessWideScope = role?.isOwner === true ||
      roleNames.some(value => businessWideRoleNames.has(value));
    const currentBranchId = Number(req.branchId || req.user.branchId);
    if (!hasBusinessWideScope &&
        (fromBranchId !== currentBranchId || toBranchId !== currentBranchId)) {
      const error = new Error('Las bodegas no pertenecen a la sucursal autorizada');
      error.status = 409;
      throw error;
    }

    const transferNumber = `TR-${transferId}`;
    const transferResult = await client.query(
      `INSERT INTO "${schema}".stock_transfers (
         id, transfer_number, from_branch_id, to_branch_id,
         from_warehouse_id, to_warehouse_id, status, notes, created_by, completed_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, 'completed', $7, $8, NOW())
       RETURNING *`,
      [
        transferId,
        transferNumber,
        fromBranchId,
        toBranchId,
        fromWarehouseId,
        toWarehouseId,
        req.body.notes || null,
        req.user.userId
      ]
    );

    const transferItems = [];
    for (const { item_type: itemType, item_id: itemId, quantity } of [...quantities.values()]
      .sort((a, b) => `${a.item_type}:${a.item_id}`.localeCompare(`${b.item_type}:${b.item_id}`))) {
      if (itemType === 'raw_material') {
        const materialResult = await client.query(
          `SELECT id, name FROM "${schema}".raw_materials WHERE id = $1 FOR UPDATE`,
          [itemId]
        );
        if (!materialResult.rows.length) {
          const error = new Error(`Materia prima ${itemId} no encontrada`);
          error.status = 404;
          throw error;
        }

        const locationStocks = await client.query(
          `SELECT warehouse_id, quantity
           FROM "${schema}".raw_material_stock
           WHERE raw_material_id = $1 AND warehouse_id = ANY($2::integer[])
           ORDER BY warehouse_id
           FOR UPDATE`,
          [itemId, [fromWarehouseId, toWarehouseId]]
        );
        const source = locationStocks.rows.find(row => Number(row.warehouse_id) === fromWarehouseId);
        const destination = locationStocks.rows.find(row => Number(row.warehouse_id) === toWarehouseId);
        if (!source || Number(source.quantity) < quantity) {
          const error = new Error(`Stock insuficiente en la bodega de origen para ${materialResult.rows[0].name}`);
          error.status = 409;
          throw error;
        }
        const fifoResult = await transferRawMaterialFifoLots({
          client,
          schema,
          rawMaterialId: itemId,
          fromWarehouseId,
          toWarehouseId,
          quantity,
          referenceId: transferId
        });
        const unitCost = fifoResult.averageCost;
        const sourceBefore = Number(source.quantity);
        const sourceAfter = sourceBefore - quantity;
        const destinationBefore = Number(destination?.quantity || 0);
        const destinationAfter = destinationBefore + quantity;

        await changeRawMaterialStock(client, {
          schema,
          rawMaterialId: itemId,
          warehouseId: fromWarehouseId,
          delta: -quantity,
          unitCost,
          updateAggregateCost: false,
          branchId: fromBranchId,
          allowCentral: true
        });
        await changeRawMaterialStock(client, {
          schema,
          rawMaterialId: itemId,
          warehouseId: toWarehouseId,
          delta: quantity,
          unitCost,
          updateAggregateCost: false,
          branchId: toBranchId,
          allowCentral: true
        });

        const transferItemResult = await client.query(
          `INSERT INTO "${schema}".stock_transfer_items
             (transfer_id, product_id, raw_material_id, quantity, unit_cost)
           VALUES ($1, NULL, $2, $3, $4)
           RETURNING *`,
          [transferId, itemId, quantity, unitCost]
        );
        const transferNotes = `Transferencia de ${fromWarehouse.name} a ${toWarehouse.name}`;
        await client.query(
          `INSERT INTO "${schema}".raw_material_movements (
             raw_material_id, movement_type, quantity, previous_stock, current_stock,
             reference_id, reference_type, notes, warehouse_id, unit_cost
           )
           VALUES
             ($1, 'transfer_out', $2, $3, $4, $5, 'stock_transfer', $6, $7, $8),
             ($1, 'transfer_in', $9, $10, $11, $5, 'stock_transfer', $12, $13, $8)`,
          [
            itemId,
            -quantity,
            sourceBefore,
            sourceAfter,
            transferId,
            transferNotes,
            fromWarehouseId,
            unitCost,
            quantity,
            destinationBefore,
            destinationAfter,
            transferNotes,
            toWarehouseId
          ]
        );
        transferItems.push({
          ...transferItemResult.rows[0],
          item_name: materialResult.rows[0].name
        });
        continue;
      }

      const productResult = await client.query(
        `SELECT name FROM "${schema}".products WHERE id = $1 FOR UPDATE`,
        [itemId]
      );
      if (!productResult.rows.length) {
        const error = new Error(`Producto ${itemId} no encontrado`);
        error.status = 404;
        throw error;
      }
      await client.query(
        `SELECT warehouse_id
         FROM "${schema}".product_stock
         WHERE product_id = $1 AND warehouse_id = ANY($2::integer[])
         ORDER BY warehouse_id
         FOR UPDATE`,
        [itemId, [fromWarehouseId, toWarehouseId]]
      );

      const fifoResult = await consumeFifoLots({
        client,
        schema,
        productId: itemId,
        warehouseId: fromWarehouseId,
        quantity
      });
      const unitCost = fifoResult.averageCost;

      await applyMovement(client, {
        schemaName: schema,
        productId: itemId,
        warehouseId: fromWarehouseId,
        branchId: fromBranchId,
        type: 'transfer_out',
        quantity,
        referenceType: 'stock_transfer',
        referenceId: transferId,
        userId: req.user.userId,
        notes: `Transferencia de ${fromWarehouse.name} a ${toWarehouse.name}`,
        unitCost,
        allowCentral: true
      });
      const transferItemResult = await client.query(
        `INSERT INTO "${schema}".stock_transfer_items
           (transfer_id, product_id, raw_material_id, quantity, unit_cost)
         VALUES ($1, $2, NULL, $3, $4)
         RETURNING *`,
        [transferId, itemId, quantity, unitCost]
      );
      const transferItem = transferItemResult.rows[0];

      await applyMovement(client, {
        schemaName: schema,
        productId: itemId,
        warehouseId: toWarehouseId,
        branchId: toBranchId,
        type: 'transfer_in',
        quantity,
        unitCost,
        referenceType: 'stock_transfer',
        referenceId: transferId,
        userId: req.user.userId,
        notes: `Transferencia de ${fromWarehouse.name} a ${toWarehouse.name}`,
        allowCentral: true
      });
      for (const lot of fifoResult.usedLots) {
        await client.query(
          `INSERT INTO "${schema}".fifo_lots (
             product_id, warehouse_id, transfer_id, transfer_item_id,
             source_fifo_lot_id, quantity, remaining_quantity, unit_cost,
             purchase_date, is_active
           )
           VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, TRUE)`,
          [
            itemId, toWarehouseId, transferId, transferItem.id,
            lot.lotId, lot.quantity, lot.unitCost, lot.purchaseDate
          ]
        );
      }
      transferItems.push({
        ...transferItem,
        item_name: productResult.rows[0].name
      });
    }

    await client.query('COMMIT');
    transactionStarted = false;
    emitRealtimeOperation({
      businessId: req.businessId || req.user?.businessId,
      branchId: req.branchId || req.user?.branchId,
      operation: 'transfer',
      action: 'created',
      context: { transferId: transferResult.rows[0].id }
    });
    return res.status(201).json({
      transfer: transferResult.rows[0],
      items: transferItems
    });
  } catch (error) {
    if (client && transactionStarted) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        console.error('Stock transfer rollback failed:', rollbackError);
      }
    }
    console.error('Stock transfer failed:', error);
    return res.status(error.status || 500).json({ error: error.message });
  } finally {
    if (client) client.release();
  }
});

export default router;
