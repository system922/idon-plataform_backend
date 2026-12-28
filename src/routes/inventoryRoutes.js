import express from 'express';
import { getClient, query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { emitToBranch, emitToBusiness } from '../socket.js';
import { invalidateReports } from '../utils/financialCache.js';
import FIFOService from '../services/fifoService.js';
import {
  changeProductStock,
  changeRawMaterialStock
} from '../services/inventoryStockService.js';
import { consumeRawMaterialFifoLots } from '../services/rawMaterialFifoService.js';
import {
  ADJUSTMENT_TYPES,
  getAdjustmentTypeCodes,
  resolveAdjustmentType
} from '../services/adjustmentCatalog.js';
import { appendBranchCondition, resolveBranchScope } from '../utils/branchScope.js';
import {
  requireAnyFeatureAction,
  requireFeatureAction,
} from '../middleware/requireFeatureAction.js';

const router = express.Router();

async function getWarehouseBranchId(dbQuery, schema, warehouseId) {
  if (warehouseId == null) {
    throw new Error('Warehouse is required for inventory event scope');
  }
  const { rows } = await dbQuery(
    `SELECT type, branch_id
     FROM "${schema}".warehouses
     WHERE id = $1
     LIMIT 1`,
    [warehouseId]
  );
  if (!rows.length) {
    throw new Error(`Warehouse ${warehouseId} not found for inventory event scope`);
  }
  if (rows[0].type === 'CENTRAL') return null;
  if (rows[0].branch_id == null) {
    throw new Error(`Warehouse ${warehouseId} has no branch for inventory event scope`);
  }
  return rows[0].branch_id;
}

function emitInventoryChanged(businessId, branchId, action) {
  const payload = { entity: 'inventory', action };
  if (branchId != null) {
    emitToBranch(businessId, branchId, 'data_changed', payload);
  } else {
    emitToBusiness(businessId, 'data_changed', payload);
  }
}
router.use(authMiddleware, (req, res, next) => {
  let featureRefs;
  let action;
  if (req.path === '/warehouses') {
    featureRefs = ['inventory.physical', 'inventory.adjustments', 'inventory.recipes'];
    action = 'read';
  } else if (req.path === '/adjustment-types') {
    featureRefs = ['inventory.adjustments'];
    action = 'read';
  } else if (req.path.startsWith('/physical')) {
    featureRefs = ['inventory.physical'];
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (req.path === '/physical') featureRefs.push('reports.inventory');
      action = 'read';
    } else if (req.method === 'POST' && /^\/physical\/[^/]+\/(close|reopen)$/.test(req.path)) action = 'update';
    else if (req.method === 'POST') action = 'create';
    else if (req.method === 'PUT' || req.method === 'PATCH') action = 'update';
    else if (req.method === 'DELETE') action = 'delete';
  } else if (req.path.startsWith('/closed') || req.path.startsWith('/movements')) {
    featureRefs = ['inventory.adjustments'];
    if (req.method === 'GET' || req.method === 'HEAD') {
      featureRefs.push('reports.inventory');
      action = 'read';
    } else if (req.method === 'POST' && req.path.startsWith('/closed/')) action = 'update';
    else if (req.method === 'POST') action = 'create';
    else if (req.method === 'PUT' || req.method === 'PATCH') action = 'update';
    else if (req.method === 'DELETE') action = 'delete';
  }
  if (!featureRefs || !action) return next();
  if (featureRefs.length === 1) {
    return requireFeatureAction(featureRefs[0], action)(req, res, next);
  }
  return requireAnyFeatureAction(featureRefs, action)(req, res, next);
});

router.get('/adjustment-types', authMiddleware, (req, res) => {
  res.json(ADJUSTMENT_TYPES.map(({ code, label, direction, requiresNote }) => ({
    code,
    label,
    direction,
    requiresNote
  })));
});

