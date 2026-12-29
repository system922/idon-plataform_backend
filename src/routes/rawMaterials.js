// routes/rawMaterials.js
import express from 'express';
import { getClient, query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { changeRawMaterialStock } from '../services/inventoryStockService.js';
import { consumeRawMaterialFifoLots } from '../services/rawMaterialFifoService.js';
import { resolveAdjustmentType } from '../services/adjustmentCatalog.js';
import { requireAnyFeatureAction } from '../middleware/requireFeatureAction.js';

const router = express.Router();
const recipeFeatureRefs = ['inventory.recipes', 'inventory.composite_products'];
const requireRecipeAction = action => requireAnyFeatureAction(recipeFeatureRefs, action);

// ── GET todas las materias primas ──
router.get('/', authMiddleware, requireAnyFeatureAction([
  ...recipeFeatureRefs,
  'inventory.physical',
  'reports.inventory',
], 'read'), async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const result = await query(`
      SELECT * FROM "${schema}".raw_materials
      WHERE is_active = true
      ORDER BY name
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('❌ Error en GET /raw-materials:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── GET materia prima por ID ──
router.get('/:id', authMiddleware, requireRecipeAction('read'), async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const result = await query(
      `SELECT * FROM "${schema}".raw_materials WHERE id = $1`,
      [req.params.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ error: 'Materia prima no encontrada' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('❌ Error en GET /raw-materials/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id/stock', authMiddleware, requireRecipeAction('read'), async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const branchId = Number(req.user?.branchId) || null;
    const result = await query(
      `SELECT m.id, m.stock AS total_stock,
              COALESCE((
                SELECT SUM(all_stock.quantity)
                FROM "${schema}".raw_material_stock all_stock
                WHERE all_stock.raw_material_id = m.id
              ), 0) AS assigned_stock,
              COALESCE(
                jsonb_agg(
                  jsonb_build_object(
                    'warehouse_id', w.id,
                    'warehouse_name', w.name,
                    'warehouse_type', w.type,
                    'quantity', COALESCE(s.quantity, 0),
                    'average_unit_cost', COALESCE(s.average_unit_cost, 0)
                  )
                  ORDER BY CASE w.type WHEN 'CENTRAL' THEN 0 WHEN 'SUCURSAL' THEN 1 ELSE 2 END, w.name
                ) FILTER (WHERE w.id IS NOT NULL),
                '[]'::jsonb
              ) AS warehouses
       FROM "${schema}".raw_materials m
       LEFT JOIN "${schema}".warehouses w
         ON w.active = TRUE
        AND (
          w.type = 'CENTRAL'
          OR w.branch_id IS NULL
          OR w.branch_id = $2
        )
       LEFT JOIN "${schema}".raw_material_stock s
         ON s.raw_material_id = m.id AND s.warehouse_id = w.id
       WHERE m.id = $1 AND m.is_active = TRUE
       GROUP BY m.id, m.stock`,
      [req.params.id, branchId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Materia prima no encontrada' });

    const stock = result.rows[0];
    const total = Number(stock.total_stock || 0);
    const assigned = Number(stock.assigned_stock || 0);
    const unassigned = total - assigned;
    if (unassigned < -0.0005) {
      return res.status(409).json({ error: 'El stock agregado es menor que las existencias asignadas; requiere conciliación' });
    }

    res.json({
      total_stock: total,
      assigned_stock: assigned,
      historical_unassigned_stock: Math.max(0, unassigned),
      warehouses: stock.warehouses
    });
  } catch (err) {
    console.error('❌ Error en GET /raw-materials/:id/stock:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── POST crear materia prima ──
router.post('/', authMiddleware, requireRecipeAction('create'), async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { code, name, description, unit, stock, min_stock, unit_cost, barcode, sku } = req.body;
    
    if (!code) return res.status(400).json({ error: 'El código es requerido' });
    if (!name) return res.status(400).json({ error: 'El nombre es requerido' });
    if (!unit) return res.status(400).json({ error: 'La unidad es requerida' });
    if (Number(stock || 0) !== 0) {
      return res.status(400).json({ error: 'El stock inicial debe registrarse como movimiento de una bodega específica' });
    }
    
    // Verificar que el código no exista
    const existing = await query(
      `SELECT id FROM "${schema}".raw_materials WHERE code = $1`,
      [code]
    );
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'Ya existe una materia prima con este código' });
    }
    
    const result = await query(`
      INSERT INTO "${schema}".raw_materials
        (code, name, description, unit, stock, min_stock, unit_cost, barcode, sku)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *
    `, [code, name, description || null, unit, 0, min_stock || 0, unit_cost || 0, barcode || null, sku || null]);
    
    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('❌ Error en POST /raw-materials:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/movements', authMiddleware, requireRecipeAction('update'), async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    const quantity = Number(req.body.quantity);
    const warehouseId = Number(req.body.warehouse_id);
    const type = req.body.type;
    const adjustmentType = resolveAdjustmentType(type);
    const delta = adjustmentType
      ? quantity * (adjustmentType.direction === 'IN' ? 1 : -1)
      : 0;
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    const userId = req.user?.userId;
    if (!Number.isSafeInteger(warehouseId) || warehouseId <= 0 ||
        !Number.isFinite(quantity) || quantity <= 0 || !delta || !reason || !userId) {
      return res.status(400).json({ error: 'Bodega, tipo, cantidad positiva, motivo y usuario autenticado son requeridos' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const warehouse = await client.query(
      `SELECT id
       FROM "${schema}".warehouses
       WHERE id = $1 AND active = TRUE
         AND (type = 'CENTRAL' OR branch_id IS NULL OR branch_id = $2)
       FOR SHARE`,
      [warehouseId, Number(req.user?.branchId) || null]
    );
    if (!warehouse.rows.length) {
      const error = new Error('La bodega no existe, está inactiva o no está disponible para esta sucursal');
      error.status = 409;
      throw error;
    }

    const costValue = req.body.unit_cost;
    const unitCost = adjustmentType.direction === 'IN' && costValue !== undefined && costValue !== ''
      ? Number(costValue)
      : null;
    if (unitCost !== null && (!Number.isFinite(unitCost) || unitCost < 0)) {
      const error = new Error('El costo unitario debe ser un número no negativo');
      error.status = 400;
      throw error;
    }
    const fifoCost = delta < 0
      ? await consumeRawMaterialFifoLots({
          client,
          schema,
          rawMaterialId: req.params.id,
          warehouseId,
          quantity
        })
      : null;
    const stock = await changeRawMaterialStock(client, {
      schema,
      rawMaterialId: req.params.id,
      warehouseId,
      delta,
      unitCost: fifoCost?.averageCost ?? unitCost,
      branchId: Number(req.branchId || req.user?.branchId) || null
    });
    const movementUnitCost = fifoCost?.averageCost ?? unitCost ?? stock.unitCost;

    const movement = await client.query(
      `INSERT INTO "${schema}".raw_material_movements (
         raw_material_id, movement_type, quantity, previous_stock, current_stock,
         reference_type, notes, warehouse_id, unit_cost, created_by
       )
       VALUES ($1, $2, $3, $4, $5, 'manual_adjustment', $6, $7, $8, $9)
       RETURNING *`,
      [
        req.params.id,
        adjustmentType.storedType,
        delta,
        stock.previousTotal,
        stock.total,
        reason,
        warehouseId,
        movementUnitCost,
        userId
      ]
    );

    if (delta > 0) {
      await client.query(
        `INSERT INTO "${schema}".raw_material_fifo_lots (
           id, raw_material_id, warehouse_id, quantity, remaining_quantity,
           unit_cost, purchase_date, source_reference
         )
         VALUES ($1, $2, $3, $4, $4, $5, CURRENT_DATE, $6)`,
        [
          movement.rows[0].id,
          req.params.id,
          warehouseId,
          quantity,
          movementUnitCost,
          `raw_material_movement:${movement.rows[0].id}`
        ]
      );
    }

    await client.query('COMMIT');
    transactionStarted = false;
    res.status(201).json(movement.rows[0]);
  } catch (err) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Raw material movement rollback failed:', rollbackError);
      });
    }
    console.error('❌ Error en POST /raw-materials/:id/movements:', err);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

// ── PUT actualizar materia prima ──
router.put('/:id', authMiddleware, requireRecipeAction('update'), async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { code, name, description, unit, stock, min_stock, unit_cost, barcode, sku, is_active } = req.body;
    if (stock !== undefined) {
      return res.status(400).json({ error: 'No se puede editar el stock total; registra un movimiento en una bodega específica' });
    }
    
    const result = await query(`
      UPDATE "${schema}".raw_materials
      SET 
        code = COALESCE($1, code),
        name = COALESCE($2, name),
        description = COALESCE($3, description),
        unit = COALESCE($4, unit),
        min_stock = COALESCE($5, min_stock),
        unit_cost = COALESCE($6, unit_cost),
        barcode = COALESCE($7, barcode),
        sku = COALESCE($8, sku),
        is_active = COALESCE($9, is_active),
        updated_at = NOW()
      WHERE id = $10
      RETURNING *
    `, [code, name, description, unit, min_stock, unit_cost, barcode, sku, is_active, req.params.id]);
    
    if (!result.rows.length) {
      return res.status(404).json({ error: 'Materia prima no encontrada' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('❌ Error en PUT /raw-materials/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE (soft delete) materia prima ──
router.delete('/:id', authMiddleware, requireRecipeAction('delete'), async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const result = await query(`
      UPDATE "${schema}".raw_materials
      SET is_active = false, updated_at = NOW()
      WHERE id = $1
      RETURNING id
    `, [req.params.id]);
    
    if (!result.rows.length) {
      return res.status(404).json({ error: 'Materia prima no encontrada' });
    }
    res.json({ success: true });
  } catch (err) {
    console.error('❌ Error en DELETE /raw-materials/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

router.post('/composite', authMiddleware, requireRecipeAction('create'), async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    client = await getClient();
    const schema = await getSchemaName(req);
    const { code, name, description, unit, unit_cost, recipe } = req.body;
    
    await client.query('BEGIN');
    transactionStarted = true;
    
    // 1. Crear la receta
    const recipeResult = await client.query(`
      INSERT INTO "${schema}".recipes 
        (description, yield_qty, yield_unit, is_active)
      VALUES ($1, $2, $3, true)
      RETURNING id
    `, [recipe.description, recipe.yield_qty, recipe.yield_unit]);
    
    const recipeId = recipeResult.rows[0].id;
    
    // 2. Crear la materia prima compuesta
    const materialResult = await client.query(`
      INSERT INTO "${schema}".raw_materials
        (code, name, description, unit, unit_cost, is_composite, recipe_id, is_active)
      VALUES ($1, $2, $3, $4, $5, true, $6, true)
      RETURNING id
    `, [code, name, description, unit, unit_cost, recipeId]);
    
    const materialId = materialResult.rows[0].id;
    
    // 3. Agregar los ingredientes a la receta
    for (const ing of recipe.ingredients) {
      await client.query(`
        INSERT INTO "${schema}".recipe_ingredients
          (recipe_id, raw_material_id, quantity, unit, unit_cost, total_cost)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [recipeId, ing.raw_material_id, ing.quantity, ing.unit, ing.unit_cost, ing.total_cost]);
    }
    
    await client.query('COMMIT');
    transactionStarted = false;
    res.status(201).json({ success: true, id: materialId });
  } catch (err) {
    if (transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Composite raw material rollback failed:', rollbackError);
      });
    }
    console.error('❌ Error en POST /raw-materials/composite:', err);
    res.status(500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

export default router;