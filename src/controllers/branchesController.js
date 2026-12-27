import { query } from '../config/database.js';
import { errorResponse, successResponse } from '../utils/response.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { runInTransaction } from '../utils/transaction.js';
import {
  disconnectBranchSockets,
  disconnectEmissionPointSockets,
} from '../socket.js';
import {
  deleteCache,
  getCache,
  incrementCacheVersion,
  setCache,
} from '../utils/cacheHelper.js';

const SRI_DOCUMENT_TYPES = ['01', '04', '05', '06', '07'];
const BRANCHES_CACHE_TTL_SECONDS = 900;

const branchesCacheKey = businessId => `tenant:${businessId}:branches`;
const warehousesCacheKey = businessId => `tenant:${businessId}:warehouses`;
const ownerTreeVersionKey = businessId => `tenant:${businessId}:owner:tree:version`;

async function invalidateOwnerTree(businessId) {
  if (businessId) {
    await incrementCacheVersion(ownerTreeVersionKey(businessId));
  }
}

function getContext(req, res) {
  const schema = quoteTenantSchema(req.schemaName);
  if (!schema || !req.businessId) {
    res.status(400).json(errorResponse('Business context required', 400));
    return null;
  }
  return { schema, businessId: req.businessId };
}

function parsePositiveId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function handleDatabaseError(error, res, next) {
  if (error.code === '23505') {
    return res.status(409).json(errorResponse('Resource already exists', 409));
  }
  if (error.code === '23503') {
    return res.status(400).json(errorResponse('Invalid reference', 400));
  }
  return next(error);
}

async function createSequences(client, schema, emissionPointId) {
  for (const documentType of SRI_DOCUMENT_TYPES) {
    await client.query(
      `INSERT INTO ${schema}.sri_sequences
         (emission_point_id, document_type, current_sequence)
       VALUES ($1, $2, 0)`,
      [emissionPointId, documentType]
    );
  }
}

export async function listBranches(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  try {
    const cachedBranches = await getCache(branchesCacheKey(req.businessId));
    if (cachedBranches !== null) {
      return res.json(successResponse(cachedBranches, 'Branches listed'));
    }

    const { rows } = await query(
      `SELECT id, code, name, address, phone, sri_establishment_code, active
       FROM ${context.schema}.branches
       ORDER BY id`
    );
    await setCache(
      branchesCacheKey(req.businessId),
      rows,
      BRANCHES_CACHE_TTL_SECONDS
    );
    res.json(successResponse(rows, 'Branches listed'));
  } catch (error) {
    next(error);
  }
}

export async function createBranch(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  const address = typeof req.body.address === 'string' ? req.body.address.trim() : null;
  const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : null;
  const establishmentCode = typeof req.body.sri_establishment_code === 'string'
    ? req.body.sri_establishment_code.trim()
    : null;

  if (!code || !name) {
    return res.status(400).json(errorResponse('code and name are required', 400));
  }
  if (['address', 'phone', 'sri_establishment_code'].some(field =>
    req.body[field] != null && typeof req.body[field] !== 'string'
  )) {
    return res.status(400).json(errorResponse(
      'address, phone and sri_establishment_code must be strings',
      400
    ));
  }

  try {
    const data = await runInTransaction(async client => {
      const { rows: branchRows } = await client.query(
        `INSERT INTO ${context.schema}.branches
           (code, name, address, phone, sri_establishment_code, active)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         RETURNING id, code, name, address, phone, sri_establishment_code, active`,
        [code, name, address || null, phone || null, establishmentCode || null]
      );

      const branch = branchRows[0];
      const { rows: pointRows } = await client.query(
        `INSERT INTO ${context.schema}.emission_points
           (branch_id, code, description, is_default, active)
         VALUES ($1, '001', 'Caja principal', TRUE, TRUE)
         RETURNING id, branch_id, code, description, sri_environment, is_default, active`,
        [branch.id]
      );

      await createSequences(client, context.schema, pointRows[0].id);
      return { branch, emissionPoint: pointRows[0] };
    });

    await deleteCache(branchesCacheKey(req.businessId));
    await invalidateOwnerTree(req.businessId);
    res.status(201).json(successResponse(
      data,
      'Branch created'
    ));
  } catch (error) {
    handleDatabaseError(error, res, next);
  }
}

