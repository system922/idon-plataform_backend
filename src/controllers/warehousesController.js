import { getClient, query } from '../config/database.js';
import { errorResponse, successResponse } from '../utils/response.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { runInTransaction } from '../utils/transaction.js';
import { deleteCache, getCache, setCache } from '../utils/cacheHelper.js';
import { resolveBranchScope } from '../utils/branchScope.js';

const WAREHOUSE_TYPES = new Set(['CENTRAL', 'SUCURSAL', 'ADICIONAL']);
const WAREHOUSE_CACHE_TTL_SECONDS = 900;

const warehousesCacheKey = businessId => `tenant:${businessId}:warehouses`;
const WAREHOUSE_SELECT = `
  SELECT
    w.id,
    w.code,
    w.name,
    w.type,
    w.branch_id,
    b.name AS branch_name,
    b.active AS branch_active,
    w.description,
    w.active,
    w.created_at,
    w.updated_at
  FROM %SCHEMA%.warehouses w
  LEFT JOIN %SCHEMA%.branches b ON b.id = w.branch_id
`;

function getContext(req, res) {
  const schema = quoteTenantSchema(req.schemaName);
  if (!schema || !req.businessId) {
    res.status(400).json(errorResponse('Business context required', 400));
    return null;
  }
  return { schema, schemaName: req.schemaName };
}

function parsePositiveId(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) {
    return null;
  }
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function createRuleError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function getRequestedWarehouseBranchScope(req, context) {
  if (req.query.branch_id === undefined) return null;
  return resolveBranchScope(
    context.schemaName,
    { ...req.user, isOwner: true },
    req.query.branch_id
  );
}

function handleControllerError(error, res, next) {
  if (error.status) {
    return res.status(error.status).json(errorResponse(error.message, error.status));
  }
  if (error.code === '23505') {
    return res.status(409).json(errorResponse(
      'Warehouse code already exists or a central warehouse is already registered',
      409
    ));
  }
  if (error.code === '23503' || error.code === '23514') {
    return res.status(400).json(errorResponse('Invalid warehouse reference or value', 400));
  }
  return next(error);
}

function warehouseSelect(schema) {
  return WAREHOUSE_SELECT.replaceAll('%SCHEMA%', schema);
}

