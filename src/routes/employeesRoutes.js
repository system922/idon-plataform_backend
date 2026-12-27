// routes/employeesRoutes.js
import express from 'express';
import { getClient, query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { resolveBranchScope } from '../utils/branchScope.js';
import { appendEmployeeBranchCondition } from '../utils/employeeBranchScope.js';
import { listActiveBusinessBranches } from '../utils/businessBranches.js';

const router = express.Router();
const branchIdPattern = /^[1-9]\d*$/;
const employeeActionByMethod = {
  GET: 'read',
  HEAD: 'read',
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
};
router.use((req, res, next) => {
  const action = employeeActionByMethod[req.method];
  if (!action) return next();
  return requireFeatureAction('employees.manage', action)(req, res, next);
});

async function getEmployeeScope(schema, req) {
  return resolveBranchScope(
    schema,
    req.user,
    req.query.branch_id ?? req.query.branchId
  );
}

function appendEmployeeScope(schema, scope, params, alias = 'e') {
  const condition = appendEmployeeBranchCondition(schema, alias, scope, params);
  return condition ? `(${condition})` : null;
}

async function validateBranchIds(schema, branchIds) {
  if (!Array.isArray(branchIds)) {
    return { error: { status: 400, message: 'branch_ids debe ser una lista de sucursales.' } };
  }
  const normalized = [];
  for (const value of branchIds) {
    const id = typeof value === 'number' ? value : (branchIdPattern.test(String(value)) ? Number(value) : NaN);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return { error: { status: 400, message: 'Una de las sucursales seleccionadas no es válida.' } };
    }
    if (!normalized.includes(id)) normalized.push(id);
  }

  if (normalized.length) {
    const { rows } = await query(
      `SELECT id FROM "${schema}".branches
       WHERE active = TRUE AND id = ANY($1::integer[])`,
      [normalized]
    );
    if (rows.length !== normalized.length) {
      return { error: { status: 404, message: 'Una de las sucursales seleccionadas no existe o está inactiva.' } };
    }
  }
  return { branchIds: normalized };
}

async function replaceEmployeeBranches(db, schema, employeeId, branchIds) {
  await db.query(
    `DELETE FROM "${schema}".employee_branch_assignments WHERE employee_id = $1`,
    [employeeId]
  );
  if (branchIds.length) {
    await db.query(
      `INSERT INTO "${schema}".employee_branch_assignments (employee_id, branch_id)
       SELECT $1, UNNEST($2::integer[])
       ON CONFLICT (employee_id, branch_id) DO NOTHING`,
      [employeeId, branchIds]
    );
  }
}

async function getEmployeeWithBranches(schema, employeeId) {
  const result = await query(
    `SELECT e.*,
            COALESCE(ARRAY(
              SELECT eba.branch_id
              FROM "${schema}".employee_branch_assignments eba
              WHERE eba.employee_id = e.id
              ORDER BY eba.branch_id
            ), ARRAY[]::integer[]) AS branch_ids
     FROM "${schema}".employees e
     WHERE e.id = $1
     LIMIT 1`,
    [employeeId]
  );
  return result.rows[0];
}

// ── Validar cédula ecuatoriana ──────────────────────────────────────────
const validarCedula = (cedula) => {
  if (!cedula || cedula.length !== 10) return false;
  if (!/^\d{10}$/.test(cedula)) return false;
  
  const provincia = parseInt(cedula.substring(0, 2));
  if (provincia < 1 || provincia > 24) return false;
  
  const digitos = cedula.split('').map(Number);
  const coeficientes = [2, 1, 2, 1, 2, 1, 2, 1, 2];
  let suma = 0;
  
  for (let i = 0; i < 9; i++) {
    let valor = digitos[i] * coeficientes[i];
    if (valor > 9) valor -= 9;
    suma += valor;
  }
  
  const digitoVerificador = (10 - (suma % 10)) % 10;
  return digitoVerificador === digitos[9];
};

// ── Validar email ─────────────────────────────────────────────────────────
const validarEmail = (email) => {
  if (!email) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
};