router.get('/warehouses', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const branchId = Number(req.branchId || req.user?.branchId);
    const scopedBranchId = Number.isSafeInteger(branchId) && branchId > 0
      ? branchId
      : null;
    const adjustmentScope = req.query?.scope === 'adjustment';
    const physicalScope = req.query?.scope === 'physical';
    let result;
    if (adjustmentScope) {
      result = await query(`
        SELECT id, code, name, type, branch_id
        FROM "${schema}".warehouses
        WHERE active = TRUE
          AND type IN ('SUCURSAL', 'ADICIONAL')
          AND branch_id = $1
        ORDER BY CASE type WHEN 'SUCURSAL' THEN 0 ELSE 1 END, name
      `, [scopedBranchId]);
    } else if (physicalScope) {
      const branchScope = await resolveBranchScope(
        schema,
        req.user,
        req.query.branch_id ?? req.query.branchId
      );
      const params = [];
      const branchCondition = appendBranchCondition('w', branchScope, params);
      result = await query(`
        SELECT w.id, w.code, w.name, w.type, w.branch_id, b.name AS branch_name
        FROM "${schema}".warehouses w
        LEFT JOIN "${schema}".branches b ON b.id = w.branch_id
        WHERE w.active = TRUE
          AND (
            w.type = 'CENTRAL'
            OR (
              w.type IN ('SUCURSAL', 'ADICIONAL')
              AND w.branch_id IS NOT NULL
              ${branchCondition ? `AND ${branchCondition}` : ''}
            )
          )
        ORDER BY CASE w.type WHEN 'CENTRAL' THEN 0 WHEN 'SUCURSAL' THEN 1 ELSE 2 END,
          w.branch_id, w.name
      `, params);
    } else {
      result = await query(`
        SELECT id, code, name, type, branch_id
        FROM "${schema}".warehouses
        WHERE active = TRUE
          AND (
            type = 'CENTRAL'
            OR branch_id IS NULL
            OR branch_id = $1
          )
        ORDER BY CASE type WHEN 'CENTRAL' THEN 0 WHEN 'SUCURSAL' THEN 1 ELSE 2 END, name
      `, [scopedBranchId]);
    }
    res.json(result.rows);
  } catch (err) {
    console.error('Error in GET /warehouses:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── Helper para obtener el usuario (global o tenant) ──────────────
const getUserInfo = async (schema, userId) => {
  if (!userId) return null;

  // 1. Buscar en public.users (usuarios globales - dueños de negocio)
  const globalUser = await query(`
    SELECT id, email, first_name, last_name, 'global' as source
    FROM public.users 
    WHERE id = $1
  `, [userId]);

  if (globalUser.rows.length) {
    return {
      ...globalUser.rows[0],
      is_global: true,
      is_tenant: false
    };
  }

  // 2. Buscar en tenant.users (usuarios del esquema)
  const tenantUser = await query(`
    SELECT id, email, first_name, last_name, 'tenant' as source
    FROM "${schema}".users 
    WHERE id = $1
  `, [userId]);

  if (tenantUser.rows.length) {
    return {
      ...tenantUser.rows[0],
      is_global: false,
      is_tenant: true
    };
  }

  return null;
};

const getPhysicalItemTable = inventoryType => (
  inventoryType === 'raw_material'
    ? 'inventory_physical_raw_material_items'
    : 'inventory_physical_items'
);

const getPhysicalInventoryItems = async (dbQuery, schema, inventoryId, inventoryType) => {
  if (inventoryType === 'raw_material') {
    const result = await dbQuery(`
      SELECT
        ipi.id,
        ipi.raw_material_id,
        ipi.material_name AS product_name,
        ipi.material_code AS product_code,
        rm.barcode AS product_barcode,
        rm.description AS product_description,
        ipi.unit,
        ipi.system_stock,
        ipi.counted_stock,
        ipi.difference,
        ipi.status,
        ipi.updated_at
      FROM "${schema}".inventory_physical_raw_material_items ipi
      LEFT JOIN "${schema}".raw_materials rm ON rm.id = ipi.raw_material_id
      WHERE ipi.inventory_id = $1
      ORDER BY ipi.material_name
    `, [inventoryId]);
    return result.rows;
  }

  const result = await dbQuery(`
    SELECT
      ipi.id,
      ipi.product_id,
      ipi.product_name,
      ipi.system_stock,
      ipi.counted_stock,
      ipi.difference,
      ipi.status,
      ipi.updated_at,
      p.code AS product_code,
      p.barcode AS product_barcode,
      p.description AS product_description,
      p.category_id,
      c.name AS category_name
    FROM "${schema}".inventory_physical_items ipi
    LEFT JOIN "${schema}".products p ON p.id = ipi.product_id
    LEFT JOIN "${schema}".categories c ON c.id = p.category_id
    WHERE ipi.inventory_id = $1
    ORDER BY ipi.product_name
  `, [inventoryId]);
  return result.rows;
};

/* ─────────────────────────────────────────────
   GET /api/inventory/physical
   Listar todos los inventarios físicos (VERSIÓN SIMPLIFICADA)
───────────────────────────────────────────── */
router.get('/physical', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const params = [];
    const branchCondition = appendBranchCondition('w', branchScope, params);
    const result = await query(`
      SELECT 
        ip.*,
        w.name AS warehouse_name,
        w.type AS warehouse_type,
        (
          SELECT COALESCE(
            (SELECT first_name || ' ' || last_name FROM public.users WHERE id = ip.created_by_global),
            (SELECT first_name || ' ' || last_name FROM "${schema}".users WHERE id = ip.created_by_tenant)
          )
        ) AS created_by_name,
        (
          SELECT COALESCE(
            (SELECT first_name || ' ' || last_name FROM public.users WHERE id = ip.closed_by_global),
            (SELECT first_name || ' ' || last_name FROM "${schema}".users WHERE id = ip.closed_by_tenant)
          )
        ) AS closed_by_name,
        CASE WHEN ip.inventory_type = 'raw_material' THEN
          (SELECT COUNT(*) FROM "${schema}".inventory_physical_raw_material_items WHERE inventory_id = ip.id)
        ELSE
          (SELECT COUNT(*) FROM "${schema}".inventory_physical_items WHERE inventory_id = ip.id)
        END AS total_items,
        CASE WHEN ip.inventory_type = 'raw_material' THEN
          (SELECT COUNT(*) FROM "${schema}".inventory_physical_raw_material_items WHERE inventory_id = ip.id AND status IN ('counted', 'adjusted'))
        ELSE
          (SELECT COUNT(*) FROM "${schema}".inventory_physical_items WHERE inventory_id = ip.id AND status IN ('counted', 'adjusted'))
        END AS counted_items,
        CASE WHEN ip.inventory_type = 'raw_material' THEN
          (SELECT COUNT(*) FROM "${schema}".inventory_physical_raw_material_items WHERE inventory_id = ip.id AND status = 'pending')
        ELSE
          (SELECT COUNT(*) FROM "${schema}".inventory_physical_items WHERE inventory_id = ip.id AND status = 'pending')
        END AS pending_items
      FROM "${schema}".inventory_physical ip
      LEFT JOIN "${schema}".warehouses w ON w.id = ip.warehouse_id
      ${branchCondition ? `WHERE (w.type = 'CENTRAL' OR ${branchCondition})` : ''}
      ORDER BY ip.created_at DESC
    `, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Error in GET /physical:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ─────────────────────────────────────────────
   POST /api/inventory/physical
   Crear un nuevo inventario físico
───────────────────────────────────────────── */
router.post('/physical', authMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const {
      categories,
      inventory_type: inventoryTypeValue,
      raw_material_ids: rawMaterialIdsValue,
      warehouse_id: warehouseIdValue,
      name: nameValue,
    } = req.body;
    const inventoryType = inventoryTypeValue || 'product';
    const rawMaterialIds = Array.isArray(rawMaterialIdsValue)
      ? [...new Set(rawMaterialIdsValue.map(String))]
      : [];
    const categoryIds = Array.isArray(categories)
      ? [...new Set(categories.map(Number))]
      : [];
    const name = (typeof nameValue === 'string' ? nameValue.trim() : '')
      || `Inventario ${new Date().toLocaleDateString()}`;
    const warehouseId = Number(warehouseIdValue);
    const userId = req.user?.id || req.user?.userId;

    if (name.length > 150) {
      return res.status(400).json({ error: 'El nombre no puede superar 150 caracteres' });
    }

    if (!userId) {
      return res.status(400).json({ error: 'Usuario no identificado' });
    }

    // Obtener información del usuario
    const user = await getUserInfo(schema, userId);
    if (!user) {
      return res.status(400).json({ error: 'Usuario no encontrado en el sistema' });
    }

    if (!['product', 'raw_material'].includes(inventoryType)) {
      return res.status(400).json({ error: 'Tipo de inventario inválido' });
    }
    if (inventoryType === 'product' && !categoryIds.length) {
      return res.status(400).json({ error: 'Selecciona al menos una categoría' });
    }
    if (inventoryType === 'raw_material' && (
      rawMaterialIds.length === 0 ||
      rawMaterialIds.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
    )) {
      return res.status(400).json({ error: 'Selecciona al menos una materia prima válida' });
    }

    if (!Number.isSafeInteger(warehouseId) || warehouseId <= 0) {
      return res.status(400).json({ error: 'Debes seleccionar una bodega activa' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const warehouseResult = await client.query(
      `SELECT id, type, branch_id
       FROM "${schema}".warehouses
       WHERE id = $1 AND active = TRUE
         AND type IN ('CENTRAL', 'SUCURSAL', 'ADICIONAL')
       FOR SHARE`,
      [warehouseId]
    );
    if (!warehouseResult.rows.length) {
      const error = new Error('La bodega no existe o está inactiva');
      error.status = 409;
      throw error;
    }
    const warehouse = warehouseResult.rows[0];
    if (warehouse.type === 'CENTRAL') {
      await resolveBranchScope(
        schema,
        req.user,
        null,
        client.query.bind(client)
      );
    } else {
      if (warehouse.branch_id == null) {
        const error = new Error('La bodega no tiene una sucursal asignada');
        error.status = 409;
        throw error;
      }
      await resolveBranchScope(
        schema,
        req.user,
        Number(warehouse.branch_id),
        client.query.bind(client)
      );
    }

    const creatorColumn = user.is_global ? 'created_by_global' : 'created_by_tenant';
    const branchColumnResult = await client.query(
      `SELECT 1
       FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'inventory_physical'
         AND column_name = 'branch_id'`,
      [schema]
    );
    const inv = branchColumnResult.rows.length
      ? await client.query(`
          INSERT INTO "${schema}".inventory_physical
            (name, started_date, started_time, status, warehouse_id, branch_id, inventory_type, ${creatorColumn})
          VALUES ($1, CURRENT_DATE, CURRENT_TIME, 'open', $2, $3, $4, $5)
          RETURNING *
        `, [name, warehouseId, warehouseResult.rows[0].branch_id, inventoryType, userId])
      : await client.query(`
          INSERT INTO "${schema}".inventory_physical
            (name, started_date, started_time, status, warehouse_id, inventory_type, ${creatorColumn})
          VALUES ($1, CURRENT_DATE, CURRENT_TIME, 'open', $2, $3, $4)
          RETURNING *
        `, [name, warehouseId, inventoryType, userId]);
    const inventoryId = inv.rows[0].id;

    if (inventoryType === 'raw_material') {
      const materials = await client.query(
        `SELECT id
         FROM "${schema}".raw_materials
         WHERE id = ANY($1::uuid[]) AND is_active = TRUE`,
        [rawMaterialIds]
      );
      if (materials.rows.length !== rawMaterialIds.length) {
        const error = new Error('Una o más materias primas no existen o están inactivas');
        error.status = 400;
        throw error;
      }

      await client.query(`
        INSERT INTO "${schema}".inventory_physical_raw_material_items
          (inventory_id, raw_material_id, material_name, material_code, unit, system_stock, counted_stock, difference, status)
        SELECT
          $1,
          rm.id,
          rm.name,
          rm.code,
          rm.unit,
          COALESCE(stock.quantity, 0),
          NULL,
          NULL,
          'pending'
        FROM "${schema}".raw_materials rm
        LEFT JOIN "${schema}".raw_material_stock stock
          ON stock.raw_material_id = rm.id AND stock.warehouse_id = $2
        WHERE rm.id = ANY($3::uuid[]) AND rm.is_active = TRUE
      `, [inventoryId, warehouseId, rawMaterialIds]);
    } else {
      const validCategories = await client.query(
        `SELECT id FROM "${schema}".categories WHERE id = ANY($1::int[])`,
        [categoryIds]
      );
      if (validCategories.rows.length !== categoryIds.length) {
        const error = new Error('Una o más categorías no existen');
        error.status = 400;
        throw error;
      }

      for (const categoryId of categoryIds) {
        await client.query(`
          INSERT INTO "${schema}".inventory_physical_categories
          (inventory_id, category_id)
          VALUES ($1, $2)
        `, [inventoryId, categoryId]);
      }

      await client.query(`
        INSERT INTO "${schema}".inventory_physical_items
        (inventory_id, product_id, product_name, system_stock, counted_stock, difference, status)
        SELECT
          $1,
          p.id,
          p.name,
          COALESCE(ps.quantity, 0),
          NULL,
          NULL,
          'pending'
        FROM "${schema}".products p
        LEFT JOIN "${schema}".product_stock ps
          ON ps.product_id = p.id AND ps.warehouse_id = $2
        WHERE p.category_id = ANY($3::int[])
      `, [inventoryId, warehouseId, categoryIds]);
    }

    // Actualizar contadores
    await client.query(`
      UPDATE "${schema}".inventory_physical
      SET total_items = (SELECT COUNT(*) FROM "${schema}".${getPhysicalItemTable(inventoryType)} WHERE inventory_id = $1)
      WHERE id = $1
    `, [inventoryId]);

    await client.query('COMMIT');
    transactionStarted = false;
    const businessId = req.businessId || req.user?.businessId;
    emitInventoryChanged(businessId, warehouseResult.rows[0].branch_id, 'created');

    res.status(201).json(inv.rows[0]);
  } catch (err) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Inventory creation rollback failed:', rollbackError);
      });
    }
    console.error('Error in POST /physical:', err);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ─────────────────────────────────────────────
   PUT /api/inventory/physical/:id
   Editar un inventario abierto antes de iniciar el conteo
───────────────────────────────────────────── */
router.put('/physical/:id', authMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const inventoryId = Number(req.params.id);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const rawCategories = req.body?.categories;
    const rawMaterialIdsValue = req.body?.raw_material_ids;
    const categoryIds = Array.isArray(rawCategories)
      ? [...new Set(rawCategories.map(Number))]
      : [];
    const rawMaterialIds = Array.isArray(rawMaterialIdsValue)
      ? [...new Set(rawMaterialIdsValue.map(String))]
      : [];
    if (!Number.isSafeInteger(inventoryId) || inventoryId <= 0) {
      return res.status(400).json({ error: 'Inventario inválido' });
    }
    if (!name || name.length > 150) {
      return res.status(400).json({ error: 'El nombre es obligatorio y no debe superar 150 caracteres' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;

    const inventoryResult = await client.query(
      `SELECT id, status, warehouse_id, inventory_type
       FROM "${schema}".inventory_physical
       WHERE id = $1
       FOR UPDATE`,
      [inventoryId]
    );
    if (!inventoryResult.rows.length) {
      const error = new Error('Inventario físico no encontrado');
      error.status = 404;
      throw error;
    }

    const inventory = inventoryResult.rows[0];
    if (inventory.status !== 'open') {
      const error = new Error('Solo se pueden editar inventarios abiertos');
      error.status = 409;
      throw error;
    }
    const inventoryType = inventory.inventory_type || 'product';
    if (inventoryType === 'raw_material') {
      if (
        rawMaterialIds.length === 0 ||
        rawMaterialIds.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))
      ) {
        const error = new Error('Selecciona al menos una materia prima válida');
        error.status = 400;
        throw error;
      }
    } else if (
      categoryIds.length === 0 ||
      categoryIds.some(id => !Number.isSafeInteger(id) || id <= 0)
    ) {
      const error = new Error('Selecciona al menos una categoría válida');
      error.status = 400;
      throw error;
    }

    const countedItems = await client.query(
      `SELECT COUNT(*) AS count
       FROM "${schema}".${getPhysicalItemTable(inventoryType)}
       WHERE inventory_id = $1 AND status IN ('counted', 'adjusted')`,
      [inventoryId]
    );
    if (Number(countedItems.rows[0].count) > 0) {
      const error = new Error('No se puede editar un inventario que ya tiene productos contados');
      error.status = 409;
      throw error;
    }

    const updatedInventory = await client.query(
      `UPDATE "${schema}".inventory_physical
       SET name = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING *`,
      [name, inventoryId]
    );

    if (inventoryType === 'raw_material') {
      const validMaterials = await client.query(
        `SELECT id
         FROM "${schema}".raw_materials
         WHERE id = ANY($1::uuid[]) AND is_active = TRUE`,
        [rawMaterialIds]
      );
      if (validMaterials.rows.length !== rawMaterialIds.length) {
        const error = new Error('Una o más materias primas no existen o están inactivas');
        error.status = 400;
        throw error;
      }
      const currentMaterials = await client.query(
        `SELECT raw_material_id
         FROM "${schema}".inventory_physical_raw_material_items
         WHERE inventory_id = $1
         ORDER BY raw_material_id`,
        [inventoryId]
      );
      const currentIds = currentMaterials.rows.map(row => String(row.raw_material_id)).sort();
      const nextIds = [...rawMaterialIds].sort();
      const materialsChanged = currentIds.length !== nextIds.length
        || currentIds.some((id, index) => id !== nextIds[index]);

      if (materialsChanged) {
        await client.query(
          `DELETE FROM "${schema}".inventory_physical_raw_material_items WHERE inventory_id = $1`,
          [inventoryId]
        );
        await client.query(`
          INSERT INTO "${schema}".inventory_physical_raw_material_items
            (inventory_id, raw_material_id, material_name, material_code, unit, system_stock, counted_stock, difference, status)
          SELECT
            $1,
            rm.id,
            rm.name,
            rm.code,
            rm.unit,
            COALESCE(stock.quantity, 0),
            NULL,
            NULL,
            'pending'
          FROM "${schema}".raw_materials rm
          LEFT JOIN "${schema}".raw_material_stock stock
            ON stock.raw_material_id = rm.id AND stock.warehouse_id = $2
          WHERE rm.id = ANY($3::uuid[]) AND rm.is_active = TRUE
        `, [inventoryId, inventory.warehouse_id, rawMaterialIds]);
      }
    } else {
      const validCategories = await client.query(
        `SELECT id FROM "${schema}".categories WHERE id = ANY($1::int[])`,
        [categoryIds]
      );
      if (validCategories.rows.length !== categoryIds.length) {
        const error = new Error('Una o más categorías no existen');
        error.status = 400;
        throw error;
      }
      const currentCategories = await client.query(
        `SELECT category_id
         FROM "${schema}".inventory_physical_categories
         WHERE inventory_id = $1
         ORDER BY category_id`,
        [inventoryId]
      );
      const currentCategoryIds = currentCategories.rows.map(row => Number(row.category_id));
      const nextCategoryIds = [...categoryIds].sort((a, b) => a - b);
      const categoriesChanged = currentCategoryIds.length !== nextCategoryIds.length
        || currentCategoryIds.some((id, index) => id !== nextCategoryIds[index]);

      if (categoriesChanged) {
        await client.query(
          `DELETE FROM "${schema}".inventory_physical_categories WHERE inventory_id = $1`,
          [inventoryId]
        );
        for (const categoryId of categoryIds) {
          await client.query(
            `INSERT INTO "${schema}".inventory_physical_categories (inventory_id, category_id)
             VALUES ($1, $2)`,
            [inventoryId, categoryId]
          );
        }
        await client.query(
          `DELETE FROM "${schema}".inventory_physical_items WHERE inventory_id = $1`,
          [inventoryId]
        );
        await client.query(`
          INSERT INTO "${schema}".inventory_physical_items
            (inventory_id, product_id, product_name, system_stock, counted_stock, difference, status)
          SELECT
            $1,
            p.id,
            p.name,
            COALESCE(ps.quantity, 0),
            NULL,
            NULL,
            'pending'
          FROM "${schema}".products p
          LEFT JOIN "${schema}".product_stock ps
            ON ps.product_id = p.id AND ps.warehouse_id = $2
          WHERE p.category_id = ANY($3::int[])
        `, [inventoryId, inventory.warehouse_id, categoryIds]);
      }
    }

    await client.query(`
      UPDATE "${schema}".inventory_physical
      SET
        total_items = (SELECT COUNT(*) FROM "${schema}".${getPhysicalItemTable(inventoryType)} WHERE inventory_id = $1),
        counted_items = 0,
        pending_items = (SELECT COUNT(*) FROM "${schema}".${getPhysicalItemTable(inventoryType)} WHERE inventory_id = $1)
      WHERE id = $1
    `, [inventoryId]);

    const branchId = inventory.warehouse_id == null
      ? null
      : await getWarehouseBranchId(client.query.bind(client), schema, inventory.warehouse_id);
    await client.query('COMMIT');
    transactionStarted = false;

    const businessId = req.businessId || req.user?.businessId;
    emitInventoryChanged(businessId, branchId, 'updated');
    res.json({
      success: true,
      inventory: updatedInventory.rows[0],
      categories: inventoryType === 'product' ? categoryIds : [],
      raw_material_ids: inventoryType === 'raw_material' ? rawMaterialIds : [],
    });
  } catch (err) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Physical inventory update rollback failed:', rollbackError);
      });
    }
    console.error('Error in PUT /physical/:id:', err);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ─────────────────────────────────────────────
   GET /api/inventory/physical/:id
   Obtener detalles de un inventario
───────────────────────────────────────────── */
router.get('/physical/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id } = req.params;

    const inventory = await query(`
      SELECT 
        ip.*,
        w.name AS warehouse_name,
        w.type AS warehouse_type,
        (
          SELECT COALESCE(
            (SELECT first_name || ' ' || last_name FROM public.users WHERE id = ip.created_by_global),
            (SELECT first_name || ' ' || last_name FROM "${schema}".users WHERE id = ip.created_by_tenant)
          )
        ) AS created_by_name,
        (
          SELECT COALESCE(
            (SELECT first_name || ' ' || last_name FROM public.users WHERE id = ip.closed_by_global),
            (SELECT first_name || ' ' || last_name FROM "${schema}".users WHERE id = ip.closed_by_tenant)
          )
        ) AS closed_by_name
      FROM "${schema}".inventory_physical ip
      LEFT JOIN "${schema}".warehouses w ON w.id = ip.warehouse_id
      WHERE ip.id = $1
    `, [id]);

    if (!inventory.rows.length) {
      return res.status(404).json({ error: 'Inventario no encontrado' });
    }

    const inventoryType = inventory.rows[0].inventory_type || 'product';
    const items = await getPhysicalInventoryItems(query, schema, id, inventoryType);
    const categories = inventoryType === 'product'
      ? await query(`
          SELECT category_id
          FROM "${schema}".inventory_physical_categories
          WHERE inventory_id = $1
          ORDER BY category_id
        `, [id])
      : { rows: [] };
    const rawMaterialIds = inventoryType === 'raw_material'
      ? await query(`
          SELECT raw_material_id
          FROM "${schema}".inventory_physical_raw_material_items
          WHERE inventory_id = $1
          ORDER BY material_name
        `, [id])
      : { rows: [] };

    res.json({ 
      inventory: inventory.rows[0], 
      items,
      categories: categories.rows.map(row => Number(row.category_id)),
      raw_material_ids: rawMaterialIds.rows.map(row => String(row.raw_material_id)),
    });
  } catch (err) {
    console.error('Error in GET /physical/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ─────────────────────────────────────────────
   POST /api/inventory/physical/:id/reopen
   Reabrir un inventario cerrado para reconteo
───────────────────────────────────────────── */
router.post('/physical/:id/reopen', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id } = req.params;
    const { notes } = req.body;
    const userId = req.user?.id || req.user?.userId;

    if (!userId) {
      return res.status(400).json({ error: 'Usuario no identificado' });
    }

    // Verificar que el inventario existe y está cerrado
    const invCheck = await query(`
      SELECT * FROM "${schema}".inventory_physical 
      WHERE id = $1 AND status = 'closed'
    `, [id]);

    if (!invCheck.rows.length) {
      return res.status(404).json({ error: 'Inventario cerrado no encontrado' });
    }
    const inventoryBranchId = await getWarehouseBranchId(
      query,
      schema,
      invCheck.rows[0].warehouse_id
    );

    // Obtener información del usuario que reabre
    const user = await getUserInfo(schema, userId);
    if (!user) {
      return res.status(400).json({ error: 'Usuario no encontrado en el sistema' });
    }

    // Reabrir el inventario (cambiar status a 'open' y limpiar campos de cierre)
    const result = await query(`
      UPDATE "${schema}".inventory_physical
      SET
        status = 'open',
        notes = COALESCE($1, notes),
        updated_at = NOW(),
        closed_date = NULL,
        closed_time = NULL,
        closed_by_global = NULL,
        closed_by_tenant = NULL
      WHERE id = $2
      RETURNING *
    `, [notes || 'Reconteo solicitado', id]);

    const businessId = req.businessId || req.user?.businessId;
    emitInventoryChanged(businessId, inventoryBranchId, 'reopened');

    res.json({ 
      success: true, 
      message: 'Inventario reabierto para reconteo',
      inventory: result.rows[0]
    });
  } catch (err) {
    console.error('Error in POST /physical/:id/reopen:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ─────────────────────────────────────────────
   PUT /api/inventory/physical/:id/items/:itemId
   Actualizar conteo de un producto
───────────────────────────────────────────── */
router.put('/physical/:id/items/:itemId', authMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id, itemId } = req.params;
    const { counted_stock } = req.body;

    const countedStock = Number(counted_stock);
    if (
      counted_stock === undefined ||
      !Number.isFinite(countedStock) ||
      countedStock < 0
    ) {
      return res.status(400).json({ error: 'Conteo inválido' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const inventory = await client.query(
      `SELECT status, warehouse_id, inventory_type
       FROM "${schema}".inventory_physical
       WHERE id = $1
       FOR UPDATE`,
      [id]
    );
    if (!inventory.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ error: 'Inventario físico no encontrado' });
    }
    if (inventory.rows[0].status !== 'open') {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({ error: 'No se puede modificar un inventario cerrado' });
    }
    const inventoryType = inventory.rows[0].inventory_type || 'product';
    if (
      (inventoryType === 'product' && !Number.isSafeInteger(countedStock)) ||
      (inventoryType === 'raw_material' &&
        Math.abs(countedStock * 1000 - Math.round(countedStock * 1000)) > 1e-7)
    ) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).json({
        error: inventoryType === 'raw_material'
          ? 'El conteo de materias primas admite hasta tres decimales'
          : 'El conteo de productos debe ser un número entero'
      });
    }
    const inventoryBranchId = await getWarehouseBranchId(
      client.query.bind(client),
      schema,
      inventory.rows[0].warehouse_id
    );

    const item = await client.query(`
      UPDATE "${schema}".${getPhysicalItemTable(inventoryType)}
      SET
        counted_stock = $1,
        difference = $1 - system_stock,
        status = 'counted',
        updated_at = NOW()
      WHERE id = $2 AND inventory_id = $3
      RETURNING id
    `, [countedStock, itemId, id]);
    if (!item.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ error: 'Ítem de inventario no encontrado' });
    }

    await client.query(`
      UPDATE "${schema}".inventory_physical
      SET
        counted_items = (SELECT COUNT(*) FROM "${schema}".${getPhysicalItemTable(inventoryType)} WHERE inventory_id = $1 AND status = 'counted'),
        pending_items = (SELECT COUNT(*) FROM "${schema}".${getPhysicalItemTable(inventoryType)} WHERE inventory_id = $1 AND status = 'pending')
      WHERE id = $1
    `, [id]);

    await client.query('COMMIT');
    transactionStarted = false;

    const businessId = req.businessId || req.user?.businessId;
    emitInventoryChanged(businessId, inventoryBranchId, 'updated');

    res.json({ success: true });
  } catch (err) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Physical inventory item rollback failed:', rollbackError);
      });
    }
    console.error('Error in PUT /physical/:id/items/:itemId:', err);
    res.status(500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ─────────────────────────────────────────────
   POST /api/inventory/physical/:id/close
   Cerrar inventario (guarda el usuario que cierra)
───────────────────────────────────────────── */
router.post('/physical/:id/close', authMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id } = req.params;
    const userId = req.user?.id || req.user?.userId;

    if (!userId) {
      return res.status(400).json({ error: 'Usuario no identificado' });
    }

    // Obtener información del usuario
    const user = await getUserInfo(schema, userId);
    if (!user) {
      return res.status(400).json({ 
        error: 'Usuario no encontrado en el sistema',
        user_id: userId 
      });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const inventory = await client.query(
      `SELECT status, warehouse_id, inventory_type
       FROM "${schema}".inventory_physical
       WHERE id = $1
       FOR UPDATE`,
      [id]
    );
    if (!inventory.rows.length) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(404).json({ error: 'Inventario físico no encontrado' });
    }
    if (inventory.rows[0].status !== 'open') {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(409).json({ error: 'El inventario ya está cerrado' });
    }
    const inventoryBranchId = await getWarehouseBranchId(
      client.query.bind(client),
      schema,
      inventory.rows[0].warehouse_id
    );

    const pending = await client.query(`
      SELECT COUNT(*) as count
      FROM "${schema}".${getPhysicalItemTable(inventory.rows[0].inventory_type)}
      WHERE inventory_id = $1 AND status = 'pending'
    `, [id]);

    if (Number(pending.rows[0].count) > 0) {
      await client.query('ROLLBACK');
      transactionStarted = false;
      return res.status(400).json({ 
        error: `Inventario incompleto: ${pending.rows[0].count} ${inventory.rows[0].inventory_type === 'raw_material' ? 'materias primas' : 'productos'} pendientes`
      });
    }

    // Cerrar el inventario guardando en la columna correspondiente
    let updateQuery = `
      UPDATE "${schema}".inventory_physical
      SET
        status = 'closed',
        closed_date = CURRENT_DATE,
        closed_time = CURRENT_TIME,
        updated_at = NOW()
    `;

    if (user.is_global) {
      updateQuery += `, closed_by_global = $1`;
    } else {
      updateQuery += `, closed_by_tenant = $1`;
    }

    updateQuery += ` WHERE id = $2 RETURNING *`;

    const result = await client.query(updateQuery, [userId, id]);
    await client.query('COMMIT');
    transactionStarted = false;

    const businessId = req.businessId || req.user?.businessId;
    emitInventoryChanged(businessId, inventoryBranchId, 'closed');

    res.json({ 
      success: true, 
      message: 'Inventario cerrado correctamente',
      closed_by: {
        id: user.id,
        name: `${user.first_name} ${user.last_name}`,
        source: user.source
      }
    });
  } catch (err) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Physical inventory close rollback failed:', rollbackError);
      });
    }
    console.error('Error in POST /physical/:id/close:', err);
    res.status(500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ═══════════════════════════════════════════════════════════
   INVENTARIOS CERRADOS PARA AJUSTES
═══════════════════════════════════════════════════════════ */

/* ─────────────────────────────────────────────
   GET /api/inventory/closed
   Obtener inventarios cerrados con diferencias
───────────────────────────────────────────── */
router.get('/closed', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const params = [];
    const branchCondition = appendBranchCondition('w', branchScope, params);
    const result = await query(`
      SELECT 
        ip.id,
        ip.name,
        ip.created_at,
        ip.closed_date,
        ip.closed_time,
        ip.total_items,
        ip.inventory_type,
        w.name AS warehouse_name,
        w.type AS warehouse_type,
        b.name AS branch_name,
        COALESCE(u2.first_name, u4.first_name) || ' ' || 
        COALESCE(u2.last_name, u4.last_name) AS closed_by_name,
        COUNT(CASE WHEN COALESCE(ipi.difference, rmi.difference) <> 0 THEN 1 END) AS items_with_difference,
        COALESCE(
          json_agg(
            CASE WHEN ip.inventory_type = 'raw_material' THEN
              json_build_object(
                'id', rmi.id,
                'raw_material_id', rmi.raw_material_id,
                'product_name', rmi.material_name,
                'product_code', rmi.material_code,
                'unit', rmi.unit,
                'system_stock', rmi.system_stock,
                'counted_stock', rmi.counted_stock,
                'difference', rmi.difference,
                'status', rmi.status
              )
            ELSE
              json_build_object(
                'id', ipi.id,
                'product_id', ipi.product_id,
                'product_name', ipi.product_name,
                'product_code', p.code,
                'product_barcode', p.barcode,
                'product_description', p.description,
                'category_id', p.category_id,
                'category_name', c.name,
                'system_stock', ipi.system_stock,
                'counted_stock', ipi.counted_stock,
                'difference', ipi.difference,
                'status', ipi.status
              )
            END
            ORDER BY COALESCE(ipi.product_name, rmi.material_name)
          ) FILTER (WHERE COALESCE(ipi.id, rmi.id) IS NOT NULL),
          '[]'::json
        ) AS items
      FROM "${schema}".inventory_physical ip
      LEFT JOIN "${schema}".inventory_physical_items ipi
        ON ip.inventory_type = 'product' AND ipi.inventory_id = ip.id
      LEFT JOIN "${schema}".inventory_physical_raw_material_items rmi
        ON ip.inventory_type = 'raw_material' AND rmi.inventory_id = ip.id
      LEFT JOIN "${schema}".products p ON p.id = ipi.product_id
      LEFT JOIN "${schema}".categories c ON c.id = p.category_id
      LEFT JOIN "${schema}".warehouses w ON w.id = ip.warehouse_id
      LEFT JOIN "${schema}".branches b ON b.id = w.branch_id
      LEFT JOIN public.users u2 ON u2.id = ip.closed_by_global
      LEFT JOIN "${schema}".users u4 ON u4.id = ip.closed_by_tenant
      WHERE ip.status = 'closed'
        ${branchCondition ? `AND (w.type = 'CENTRAL' OR ${branchCondition})` : ''}
      GROUP BY 
        ip.id, 
        ip.name,
        ip.created_at,
        ip.closed_date,
        ip.closed_time,
        ip.total_items,
        ip.inventory_type,
        w.name,
        w.type,
        b.name,
        u2.first_name, u2.last_name,
        u4.first_name, u4.last_name
      ORDER BY ip.closed_date DESC, ip.closed_time DESC
    `, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Error in GET /closed:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ─────────────────────────────────────────────
   GET /api/inventory/closed/:id
   Obtener inventario cerrado con items
───────────────────────────────────────────── */
router.get('/closed/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id } = req.params;

    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const params = [id];
    const branchCondition = appendBranchCondition('w', branchScope, params);
    const inventory = await query(`
      SELECT 
        ip.*,
        (
          SELECT COALESCE(
            (SELECT first_name || ' ' || last_name FROM public.users WHERE id = ip.closed_by_global),
            (SELECT first_name || ' ' || last_name FROM "${schema}".users WHERE id = ip.closed_by_tenant)
          )
        ) AS closed_by_name
      FROM "${schema}".inventory_physical ip
      LEFT JOIN "${schema}".warehouses w ON w.id = ip.warehouse_id
      WHERE ip.id = $1 AND ip.status = 'closed'
        ${branchCondition ? `AND (w.type = 'CENTRAL' OR ${branchCondition})` : ''}
    `, params);

    if (!inventory.rows.length) {
      return res.status(404).json({ error: 'Inventario cerrado no encontrado' });
    }

    const items = await getPhysicalInventoryItems(
      query,
      schema,
      id,
      inventory.rows[0].inventory_type || 'product'
    );

    res.json({ 
      inventory: inventory.rows[0], 
      items
    });
  } catch (err) {
    console.error('Error in GET /closed/:id:', err);
    res.status(500).json({ error: err.message });
  }
});



/* ─────────────────────────────────────────────
   POST /api/inventory/closed/:id/apply
   Aplicar ajustes de inventario cerrado
───────────────────────────────────────────── */
router.post('/closed/:id/apply', authMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id } = req.params;
    const { product_ids, raw_material_ids } = req.body;
    if (
      (product_ids !== undefined && !Array.isArray(product_ids)) ||
      (raw_material_ids !== undefined && !Array.isArray(raw_material_ids))
    ) {
      return res.status(400).json({ error: 'La selección de artículos no es válida' });
    }
    const productIds = [...new Set((product_ids || []).map(String))];
    const rawMaterialIds = [...new Set((raw_material_ids || []).map(String))];
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (productIds.some(itemId => !uuidPattern.test(itemId)) ||
        rawMaterialIds.some(itemId => !uuidPattern.test(itemId))) {
      return res.status(400).json({ error: 'La selección contiene identificadores inválidos' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const query = (text, params) => client.query(text, params);
    const invCheck = await query(`
      SELECT id, warehouse_id, inventory_type FROM "${schema}".inventory_physical
      WHERE id = $1 AND status = 'closed'
      FOR UPDATE
    `, [id]);

    if (!invCheck.rows.length) {
      return res.status(404).json({ error: 'Inventario cerrado no encontrado' });
    }

    const inventoryType = invCheck.rows[0].inventory_type || 'product';
    if (
      (inventoryType === 'raw_material' && productIds.length > 0) ||
      (inventoryType === 'product' && rawMaterialIds.length > 0)
    ) {
      return res.status(400).json({ error: 'Los identificadores no corresponden al tipo de inventario' });
    }
    const itemTable = getPhysicalItemTable(inventoryType);
    const itemIdColumn = inventoryType === 'raw_material' ? 'raw_material_id' : 'product_id';
    const itemNameColumn = inventoryType === 'raw_material' ? 'material_name' : 'product_name';
    const selectedIds = inventoryType === 'raw_material' ? rawMaterialIds : productIds;
    let itemsQuery = `
      SELECT
        id,
        ${itemIdColumn} AS item_id,
        ${itemNameColumn} AS product_name,
        system_stock,
        counted_stock,
        difference
      FROM "${schema}".${itemTable}
      WHERE inventory_id = $1 
        AND difference <> 0 
        AND status != 'adjusted'
    `;

    const params = [id];
    if (selectedIds.length > 0) {
      itemsQuery += ` AND ${itemIdColumn} = ANY($2::uuid[])`;
      params.push(selectedIds);
    }
    itemsQuery += ' FOR UPDATE';

    const items = await query(itemsQuery, params);

    if (!items.rows.length) {
      const alreadyAdjusted = await query(`
        SELECT COUNT(*) as count
        FROM "${schema}".${itemTable}
        WHERE inventory_id = $1 AND status = 'adjusted'
      `, [id]);

      if (Number(alreadyAdjusted.rows[0].count) > 0) {
        const pendingItems = await query(`
          SELECT COUNT(*) as count
          FROM "${schema}".${itemTable}
          WHERE inventory_id = $1 AND difference <> 0 AND status != 'adjusted'
        `, [id]);

        if (Number(pendingItems.rows[0].count) === 0) {
          return res.status(400).json({ 
            error: 'Todos los productos de este inventario ya han sido ajustados.',
            code: 'ALL_ADJUSTED'
          });
        }
      }

      const hasDifferences = await query(`
        SELECT COUNT(*) as count
        FROM "${schema}".${itemTable}
        WHERE inventory_id = $1 AND difference <> 0
      `, [id]);

      if (Number(hasDifferences.rows[0].count) === 0) {
        return res.status(400).json({ error: 'No hay diferencias para ajustar' });
      }

      if (selectedIds.length > 0) {
        return res.status(400).json({ 
          error: inventoryType === 'raw_material'
            ? 'Las materias primas seleccionadas ya fueron ajustadas o no tienen diferencias.'
            : 'Los productos seleccionados ya fueron ajustados o no tienen diferencias.',
          code: inventoryType === 'raw_material'
            ? 'RAW_MATERIALS_ALREADY_ADJUSTED'
            : 'PRODUCTS_ALREADY_ADJUSTED'
        });
      }

      return res.status(400).json({
        error: inventoryType === 'raw_material'
          ? 'No hay materias primas pendientes para ajustar'
          : 'No hay productos pendientes para ajustar'
      });
    }

    let adjustmentsCount = 0;
    const adjustedItems = [];
    const warehouseId = invCheck.rows[0].warehouse_id;
    if (warehouseId == null) {
      const error = new Error('El inventario histórico no tiene una bodega asignada y no puede modificar existencias');
      error.status = 409;
      throw error;
    }
    const inventoryBranchId = await getWarehouseBranchId(
      client.query.bind(client),
      schema,
      warehouseId
    );
    await resolveBranchScope(
      schema,
      req.user,
      inventoryBranchId,
      client.query.bind(client)
    );
    const fifoService = inventoryType === 'product' ? new FIFOService(schema, client) : null;

    for (const item of items.rows) {
      const difference = Number(item.difference);
      const adjustmentQuantity = Math.abs(item.difference);
      const sign = item.difference > 0 ? '+' : '-';

      if (difference !== 0) {
        if (inventoryType === 'raw_material') {
          const fifoCost = difference < 0
            ? await consumeRawMaterialFifoLots({
                client,
                schema,
                rawMaterialId: item.item_id,
                warehouseId,
                quantity: adjustmentQuantity
              })
            : null;
          const stock = await changeRawMaterialStock(client, {
            schema,
            rawMaterialId: item.item_id,
            warehouseId,
            delta: difference,
            unitCost: fifoCost?.averageCost ?? null,
            branchId: inventoryBranchId,
            allowCentral: inventoryBranchId == null
          });
          if (Math.abs(stock.previousLocation - Number(item.system_stock)) > 0.0005) {
            const error = new Error(`El stock de ${item.product_name} cambió durante el conteo; actualiza el inventario físico`);
            error.status = 409;
            throw error;
          }
          const adjustmentType = resolveAdjustmentType(
            difference > 0 ? 'count_gain' : 'count_loss'
          );
          const movement = await query(`
            INSERT INTO "${schema}".raw_material_movements (
              raw_material_id, movement_type, quantity, previous_stock, current_stock,
              reference_type, notes, warehouse_id, unit_cost, created_by
            )
            VALUES ($1, $2, $3, $4, $5, 'inventory_physical', $6, $7, $8, $9)
            RETURNING id
          `, [
            item.item_id,
            adjustmentType.storedType,
            difference,
            stock.previousTotal,
            stock.total,
            `Ajuste desde inventario físico #${id}`,
            warehouseId,
            fifoCost?.averageCost ?? stock.unitCost,
            req.user?.userId || req.user?.id
          ]);
          if (difference > 0) {
            await query(`
              INSERT INTO "${schema}".raw_material_fifo_lots (
                id, raw_material_id, warehouse_id, quantity, remaining_quantity,
                unit_cost, purchase_date, source_reference
              )
              VALUES ($1, $2, $3, $4, $4, $5, CURRENT_DATE, $6)
            `, [
              movement.rows[0].id,
              item.item_id,
              warehouseId,
              adjustmentQuantity,
              stock.unitCost,
              `raw_material_movement:${movement.rows[0].id}`
            ]);
          }
        } else {
          const stock = await changeProductStock(client, {
            schema,
            productId: item.item_id,
            warehouseId,
            delta: difference,
            branchId: inventoryBranchId,
            allowCentral: inventoryBranchId == null
          });
          if (Math.abs(stock.previousLocation - Number(item.system_stock)) > 0.0005) {
            const error = new Error(`El stock cambió durante el conteo de ${item.product_name}; actualiza el inventario físico`);
            error.status = 409;
            throw error;
          }
          await fifoService.registerAdjustment(
            item.item_id,
            warehouseId,
            difference,
            stock.unitCost,
            id,
            `Ajuste desde inventario físico #${id}`,
            difference > 0 ? 'count_gain' : 'count_loss',
            'inventory_physical'
          );
        }
      }

      await query(`
        UPDATE "${schema}".${itemTable}
        SET status = 'adjusted', updated_at = NOW()
        WHERE id = $1
      `, [item.id]);

      adjustmentsCount++;
      adjustedItems.push({
        [itemIdColumn]: item.item_id,
        product_name: item.product_name,
        difference: item.difference,
        adjustment_quantity: adjustmentQuantity,
        sign: sign
      });
    }

    const remainingItems = await query(`
      SELECT COUNT(*) as count
      FROM "${schema}".${itemTable}
      WHERE inventory_id = $1 AND difference <> 0 AND status != 'adjusted'
    `, [id]);

    const remainingCount = Number(remainingItems.rows[0].count);

    await query('COMMIT');
    transactionStarted = false;
    await invalidateReports(req.businessId);
    const businessId = req.businessId || req.user?.businessId;
    emitInventoryChanged(businessId, inventoryBranchId, 'adjustments_applied');
    res.json({ 
      success: true, 
      message: `Se aplicaron ${adjustmentsCount} ajuste(s) correctamente. ${remainingCount > 0
        ? `Quedan ${remainingCount} ${inventoryType === 'raw_material' ? 'materias primas' : 'productos'} pendientes por ajustar.`
        : `${inventoryType === 'raw_material' ? 'Todas las materias primas' : 'Todos los productos'} han sido ajustados.`}`,
      adjustments: adjustmentsCount,
      remaining: remainingCount,
      adjusted_items: adjustedItems,
      ...(inventoryType === 'raw_material'
        ? { adjusted_raw_materials: adjustedItems }
        : { adjusted_products: adjustedItems })
    });
  } catch (err) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Physical inventory adjustment rollback failed:', rollbackError);
      });
    }
    console.error('Error in POST /closed/:id/apply:', err);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    if (client) {
      if (transactionStarted) {
        await client.query('ROLLBACK').catch(rollbackError => {
          console.error('Physical inventory transaction rollback failed:', rollbackError);
        });
      }
      client.release();
    }
  }
});