async function findWarehouse(client, schema, id) {
  const { rows } = await client.query(
    `${warehouseSelect(schema)} WHERE w.id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function getReferenceCount(client, schema, schemaName, tableName, warehouseId) {
  const { rows: columnRows } = await client.query(
    `SELECT 1
     FROM information_schema.columns
     WHERE table_schema = $1
       AND table_name = $2
       AND column_name = 'warehouse_id'
     LIMIT 1`,
    [schemaName, tableName]
  );
  if (columnRows.length === 0) return 0;

  const { rows } = await client.query(
    `SELECT COUNT(*)::text AS count
     FROM ${schema}.${tableName}
     WHERE warehouse_id = $1`,
    [warehouseId]
  );
  return Number(rows[0].count);
}

async function getWarehouseUsage(client, schema, schemaName, warehouseId) {
  const [stockRecords, movementRecords, physicalCounts] = await Promise.all([
    getReferenceCount(client, schema, schemaName, 'product_stock', warehouseId),
    getReferenceCount(client, schema, schemaName, 'inventory_movements', warehouseId),
    getReferenceCount(client, schema, schemaName, 'inventory_physical', warehouseId)
  ]);
  return { stockRecords, movementRecords, physicalCounts };
}

function getWarehouseInput(body = {}) {
  const rawCode = body.code;
  const rawName = body.name;
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  const type = typeof body.type === 'string' ? body.type.trim().toUpperCase() : '';
  const description = body.description == null
    ? null
    : typeof body.description === 'string'
      ? body.description.trim() || null
      : undefined;
  const rawBranchId = body.branch_id === undefined ? body.branchId : body.branch_id;
  const branchId = rawBranchId == null || rawBranchId === ''
    ? null
    : parsePositiveId(rawBranchId);
  const active = body.active === undefined ? true : body.active;

  if (!/^[A-Z0-9][A-Z0-9_-]{0,19}$/.test(code)) {
    return { error: 'code must contain 1 to 20 letters, numbers, underscores, or hyphens' };
  }
  if (!name || name.length > 150) {
    return { error: 'name is required and cannot exceed 150 characters' };
  }
  if (!WAREHOUSE_TYPES.has(type)) {
    return { error: 'type must be CENTRAL, SUCURSAL, or ADICIONAL' };
  }
  if (description === undefined || (description && description.length > 1000)) {
    return { error: 'description must be a string of at most 1000 characters' };
  }
  if (rawBranchId != null && rawBranchId !== '' && !branchId) {
    return { error: 'branch_id must be a positive integer' };
  }
  if (typeof active !== 'boolean') {
    return { error: 'active must be a boolean' };
  }
  if (type === 'CENTRAL' && branchId !== null) {
    return { error: 'A central warehouse cannot be assigned to a branch' };
  }
  if (type === 'SUCURSAL' && branchId === null) {
    return { error: 'A branch warehouse must be assigned to a branch' };
  }
  if (type === 'CENTRAL' && !active) {
    return { error: 'The central warehouse cannot be created inactive' };
  }

  return { value: { code, name, type, branchId, description, active } };
}

async function validateBranch(client, schema, branchId, currentBranchId, mustBeActive) {
  if (branchId === null) return;

  const { rows } = await client.query(
    `SELECT id, active
     FROM ${schema}.branches
     WHERE id = $1
     FOR SHARE`,
    [branchId]
  );
  if (rows.length === 0) {
    throw createRuleError(400, 'The selected branch does not belong to this business');
  }
  if (mustBeActive && !rows[0].active) {
    throw createRuleError(409, 'An active branch is required for this warehouse');
  }
  if (branchId !== currentBranchId && !rows[0].active) {
    throw createRuleError(409, 'An inactive branch cannot be newly assigned');
  }
}

async function ensureCanDeactivate(client, context, warehouse) {
  if (warehouse.type === 'CENTRAL') {
    throw createRuleError(409, 'The central warehouse is required and cannot be deactivated');
  }

  const usage = await getWarehouseUsage(
    client,
    context.schema,
    context.schemaName,
    warehouse.id
  );
  if (usage.stockRecords || usage.movementRecords || usage.physicalCounts) {
    throw createRuleError(409, 'A warehouse with inventory, movements, or physical counts cannot be deactivated');
  }
}

export async function listWarehouses(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  try {
    const branchScope = await getRequestedWarehouseBranchScope(req, context);
    if (!branchScope) {
      const cachedWarehouses = await getCache(warehousesCacheKey(req.businessId));
      if (cachedWarehouses !== null) {
        return res.json(successResponse(cachedWarehouses, 'Warehouses listed'));
      }
    }

    const params = [];
    const branchCondition = branchScope?.branchId != null
      ? (() => {
        params.push(branchScope.branchId);
        return `(w.branch_id = $1 OR w.type = 'CENTRAL')`;
      })()
      : branchScope && Array.isArray(branchScope.branchIds)
        ? (() => {
          params.push(branchScope.branchIds);
          return `(w.branch_id = ANY($1::integer[]) OR w.branch_id IS NULL)`;
        })()
        : null;

    const { rows } = await query(
      `${warehouseSelect(context.schema)}
       ${branchCondition ? `WHERE ${branchCondition}` : ''}
       ORDER BY CASE w.type
         WHEN 'CENTRAL' THEN 0
         WHEN 'SUCURSAL' THEN 1
         ELSE 2
       END, w.name, w.id`,
      params
    );
    if (!branchScope) {
      await setCache(
        warehousesCacheKey(req.businessId),
        rows,
        WAREHOUSE_CACHE_TTL_SECONDS
      );
    }
    return res.json(successResponse(rows, 'Warehouses listed'));
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json(errorResponse(error.message, error.status));
    }
    return next(error);
  }
}

export async function getCentralWarehouse(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  try {
    await getRequestedWarehouseBranchScope(req, context);
    const { rows } = await query(
      `${warehouseSelect(context.schema)} WHERE w.type = 'CENTRAL'`
    );
    if (rows.length === 0) {
      return res.status(404).json(errorResponse('Central warehouse not found', 404));
    }
    return res.json(successResponse(rows[0], 'Central warehouse found'));
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json(errorResponse(error.message, error.status));
    }
    return next(error);
  }
}

export async function getWarehouse(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const id = parsePositiveId(req.params.id);
  if (!id) return res.status(400).json(errorResponse('Valid warehouse id is required', 400));

  try {
    const branchScope = await getRequestedWarehouseBranchScope(req, context);
    const client = await getClient();
    try {
      const warehouse = await findWarehouse(client, context.schema, id);
      if (!warehouse) {
        return res.status(404).json(errorResponse('Warehouse not found', 404));
      }
      if (
        branchScope &&
        branchScope.branchId != null &&
        warehouse.type !== 'CENTRAL' &&
        Number(warehouse.branch_id) !== branchScope.branchId
      ) {
        return res.status(404).json(errorResponse('Warehouse not found', 404));
      }
      const usage = await getWarehouseUsage(client, context.schema, context.schemaName, id);
      return res.json(successResponse({ warehouse, usage }, 'Warehouse details loaded'));
    } finally {
      client.release();
    }
  } catch (error) {
    if (error.status) {
      return res.status(error.status).json(errorResponse(error.message, error.status));
    }
    return next(error);
  }
}

export async function createWarehouse(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const parsed = getWarehouseInput(req.body);
  if (parsed.error) return res.status(400).json(errorResponse(parsed.error, 400));

  try {
    const warehouse = await runInTransaction(async client => {
      const { code, name, type, branchId, description, active } = parsed.value;
      await validateBranch(client, context.schema, branchId, null, true);
      if (type === 'CENTRAL') {
        const { rows: centralWarehouses } = await client.query(
          `SELECT id
           FROM ${context.schema}.warehouses
           WHERE type = 'CENTRAL'
           FOR UPDATE`
        );
        if (centralWarehouses.length > 0) {
          throw createRuleError(409, 'A central warehouse already exists');
        }
      }

      const { rows } = await client.query(
        `INSERT INTO ${context.schema}.warehouses
           (code, name, type, branch_id, description, active)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [code, name, type, branchId, description, active]
      );
      return findWarehouse(client, context.schema, rows[0].id);
    });

    await deleteCache(warehousesCacheKey(req.businessId));
    return res.status(201).json(successResponse(warehouse, 'Warehouse created'));
  } catch (error) {
    return handleControllerError(error, res, next);
  }
}