export async function updateBranch(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const id = parsePositiveId(req.params.id);
  if (!id) return res.status(400).json(errorResponse('Valid branch id is required', 400));

  const fields = [
    ['code', req.body.code],
    ['name', req.body.name],
    ['address', req.body.address],
    ['phone', req.body.phone],
    ['sri_establishment_code', req.body.sri_establishment_code]
  ].filter(([, value]) => value !== undefined);

  if (fields.length === 0) {
    return res.status(400).json(errorResponse('At least one field is required', 400));
  }

  if (fields.some(([field, value]) =>
    !['code', 'name'].includes(field) &&
    value != null &&
    typeof value !== 'string'
  )) {
    return res.status(400).json(errorResponse(
      'address, phone and sri_establishment_code must be strings or null',
      400
    ));
  }

  if (fields.some(([field, value]) =>
    (field === 'code' || field === 'name') &&
    (typeof value !== 'string' || value.trim() === '')
  )) {
    return res.status(400).json(errorResponse('code and name cannot be empty', 400));
  }

  const params = fields.map(([field, value]) =>
    typeof value === 'string' ? value.trim() || null : value
  );
  const assignments = fields.map(([field], index) => `${field} = $${index + 1}`);
  params.push(id);

  try {
    const { rows } = await query(
      `UPDATE ${context.schema}.branches
       SET ${assignments.join(', ')}
       WHERE id = $${params.length}
       RETURNING id, code, name, address, phone, sri_establishment_code, active`,
      params
    );

    if (rows.length === 0) {
      return res.status(404).json(errorResponse('Branch not found', 404));
    }
    await deleteCache(branchesCacheKey(req.businessId));
    await deleteCache(warehousesCacheKey(req.businessId));
    await invalidateOwnerTree(req.businessId);
    res.json(successResponse(rows[0], 'Branch updated'));
  } catch (error) {
    handleDatabaseError(error, res, next);
  }
}

export async function deactivateBranch(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const id = parsePositiveId(req.params.id);
  if (!id) return res.status(400).json(errorResponse('Valid branch id is required', 400));

  try {
    const result = await runInTransaction(async client => {
      const { rows: branchRows } = await client.query(
        `SELECT id, code, name, active
         FROM ${context.schema}.branches
         WHERE id = $1
         FOR UPDATE`,
        [id]
      );
      if (branchRows.length === 0) return { branchNotFound: true };
      if (!branchRows[0].active) return { branch: branchRows[0] };

      const { rows: warehouseTableRows } = await client.query(
        `SELECT 1
         FROM information_schema.tables
         WHERE table_schema = $1
           AND table_name = 'warehouses'
         LIMIT 1`,
        [req.schemaName]
      );
      if (warehouseTableRows.length > 0) {
        const { rows: dependentWarehouses } = await client.query(
          `SELECT id, name
           FROM ${context.schema}.warehouses
           WHERE branch_id = $1 AND active = TRUE
           LIMIT 1`,
          [id]
        );
        if (dependentWarehouses.length > 0) {
          return {
            activeWarehouse: dependentWarehouses[0]
          };
        }
      }

      const { rows } = await client.query(
        `UPDATE ${context.schema}.branches
         SET active = FALSE
         WHERE id = $1
         RETURNING id, code, name, active`,
        [id]
      );
      return { branch: rows[0] };
    });

    if (result.branchNotFound) {
      return res.status(404).json(errorResponse('Branch not found', 404));
    }
    if (result.activeWarehouse) {
      return res.status(409).json(errorResponse(
        `Deactivate or reassign the active warehouse "${result.activeWarehouse.name}" before deactivating this branch`,
        409
      ));
    }
    await deleteCache(branchesCacheKey(req.businessId));
    await deleteCache(warehousesCacheKey(req.businessId));
    await invalidateOwnerTree(req.businessId);
    disconnectBranchSockets(context.businessId, id);
    return res.json(successResponse(result.branch, 'Branch deactivated'));
  } catch (error) {
    next(error);
  }
}