/* ═══════════════════════════════════════════════════════════
   MOVIMIENTOS DE INVENTARIO
═══════════════════════════════════════════════════════════ */

/* ─────────────────────────────────────────────
   GET /api/inventory/movements
   Listar movimientos de inventario
───────────────────────────────────────────── */
router.get('/movements', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const {
      product_id,
      raw_material_id,
      type,
      warehouse_id,
      branch_id,
      inventory_type = 'product',
      limit = 100
    } = req.query;
    if (!['product', 'raw_material'].includes(inventory_type)) {
      return res.status(400).json({ error: 'Tipo de inventario inválido' });
    }
    const parsedLimit = Number.parseInt(limit, 10);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0 || parsedLimit > 500) {
      return res.status(400).json({ error: 'Límite de movimientos inválido' });
    }

    const parsedWarehouseId = warehouse_id == null
      ? null
      : Number(warehouse_id);
    if (warehouse_id != null &&
        (!Number.isSafeInteger(parsedWarehouseId) || parsedWarehouseId <= 0)) {
      return res.status(400).json({ error: 'Bodega inválida' });
    }
    const branchScope = await resolveBranchScope(
      schema,
      req.user,
      branch_id ?? req.query.branchId
    );

    if (inventory_type === 'raw_material') {
      const rawConditions = [];
      const rawParams = [];
      const addRawParam = value => {
        rawParams.push(value);
        return `$${rawParams.length}`;
      };

      if (raw_material_id) {
        rawConditions.push(`m.raw_material_id = ${addRawParam(raw_material_id)}`);
      }
      if (type) rawConditions.push(`m.movement_type = ${addRawParam(type)}`);
      if (parsedWarehouseId != null) {
        rawConditions.push(`w.id = ${addRawParam(parsedWarehouseId)}`);
      }
      const rawBranchCondition = appendBranchCondition('w', branchScope, rawParams);
      if (rawBranchCondition) {
        rawConditions.push(`(${rawBranchCondition} OR w.type = 'CENTRAL')`);
      }

      const rawWhereClause = rawConditions.length
        ? `WHERE ${rawConditions.join(' AND ')}`
        : '';
      const result = await query(`
        SELECT
          m.id,
          m.movement_type AS type,
          m.quantity,
          m.unit_cost,
          m.reference_id,
          m.notes,
          m.created_at,
          TRUE AS applied,
          rm.id AS raw_material_id,
          rm.name AS product_name,
          rm.code AS product_code,
          rm.barcode,
          rm.description AS product_description,
          rm.unit,
          rm.stock AS current_stock,
          w.id AS warehouse_id,
          w.name AS warehouse_name,
          w.type AS warehouse_type,
          b.name AS branch_name
        FROM "${schema}".raw_material_movements m
        JOIN "${schema}".raw_materials rm ON rm.id = m.raw_material_id
        LEFT JOIN "${schema}".warehouses w ON w.id = m.warehouse_id
        LEFT JOIN "${schema}".branches b ON b.id = w.branch_id
        ${rawWhereClause}
        ORDER BY m.created_at DESC
        LIMIT ${parsedLimit}
      `, rawParams);

      return res.json(result.rows);
    }

    const conditions = [];
    const params = [];
    const addParam = value => {
      params.push(value);
      return `$${params.length}`;
    };

    if (product_id) conditions.push(`m.product_id = ${addParam(product_id)}`);
    if (type) conditions.push(`m.type = ${addParam(type)}`);
    if (parsedWarehouseId != null) {
      conditions.push(`w.id = ${addParam(parsedWarehouseId)}`);
    }
    const branchCondition = appendBranchCondition('w', branchScope, params);
    if (branchCondition) {
      conditions.push(branchCondition);
      conditions.push(`w.type IN ('SUCURSAL', 'ADICIONAL')`);
    }
    conditions.push(`NOT (
      m.type = 'adjustment'
      AND EXISTS (
        SELECT 1
        FROM "${schema}".inventory_movements paired
        WHERE paired.product_id = m.product_id
          AND paired.warehouse_id = m.warehouse_id
          AND paired.quantity = m.quantity
          AND paired.notes IS NOT DISTINCT FROM m.notes
          AND paired.created_at = m.created_at
          AND paired.type = CASE
            WHEN m.quantity < 0 THEN 'adjustment_out'
            WHEN m.quantity > 0 THEN 'return'
          END
          AND (
            (
              paired.reference_type = m.reference_type
              AND paired.reference_id = m.reference_id
            )
            OR (
              m.reference_type = 'manual_adjustment'
              AND m.reference_id IS NULL
              AND paired.reference_type = 'water_distribution'
              AND paired.reference_id = m.notes
            )
          )
      )
    )`);

    const whereClause = conditions.length
      ? `WHERE ${conditions.join(' AND ')}`
      : '';

    const result = await query(`
      SELECT 
        m.id, 
        m.type, 
        m.quantity, 
        m.unit_cost, 
        m.reference_id, 
        m.notes, 
        m.created_at,
        m.applied,
        p.id AS product_id, 
        p.name AS product_name, 
        p.code AS product_code,
        p.stock AS current_stock
      FROM "${schema}".inventory_movements m
      LEFT JOIN "${schema}".products p ON p.id = m.product_id
      JOIN "${schema}".warehouses w ON w.id = m.warehouse_id
      ${whereClause}
      ORDER BY m.created_at DESC
      LIMIT ${parsedLimit}
    `, params);

    res.json(result.rows);
  } catch (err) {
    console.error('Error in GET /movements:', err);
    res.status(500).json({ error: err.message });
  }
});