async function updateWarehouseValues(req, res, next, statusOnly) {
  const context = getContext(req, res);
  if (!context) return;

  const id = parsePositiveId(req.params.id);
  if (!id) return res.status(400).json(errorResponse('Valid warehouse id is required', 400));

  if (statusOnly && typeof req.body?.active !== 'boolean') {
    return res.status(400).json(errorResponse('active must be a boolean', 400));
  }

  try {
    const warehouse = await runInTransaction(async client => {
      const { rows } = await client.query(
        `SELECT id, code, name, type, branch_id, description, active
         FROM ${context.schema}.warehouses
         WHERE id = $1
         FOR UPDATE`,
        [id]
      );
      const current = rows[0];
      if (!current) throw createRuleError(404, 'Warehouse not found');

      let next = {
        code: current.code,
        name: current.name,
        type: current.type,
        branchId: current.branch_id,
        description: current.description,
        active: current.active
      };

      if (statusOnly) {
        next.active = req.body.active;
      } else {
        if (req.body?.type !== undefined &&
            String(req.body.type).trim().toUpperCase() !== current.type) {
          throw createRuleError(409, 'Warehouse type is stable and cannot be changed');
        }

        const body = req.body || {};
        if (body.code !== undefined) {
          if (typeof body.code !== 'string') {
            throw createRuleError(400, 'code must be a string');
          }
          next.code = body.code.trim().toUpperCase();
        }
        if (body.name !== undefined) {
          if (typeof body.name !== 'string') {
            throw createRuleError(400, 'name must be a string');
          }
          next.name = body.name.trim();
        }
        if (body.description !== undefined) {
          if (body.description !== null && typeof body.description !== 'string') {
            throw createRuleError(400, 'description must be a string or null');
          }
          next.description = typeof body.description === 'string'
            ? body.description.trim() || null
            : null;
        }
        const rawBranchId = body.branch_id === undefined ? body.branchId : body.branch_id;
        if (rawBranchId !== undefined) {
          next.branchId = rawBranchId == null || rawBranchId === ''
            ? null
            : parsePositiveId(rawBranchId);
          if (rawBranchId != null && rawBranchId !== '' && !next.branchId) {
            throw createRuleError(400, 'branch_id must be a positive integer');
          }
        }
        if (body.active !== undefined) {
          if (typeof body.active !== 'boolean') {
            throw createRuleError(400, 'active must be a boolean');
          }
          next.active = body.active;
        }
        if (!/^[A-Z0-9][A-Z0-9_-]{0,19}$/.test(next.code)) {
          throw createRuleError(400, 'code must contain 1 to 20 letters, numbers, underscores, or hyphens');
        }
        if (!next.name || next.name.length > 150) {
          throw createRuleError(400, 'name is required and cannot exceed 150 characters');
        }
        if (next.description && next.description.length > 1000) {
          throw createRuleError(400, 'description cannot exceed 1000 characters');
        }
      }

      if (current.type === 'CENTRAL' && !next.active) {
        throw createRuleError(409, 'The central warehouse is required and cannot be deactivated');
      }
      if (current.type === 'CENTRAL' && next.branchId !== null) {
        throw createRuleError(400, 'A central warehouse cannot be assigned to a branch');
      }
      if (current.type === 'SUCURSAL' && next.branchId === null) {
        throw createRuleError(400, 'A branch warehouse must be assigned to a branch');
      }
      if (current.active && !next.active) {
        await ensureCanDeactivate(client, context, current);
      }
      if (next.branchId !== null) {
        await validateBranch(
          client,
          context.schema,
          next.branchId,
          current.branch_id,
          statusOnly ? next.active : true
        );
      }

      const { rows: updatedRows } = await client.query(
        `UPDATE ${context.schema}.warehouses
         SET code = $1,
             name = $2,
             branch_id = $3,
             description = $4,
             active = $5,
             updated_at = NOW()
         WHERE id = $6
         RETURNING id`,
        [next.code, next.name, next.branchId, next.description, next.active, id]
      );
      return findWarehouse(client, context.schema, updatedRows[0].id);
    });

    await deleteCache(warehousesCacheKey(req.businessId));
    return res.json(successResponse(warehouse, 'Warehouse updated'));
  } catch (error) {
    return handleControllerError(error, res, next);
  }
}

export function updateWarehouse(req, res, next) {
  return updateWarehouseValues(req, res, next, false);
}

export function setWarehouseStatus(req, res, next) {
  return updateWarehouseValues(req, res, next, true);
}