export async function listEmissionPoints(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const branchId = parsePositiveId(req.params.branchId);
  if (!branchId) return res.status(400).json(errorResponse('Valid branch id is required', 400));

  try {
    const { rows: branchRows } = await query(
      `SELECT id FROM ${context.schema}.branches WHERE id = $1 LIMIT 1`,
      [branchId]
    );
    if (branchRows.length === 0) {
      return res.status(404).json(errorResponse('Branch not found', 404));
    }

    const { rows } = await query(
      `SELECT id, branch_id, code, description, sri_environment, is_default, active
       FROM ${context.schema}.emission_points
       WHERE branch_id = $1
       ORDER BY id`,
      [branchId]
    );
    res.json(successResponse(rows, 'Emission points listed'));
  } catch (error) {
    next(error);
  }
}

export async function createEmissionPoint(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const branchId = parsePositiveId(req.params.branchId);
  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
  const description = typeof req.body.description === 'string'
    ? req.body.description.trim()
    : null;
  const sriEnvironment = req.body.sri_environment === undefined
    ? '1'
    : req.body.sri_environment;

  if (!branchId || !code || code.length > 3) {
    return res.status(400).json(errorResponse('Valid branchId and code (max 3 characters) are required', 400));
  }
  if (typeof sriEnvironment !== 'string' || !['1', '2'].includes(sriEnvironment)) {
    return res.status(400).json(errorResponse('sri_environment must be "1" or "2"', 400));
  }
  if (description && description.length > 150) {
    return res.status(400).json(errorResponse('description cannot exceed 150 characters', 400));
  }

  try {
    const result = await runInTransaction(async client => {
      const { rows: branchRows } = await client.query(
        `SELECT id FROM ${context.schema}.branches
         WHERE id = $1 AND active = TRUE
         FOR UPDATE`,
        [branchId]
      );
      if (branchRows.length === 0) return { branchNotFound: true };

      const { rows: activePoints } = await client.query(
        `SELECT id FROM ${context.schema}.emission_points
         WHERE branch_id = $1 AND active = TRUE
         LIMIT 1`,
        [branchId]
      );
      const isDefault = activePoints.length === 0;
      const { rows: pointRows } = await client.query(
        `INSERT INTO ${context.schema}.emission_points
           (branch_id, code, description, sri_environment, is_default, active)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         RETURNING id, branch_id, code, description, sri_environment, is_default, active`,
        [branchId, code, description || null, sriEnvironment, isDefault]
      );

      await createSequences(client, context.schema, pointRows[0].id);
      return { point: pointRows[0] };
    });

    if (result.branchNotFound) {
      return res.status(404).json(errorResponse('Active branch not found', 404));
    }
    await invalidateOwnerTree(req.businessId);
    res.status(201).json(successResponse(result.point, 'Emission point created'));
  } catch (error) {
    handleDatabaseError(error, res, next);
  }
}

export async function updateEmissionPoint(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const branchId = parsePositiveId(req.params.branchId);
  const id = parsePositiveId(req.params.id);
  if (!branchId || !id) {
    return res.status(400).json(errorResponse('Valid branch and emission point ids are required', 400));
  }

  const fields = [
    ['code', req.body.code],
    ['description', req.body.description],
    ['sri_environment', req.body.sri_environment]
  ].filter(([, value]) => value !== undefined);

  if (fields.length === 0) {
    return res.status(400).json(errorResponse('At least one field is required', 400));
  }
  if (fields.some(([field, value]) =>
    field === 'sri_environment' &&
    (typeof value !== 'string' || !['1', '2'].includes(value))
  )) {
    return res.status(400).json(errorResponse('sri_environment must be "1" or "2"', 400));
  }
  if (fields.some(([field, value]) =>
    field === 'code' &&
    (typeof value !== 'string' || value.trim() === '' || value.trim().length > 3)
  )) {
    return res.status(400).json(errorResponse('code is required and cannot exceed 3 characters', 400));
  }
  if (fields.some(([field, value]) =>
    field === 'description' && value != null &&
    (typeof value !== 'string' || value.trim().length > 150)
  )) {
    return res.status(400).json(errorResponse('description cannot exceed 150 characters', 400));
  }

  const params = fields.map(([, value]) =>
    typeof value === 'string' ? value.trim() || null : value
  );
  const assignments = fields.map(([field], index) => `${field} = $${index + 1}`);
  params.push(id, branchId);

  try {
    const { rows } = await query(
      `UPDATE ${context.schema}.emission_points
       SET ${assignments.join(', ')}
       WHERE id = $${params.length - 1} AND branch_id = $${params.length}
       RETURNING id, branch_id, code, description, sri_environment, is_default, active`,
      params
    );
    if (rows.length === 0) {
      return res.status(404).json(errorResponse('Emission point not found', 404));
    }
    await invalidateOwnerTree(req.businessId);
    res.json(successResponse(rows[0], 'Emission point updated'));
  } catch (error) {
    handleDatabaseError(error, res, next);
  }
}