/* ─────────────────────────────────────────────
   POST /api/inventory/movements
   Crear movimiento manual (entrada/salida)
───────────────────────────────────────────── */
router.post('/movements', authMiddleware, async (req, res) => {
  let client;
  let transactionStarted = false;
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { product_id, type, quantity, unit_cost, notes, warehouse_id: warehouseIdValue } = req.body;
    const adjustmentType = resolveAdjustmentType(type);
    const normalizedNotes = typeof notes === 'string' ? notes.trim() : '';
    const warehouseId = Number(warehouseIdValue);
    const qty = Number(quantity);

    if (!product_id || !adjustmentType || !Number.isSafeInteger(warehouseId) ||
        warehouseId <= 0 || !Number.isFinite(qty) || qty <= 0) {
      return res.status(400).json({ error: 'Producto, bodega, tipo y cantidad positiva válida son requeridos' });
    }
    if (adjustmentType.requiresNote && !normalizedNotes) {
      return res.status(400).json({ error: 'Las notas son obligatorias para el motivo Otra entrada/salida' });
    }

    client = await getClient();
    await client.query('BEGIN');
    transactionStarted = true;
    const warehouseResult = await client.query(
      `SELECT id, branch_id
       FROM "${schema}".warehouses
       WHERE id = $1 AND active = TRUE
         AND type IN ('SUCURSAL', 'ADICIONAL')
         AND branch_id = $2
       FOR SHARE`,
      [warehouseId, Number(req.branchId || req.user?.branchId) || null]
    );
    if (!warehouseResult.rows.length) {
      const error = new Error('La bodega no existe, está inactiva o no está disponible para esta sucursal');
      error.status = 409;
      throw error;
    }

    const delta = qty * (adjustmentType.direction === 'IN' ? 1 : -1);
    const cost = adjustmentType.direction === 'IN' && unit_cost != null && unit_cost !== ''
      ? Number(unit_cost)
      : null;
    if (cost !== null && (!Number.isFinite(cost) || cost < 0)) {
      const error = new Error('El costo unitario debe ser un número no negativo');
      error.status = 400;
      throw error;
    }

    let fifoUnitCost = cost;
    if (adjustmentType.direction === 'IN' && fifoUnitCost == null) {
      const productCost = await client.query(
        `SELECT unit_cost FROM "${schema}".products WHERE id = $1 FOR UPDATE`,
        [product_id]
      );
      if (!productCost.rows.length) {
        const error = new Error('Producto no encontrado');
        error.status = 404;
        throw error;
      }
      fifoUnitCost = Number(productCost.rows[0].unit_cost || 0);
    }

    await changeProductStock(client, {
      schema,
      productId: product_id,
      warehouseId,
      delta,
      unitCost: adjustmentType.direction === 'IN' ? cost : null,
      branchId: Number(req.branchId || req.user?.branchId)
    });
    const fifoService = new FIFOService(schema, client);
    const { movement } = await fifoService.registerAdjustment(
      product_id,
      warehouseId,
      delta,
      fifoUnitCost,
      null,
      normalizedNotes || null,
      adjustmentType.storedType,
      'manual_adjustment'
    );

    await client.query('COMMIT');
    transactionStarted = false;
    await invalidateReports(req.businessId);
    const businessId = req.businessId || req.user?.businessId;
    emitInventoryChanged(businessId, warehouseResult.rows[0].branch_id, 'updated');
    res.status(201).json(movement);
  } catch (err) {
    if (client && transactionStarted) {
      await client.query('ROLLBACK').catch(rollbackError => {
        console.error('Manual inventory movement rollback failed:', rollbackError);
      });
    }
    console.error('Error in POST /movements:', err);
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    if (client) client.release();
  }
});