/* ─── GET /api/employees/branches ───────────────────────────────────────── */
router.get('/branches', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    res.json(await listActiveBusinessBranches(schema));
  } catch (err) {
    console.error('Error loading employee branch options:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/* ─── GET /api/employees ─────────────────────────────────────────────────── */
router.get('/', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { status } = req.query;
    const scope = await getEmployeeScope(schema, req);
    const conditions = [];
    const params = [];

    if (status) {
      params.push(status);
      conditions.push(`e.status = $${params.length}`);
    }
    const branchCondition = appendEmployeeScope(schema, scope, params);
    if (branchCondition) {
      conditions.push(branchCondition);
    }

    const q = `
      SELECT
        e.id, e.user_id, e.full_name, e.email, e.phone, e.position, e.department,
        e.document_number, e.salary, e.hired_at, e.status, e.created_at, e.updated_at,
        COALESCE(e.payment_type, 'hourly') as payment_type,
        COALESCE(ARRAY(
          SELECT eba.branch_id
          FROM "${schema}".employee_branch_assignments eba
          WHERE eba.employee_id = e.id
          ORDER BY eba.branch_id
        ), ARRAY[]::integer[]) AS branch_ids
      FROM "${schema}".employees e
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY e.created_at DESC
    `;
    const result = await query(q, params);
    res.json(result.rows);
  } catch (err) {
    console.error('Error in GET /:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/* ─── GET /api/employees/check-exists ───────────────────────────────────── */
/* ⚠️  DEBE ir antes de /:id para que no sea interceptada como parámetro    */
router.get('/check-exists', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { document_number, email, exclude_id } = req.query;
    
    if (!document_number && !email) {
      return res.status(400).json({ error: 'document_number or email is required' });
    }

    const conditions = [];
    const params = [];

    if (document_number) {
      params.push(document_number);
      conditions.push(`e.document_number = $${params.length}`);
    }

    if (email) {
      params.push(email);
      conditions.push(`e.email = $${params.length}`);
    }

    if (exclude_id) {
      params.push(exclude_id);
      conditions.push(`e.id != $${params.length}`);
    }

    const scope = await getEmployeeScope(schema, req);
    const branchCondition = appendEmployeeScope(schema, scope, params);
    if (branchCondition) conditions.push(branchCondition);

    const q = `
      SELECT e.id, e.full_name, e.document_number, e.email
      FROM "${schema}".employees e
      WHERE ${conditions.join(' AND ')}
      LIMIT 1
    `;
    
    const result = await query(q, params);
    
    if (result.rows.length > 0) {
      res.json({ 
        exists: true, 
        id: result.rows[0].id,
        full_name: result.rows[0].full_name,
        document_number: result.rows[0].document_number,
        email: result.rows[0].email
      });
    } else {
      res.json({ exists: false });
    }
  } catch (err) {
    console.error('Error in check-exists:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/* ─── GET /api/employees/by-document ────────────────────────────────────── */
/* ⚠️  DEBE ir antes de /:id para que no sea interceptada como parámetro    */
router.get('/by-document', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { document_number } = req.query;
    if (!document_number) {
      return res.status(400).json({ error: 'document_number is required' });
    }

    const scope = await getEmployeeScope(schema, req);
    const params = [document_number];
    const branchCondition = appendEmployeeScope(schema, scope, params);
    const q = `
      SELECT e.*,
             COALESCE(ARRAY(
               SELECT eba.branch_id
               FROM "${schema}".employee_branch_assignments eba
               WHERE eba.employee_id = e.id
               ORDER BY eba.branch_id
             ), ARRAY[]::integer[]) AS branch_ids
      FROM "${schema}".employees e
      WHERE e.document_number = $1
        ${branchCondition ? `AND ${branchCondition}` : ''}
      LIMIT 1
    `;
    
    const result = await query(q, params);
    
    if (result.rows.length > 0) {
      res.json(result.rows[0]);
    } else {
      res.status(404).json({ error: 'Employee not found' });
    }
  } catch (err) {
    console.error('Error in by-document:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/* ─── GET /api/employees/:id ────────────────────────────────────────────── */
/* ⚠️  DEBE ir DESPUÉS de las rutas específicas                             */
router.get('/:id', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id } = req.params;
    const scope = await getEmployeeScope(schema, req);
    const params = [id];
    const branchCondition = appendEmployeeScope(schema, scope, params);
    const q = `
      SELECT e.*,
             COALESCE(ARRAY(
               SELECT eba.branch_id
               FROM "${schema}".employee_branch_assignments eba
               WHERE eba.employee_id = e.id
               ORDER BY eba.branch_id
             ), ARRAY[]::integer[]) AS branch_ids
      FROM "${schema}".employees e
      WHERE e.id = $1
        ${branchCondition ? `AND ${branchCondition}` : ''}
      LIMIT 1`;
    const result = await query(q, params);
    
    if (!result.rows[0]) {
      return res.status(404).json({ error: 'Employee not found' });
    }
    
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error in GET /:id:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/* ─── POST /api/employees ────────────────────────────────────────────────── */
router.post('/', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const {
      user_id,
      full_name,
      email,
      phone,
      position,
      department,
      document_number,
      salary,
      hired_at,
      status,
      payment_type,
      branch_ids
    } = req.body;

    const branchValidation = await validateBranchIds(schema, branch_ids ?? []);
    if (branchValidation.error) {
      return res.status(branchValidation.error.status).json({ error: branchValidation.error.message });
    }

    // ── Validar campos obligatorios ──────────────────────────────────────
    if (!full_name || !full_name.trim()) {
      return res.status(400).json({ 
        error: 'El nombre completo es requerido',
        field: 'full_name'
      });
    }

    if (!email || !email.trim()) {
      return res.status(400).json({ 
        error: 'El correo electrónico es requerido',
        field: 'email'
      });
    }

    if (!validarEmail(email)) {
      return res.status(400).json({ 
        error: 'Correo electrónico inválido',
        field: 'email'
      });
    }

    if (!position || !position.trim()) {
      return res.status(400).json({ 
        error: 'El cargo es requerido',
        field: 'position'
      });
    }

    // ── Validar cédula si se proporciona ──────────────────────────────────
    if (document_number) {
      if (document_number.length !== 10) {
        return res.status(400).json({ 
          error: 'La cédula debe tener 10 dígitos',
          field: 'document_number'
        });
      }
      if (!validarCedula(document_number)) {
        return res.status(400).json({ 
          error: 'Cédula inválida',
          field: 'document_number'
        });
      }
    }

    // ── Validar payment_type ──────────────────────────────────────────────
    const validPaymentTypes = ['hourly', 'daily'];
    const finalPaymentType = payment_type && validPaymentTypes.includes(payment_type) 
      ? payment_type 
      : 'hourly';

    // ── Verificar duplicados ──────────────────────────────────────────────
    if (document_number) {
      const checkDoc = await query(
        `SELECT id, full_name FROM "${schema}".employees WHERE document_number = $1`,
        [document_number]
      );
      if (checkDoc.rows.length > 0) {
        return res.status(400).json({ 
          error: `Ya existe un colaborador con la cédula ${document_number}`,
          field: 'document_number',
          code: 'DUPLICATE_DOCUMENT'
        });
      }
    }

    if (email) {
      const checkEmail = await query(
        `SELECT id, full_name FROM "${schema}".employees WHERE email = $1`,
        [email]
      );
      if (checkEmail.rows.length > 0) {
        return res.status(400).json({ 
          error: `Ya existe un colaborador con el correo ${email}`,
          field: 'email',
          code: 'DUPLICATE_EMAIL'
        });
      }
    }

    // ── Insertar con el nuevo campo ──────────────────────────────────────
    const q = `
      INSERT INTO "${schema}".employees
        (user_id, full_name, email, phone, position, department, 
         document_number, salary, hired_at, status, payment_type)
      VALUES
        ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, 'active'), $11)
      RETURNING *
    `;
    const params = [
      user_id || null,
      full_name.trim(),
      email.trim().toLowerCase(),
      phone || null,
      position.trim(),
      department || null,
      document_number || null,
      salary || 0,
      hired_at || null,
      status || 'active',
      finalPaymentType  // ← NUEVO PARÁMETRO
    ];
    
    const client = await getClient();
    let result;
    try {
      await client.query('BEGIN');
      result = await client.query(q, params);
      await replaceEmployeeBranches(client, schema, result.rows[0].id, branchValidation.branchIds);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    res.status(201).json(await getEmployeeWithBranches(schema, result.rows[0].id));
    
  } catch (err) {
    console.error('Error in POST /:', err);
    
    if (err.message && err.message.includes('duplicate key')) {
      if (err.message.includes('document_number')) {
        return res.status(400).json({ 
          error: 'Ya existe un colaborador con esta cédula',
          field: 'document_number',
          code: 'DUPLICATE_DOCUMENT'
        });
      }
      if (err.message.includes('email')) {
        return res.status(400).json({ 
          error: 'Ya existe un colaborador con este correo',
          field: 'email',
          code: 'DUPLICATE_EMAIL'
        });
      }
    }
    
    res.status(err.status || 500).json({ error: err.message });
  }
});

/* ─── PUT /api/employees/:id ────────────────────────────────────────────── */
router.put('/:id', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { id } = req.params;
    const {
      user_id,
      full_name,
      email,
      phone,
      position,
      department,
      document_number,
      salary,
      hired_at,
      status,
      payment_type,
      branch_ids
    } = req.body;
    const hasBranchIds = Object.prototype.hasOwnProperty.call(req.body, 'branch_ids');
    let branchValidation = null;
    if (hasBranchIds) {
      branchValidation = await validateBranchIds(schema, branch_ids);
      if (branchValidation.error) {
        return res.status(branchValidation.error.status).json({ error: branchValidation.error.message });
      }
    }

    // ── Validar email si se proporciona ──────────────────────────────────
    if (email && !validarEmail(email)) {
      return res.status(400).json({ 
        error: 'Correo electrónico inválido',
        field: 'email'
      });
    }

    // ── Validar cédula si se proporciona ──────────────────────────────────
    if (document_number) {
      if (document_number.length !== 10) {
        return res.status(400).json({ 
          error: 'La cédula debe tener 10 dígitos',
          field: 'document_number'
        });
      }
      if (!validarCedula(document_number)) {
        return res.status(400).json({ 
          error: 'Cédula inválida',
          field: 'document_number'
        });
      }
    }

    // ── Validar payment_type ──────────────────────────────────────────────
    const validPaymentTypes = ['hourly', 'daily'];
    let finalPaymentType = null;
    if (payment_type && validPaymentTypes.includes(payment_type)) {
      finalPaymentType = payment_type;
    }

    // ── Verificar duplicados excluyendo el registro actual ────────────────
    if (document_number) {
      const checkDoc = await query(
        `SELECT id, full_name FROM "${schema}".employees WHERE document_number = $1 AND id != $2`,
        [document_number, id]
      );
      if (checkDoc.rows.length > 0) {
        return res.status(400).json({ 
          error: `Ya existe otro colaborador con la cédula ${document_number}`,
          field: 'document_number',
          code: 'DUPLICATE_DOCUMENT'
        });
      }
    }

    if (email) {
      const checkEmail = await query(
        `SELECT id, full_name FROM "${schema}".employees WHERE email = $1 AND id != $2`,
        [email, id]
      );
      if (checkEmail.rows.length > 0) {
        return res.status(400).json({ 
          error: `Ya existe otro colaborador con el correo ${email}`,
          field: 'email',
          code: 'DUPLICATE_EMAIL'
        });
      }
    }

    // ── Verificar que el empleado existe ──────────────────────────────────
    const employeeScope = await getEmployeeScope(schema, req);
    const employeeParams = [id];
    const employeeCondition = appendEmployeeScope(schema, employeeScope, employeeParams);
    const checkExists = await query(
      `SELECT e.id FROM "${schema}".employees e WHERE e.id = $1
       ${employeeCondition ? `AND ${employeeCondition}` : ''}`,
      employeeParams
    );
    if (checkExists.rows.length === 0) {
      return res.status(404).json({ error: 'Employee not found' });
    }

    // ── Actualizar con el nuevo campo ─────────────────────────────────────
    const q = `
      UPDATE "${schema}".employees SET
        user_id = COALESCE($1, user_id),
        full_name = COALESCE($2, full_name),
        email = COALESCE($3, email),
        phone = COALESCE($4, phone),
        position = COALESCE($5, position),
        department = COALESCE($6, department),
        document_number = COALESCE($7, document_number),
        salary = COALESCE($8, salary),
        hired_at = COALESCE($9, hired_at),
        status = COALESCE($10, status),
        payment_type = COALESCE($11, payment_type, 'hourly'),  -- ← NUEVO CAMPO
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $12
      RETURNING *
    `;
    const params = [
      user_id || null,
      full_name?.trim() || null,
      email?.trim().toLowerCase() || null,
      phone || null,
      position?.trim() || null,
      department || null,
      document_number || null,
      salary || 0,
      hired_at || null,
      status || 'active',
      finalPaymentType || 'hourly',  // ← NUEVO PARÁMETRO
      id
    ];
    
    const client = await getClient();
    let result;
    try {
      await client.query('BEGIN');
      result = await client.query(q, params);
      if (hasBranchIds) {
        await replaceEmployeeBranches(client, schema, id, branchValidation.branchIds);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    res.json(await getEmployeeWithBranches(schema, result.rows[0].id));
    
  } catch (err) {
    console.error('Error in PUT /:id:', err);
    
    if (err.message && err.message.includes('duplicate key')) {
      if (err.message.includes('document_number')) {
        return res.status(400).json({ 
          error: 'Ya existe otro colaborador con esta cédula',
          field: 'document_number',
          code: 'DUPLICATE_DOCUMENT'
        });
      }
      if (err.message.includes('email')) {
        return res.status(400).json({ 
          error: 'Ya existe otro colaborador con este correo',
          field: 'email',
          code: 'DUPLICATE_EMAIL'
        });
      }
    }
    
    res.status(err.status || 500).json({ error: err.message });
  }
});

/* ─── DELETE /api/employees/:id ─────────────────────────────────────────── */
router.delete('/:id', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }
    
    const { id } = req.params;

    // ── Verificar que el empleado existe ──────────────────────────────────
    const employeeScope = await getEmployeeScope(schema, req);
    const employeeParams = [id];
    const employeeCondition = appendEmployeeScope(schema, employeeScope, employeeParams);
    const checkQ = `SELECT e.id, e.full_name FROM "${schema}".employees e WHERE e.id = $1
      ${employeeCondition ? `AND ${employeeCondition}` : ''}`;
    const checkResult = await query(checkQ, employeeParams);
    
    if (checkResult.rows.length === 0) {
      return res.status(404).json({ 
        error: 'Colaborador no encontrado',
        code: 'NOT_FOUND'
      });
    }

    // ── Verificar si tiene relaciones ──────────────────────────────────────
    try {
      const tablesCheck = await query(`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.tables 
          WHERE table_schema = $1 AND table_name = 'orders'
        ) as has_orders,
        EXISTS (
          SELECT 1 FROM information_schema.tables 
          WHERE table_schema = $1 AND table_name = 'sales'
        ) as has_sales
      `, [schema]);
      
      const hasOrders = tablesCheck.rows[0]?.has_orders || false;
      const hasSales = tablesCheck.rows[0]?.has_sales || false;
      
      if (hasOrders) {
        const ordersQ = `SELECT id FROM "${schema}".orders WHERE employee_id = $1 LIMIT 1`;
        const ordersResult = await query(ordersQ, [id]);
        if (ordersResult.rows.length > 0) {
          return res.status(400).json({ 
            error: 'No se puede eliminar el colaborador porque tiene órdenes asociadas',
            code: 'HAS_RELATIONS'
          });
        }
      }
      
      if (hasSales) {
        const salesQ = `SELECT id FROM "${schema}".sales WHERE employee_id = $1 LIMIT 1`;
        const salesResult = await query(salesQ, [id]);
        if (salesResult.rows.length > 0) {
          return res.status(400).json({ 
            error: 'No se puede eliminar el colaborador porque tiene ventas asociadas',
            code: 'HAS_RELATIONS'
          });
        }
      }
    } catch (e) {
      console.log('Tablas relacionadas no encontradas, continuando con eliminación');
    }

    // ── Eliminar el empleado ──────────────────────────────────────────────
    const deleteQ = `DELETE FROM "${schema}".employees WHERE id = $1 RETURNING id, full_name`;
    const deleteResult = await query(deleteQ, [id]);
    
    res.status(200).json({ 
      message: 'Colaborador eliminado correctamente',
      deleted: deleteResult.rows[0]
    });
    
  } catch (err) {
    console.error('Error in DELETE /:id:', err);
    
    if (err.message && err.message.includes('foreign key')) {
      return res.status(400).json({ 
        error: 'No se puede eliminar el colaborador porque tiene registros asociados',
        code: 'FOREIGN_KEY'
      });
    }
    
    res.status(err.status || 500).json({
      error: 'Error al eliminar el colaborador',
      details: err.message,
      code: 'SERVER_ERROR'
    });
  }
});

export default router;