export async function listEmissionPointSequences(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const branchId = parsePositiveId(req.params.branchId);
  const emissionPointId = parsePositiveId(req.params.id);
  if (!branchId || !emissionPointId) {
    return res.status(400).json(errorResponse(
      'Valid branch and emission point ids are required',
      400
    ));
  }

  try {
    const { rows } = await query(
      `SELECT
         ep.id AS point_id,
         s.id,
         s.emission_point_id,
         s.document_type,
         s.current_sequence
       FROM ${context.schema}.emission_points ep
       LEFT JOIN ${context.schema}.sri_sequences s
         ON s.emission_point_id = ep.id
       WHERE ep.id = $1 AND ep.branch_id = $2
       ORDER BY s.document_type`,
      [emissionPointId, branchId]
    );

    if (rows.length === 0) {
      return res.status(404).json(errorResponse('Emission point not found in branch', 404));
    }

    const sequences = rows
      .filter(row => row.id !== null)
      .map(({ id, emission_point_id, document_type, current_sequence }) => ({
        id,
        emission_point_id,
        document_type,
        current_sequence
      }));

    return res.json(successResponse(sequences, 'Emission point sequences listed'));
  } catch (error) {
    return next(error);
  }
}

export async function updateEmissionPointSequence(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const branchId = parsePositiveId(req.params.branchId);
  const emissionPointId = parsePositiveId(req.params.id);
  const sequenceId = parsePositiveId(req.params.sequenceId);
  const rawSequence = req.body?.current_sequence;
  const currentSequence = typeof rawSequence === 'number'
    ? rawSequence
    : typeof rawSequence === 'string' && /^\d+$/.test(rawSequence)
      ? Number(rawSequence)
      : NaN;

  if (!branchId || !emissionPointId || !sequenceId) {
    return res.status(400).json(errorResponse(
      'Valid branch, emission point, and sequence ids are required',
      400
    ));
  }
  if (!Number.isSafeInteger(currentSequence) || currentSequence < 0 || currentSequence > 999999999) {
    return res.status(400).json(errorResponse(
      'current_sequence must be an integer between 0 and 999999999',
      400
    ));
  }

  try {
    const { rows } = await query(
      `UPDATE ${context.schema}.sri_sequences s
       SET current_sequence = $1
       FROM ${context.schema}.emission_points ep
       WHERE s.id = $2
         AND s.emission_point_id = ep.id
         AND ep.id = $3
         AND ep.branch_id = $4
       RETURNING s.id, s.emission_point_id, s.document_type, s.current_sequence`,
      [currentSequence, sequenceId, emissionPointId, branchId]
    );
    if (rows.length === 0) {
      return res.status(404).json(errorResponse('Sequence not found in emission point', 404));
    }

    return res.json(successResponse(rows[0], 'Emission point sequence updated'));
  } catch (error) {
    return next(error);
  }
}

export async function deactivateEmissionPoint(req, res, next) {
  const context = getContext(req, res);
  if (!context) return;

  const branchId = parsePositiveId(req.params.branchId);
  const id = parsePositiveId(req.params.id);
  if (!branchId || !id) {
    return res.status(400).json(errorResponse('Valid branch and emission point ids are required', 400));
  }

  try {
    const { rows } = await query(
      `UPDATE ${context.schema}.emission_points
       SET active = FALSE, is_default = FALSE
       WHERE id = $1 AND branch_id = $2
       RETURNING id, branch_id, code, active`,
      [id, branchId]
    );
    if (rows.length === 0) {
      return res.status(404).json(errorResponse('Emission point not found', 404));
    }
    await invalidateOwnerTree(req.businessId);
    disconnectEmissionPointSockets(context.businessId, rows[0].id);
    res.json(successResponse(rows[0], 'Emission point deactivated'));
  } catch (error) {
    next(error);
  }
}