/* ─────────────────────────────────────────────
   GET /api/inventory/movements/stats
   Estadísticas de movimientos
───────────────────────────────────────────── */
router.get('/movements/stats', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const incomingTypes = [...getAdjustmentTypeCodes('IN'), 'entrada', 'return'];
    const outgoingTypes = [...getAdjustmentTypeCodes('OUT'), 'salida', 'loss'];
    const allAdjustmentTypes = [...incomingTypes, ...outgoingTypes];
    const result = await query(`
      SELECT 
        COUNT(*) as total,
        COUNT(*) FILTER (
          WHERE type = ANY($1::text[])
             OR (type = 'adjustment' AND quantity > 0)
        ) as entradas,
        COUNT(*) FILTER (
          WHERE type = ANY($2::text[])
             OR (type = 'adjustment' AND quantity < 0)
        ) as salidas,
        COUNT(*) FILTER (
          WHERE type = ANY($3::text[]) OR type = 'adjustment'
        ) as ajustes,
        COALESCE(SUM(ABS(quantity)) FILTER (
          WHERE type = ANY($1::text[])
             OR (type = 'adjustment' AND quantity > 0)
        ), 0) as total_entradas,
        COALESCE(SUM(ABS(quantity)) FILTER (
          WHERE type = ANY($2::text[])
             OR (type = 'adjustment' AND quantity < 0)
        ), 0) as total_salidas,
        COUNT(DISTINCT product_id) as productos_afectados
      FROM "${schema}".inventory_movements
    `, [incomingTypes, outgoingTypes, allAdjustmentTypes]);
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error in GET /movements/stats:', err);
    res.status(500).json({ error: err.message });
  }
});

export default router;