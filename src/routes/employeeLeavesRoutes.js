import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { resolveBranchScope } from '../utils/branchScope.js';
import { appendEmployeeBranchCondition, employeeIsInBranchScope } from '../utils/employeeBranchScope.js';

const router = express.Router();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const validLeaveTypes = new Set(['Vacaciones', 'Permiso', 'Enfermedad', 'Otro']);
const validStatuses = new Set(['pending', 'approved', 'rejected']);

router.use((req, res, next) => {
  const action = {
    GET: 'read',
    HEAD: 'read',
    POST: 'create',
    PUT: 'update',
    PATCH: 'update',
    DELETE: 'delete',
  }[req.method];
  if (!action) return next();
  return requireFeatureAction('employees.leaves', action)(req, res, next);
});

function isValidDate(value) {
  if (typeof value !== 'string' || !datePattern.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function invalid(res, message) {
  return res.status(400).json({ error: message });
}

async function getLeaveBranchScope(schema, req, requestedBranchId = req.query.branch_id ?? req.query.branchId) {
  return resolveBranchScope(schema, req.user, requestedBranchId);
}

function appendEmployeeScope(schema, scope, params, alias = 'e') {
  const condition = appendEmployeeBranchCondition(schema, alias, scope, params);
  return condition ? `(${condition})` : null;
}

function validateLeave(body, allowStatus = false) {
  const { employee_id, leave_type, start_date, end_date, notes, status } = body;
  if (!uuidPattern.test(String(employee_id || ''))) return 'Selecciona un colaborador válido.';
  if (!validLeaveTypes.has(leave_type)) return 'Selecciona un tipo de solicitud válido.';
  if (!isValidDate(start_date) || !isValidDate(end_date) || start_date > end_date) {
    return 'El rango de fechas no es válido.';
  }
  if (notes != null && typeof notes !== 'string') return 'Las notas deben ser texto.';
  if (allowStatus && !validStatuses.has(status)) return 'El estado de la solicitud no es válido.';
  return null;
}

router.get('/employees', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const scope = await getLeaveBranchScope(schema, req);
    const params = [];
    const branchCondition = appendEmployeeScope(schema, scope, params);
    const result = await query(
      `SELECT id, full_name, position
       FROM "${schema}".employees e
       WHERE e.status = 'active'
         ${branchCondition ? `AND ${branchCondition}` : ''}
       ORDER BY e.full_name ASC`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading leave employees:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudieron cargar los colaboradores.' });
  }
});

router.get('/', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const scope = await getLeaveBranchScope(schema, req);
    const params = [];
    const branchCondition = appendEmployeeScope(schema, scope, params);
    const result = await query(
      `SELECT l.id, l.employee_id, e.full_name, e.position,
              l.leave_type, l.start_date, l.end_date, l.status, l.notes, l.created_at
       FROM "${schema}".employee_leaves l
       JOIN "${schema}".employees e ON e.id = l.employee_id
       ${branchCondition ? `WHERE ${branchCondition}` : ''}
       ORDER BY l.start_date DESC, l.created_at DESC`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading employee leaves:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudieron cargar las solicitudes.' });
  }
});

router.post('/', async (req, res) => {
  const validationError = validateLeave(req.body || {});
  if (validationError) return invalid(res, validationError);

  try {
    const schema = await getSchemaName(req);
    const { employee_id, leave_type, start_date, end_date, notes } = req.body;
    const scope = await getLeaveBranchScope(schema, req, req.body.branch_id ?? req.query.branch_id);
    if (!await employeeIsInBranchScope(schema, employee_id, scope)) {
      return res.status(403).json({ error: 'No tienes acceso al colaborador seleccionado.' });
    }
    const result = await query(
      `INSERT INTO "${schema}".employee_leaves
         (employee_id, leave_type, start_date, end_date, status, notes)
       VALUES ($1, $2, $3, $4, 'pending', $5)
       RETURNING id, employee_id, leave_type, start_date, end_date, status, notes, created_at`,
      [employee_id, leave_type, start_date, end_date, notes?.trim() || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error creating employee leave:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (error.code === '23503') return invalid(res, 'El colaborador seleccionado ya no existe.');
    res.status(500).json({ error: 'No se pudo guardar la solicitud.' });
  }
});

router.put('/:id', async (req, res) => {
  if (!uuidPattern.test(req.params.id)) return invalid(res, 'La solicitud seleccionada no es válida.');
  const validationError = validateLeave(req.body || {}, true);
  if (validationError) return invalid(res, validationError);

  try {
    const schema = await getSchemaName(req);
    const { employee_id, leave_type, start_date, end_date, status, notes } = req.body;
    const scope = await getLeaveBranchScope(schema, req, req.body.branch_id ?? req.query.branch_id);
    if (!await employeeIsInBranchScope(schema, employee_id, scope)) {
      return res.status(403).json({ error: 'No tienes acceso al colaborador seleccionado.' });
    }
    const accessParams = [req.params.id];
    const accessCondition = appendEmployeeScope(schema, scope, accessParams);
    const access = await query(
      `SELECT l.id
       FROM "${schema}".employee_leaves l
       JOIN "${schema}".employees e ON e.id = l.employee_id
       WHERE l.id = $1 ${accessCondition ? `AND ${accessCondition}` : ''}`,
      accessParams
    );
    if (!access.rows.length) return res.status(404).json({ error: 'No se encontró la solicitud.' });
    const result = await query(
      `UPDATE "${schema}".employee_leaves
       SET employee_id = $1, leave_type = $2, start_date = $3, end_date = $4,
           status = $5, notes = $6
       WHERE id = $7
       RETURNING id, employee_id, leave_type, start_date, end_date, status, notes, created_at`,
      [employee_id, leave_type, start_date, end_date, status, notes?.trim() || null, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'No se encontró la solicitud.' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating employee leave:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (error.code === '23503') return invalid(res, 'El colaborador seleccionado ya no existe.');
    res.status(500).json({ error: 'No se pudo actualizar la solicitud.' });
  }
});

router.delete('/:id', async (req, res) => {
  if (!uuidPattern.test(req.params.id)) return invalid(res, 'La solicitud seleccionada no es válida.');
  try {
    const schema = await getSchemaName(req);
    const scope = await getLeaveBranchScope(schema, req, req.query.branch_id ?? req.body?.branch_id);
    const result = await query(
      `DELETE FROM "${schema}".employee_leaves l
       WHERE l.id = $1
         AND EXISTS (
           SELECT 1
           FROM "${schema}".employees e
           WHERE e.id = l.employee_id
             ${Array.isArray(scope.branchIds) ? `AND EXISTS (
               SELECT 1 FROM "${schema}".employee_branch_assignments eba
               WHERE eba.employee_id = e.id
                 AND eba.branch_id = ANY($2::integer[])
             )` : ''}
         )`,
      Array.isArray(scope.branchIds) ? [req.params.id, scope.branchIds] : [req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'No se encontró la solicitud.' });
    res.json({ ok: true });
  } catch (error) {
    console.error('Error deleting employee leave:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudo eliminar la solicitud.' });
  }
});

export default router;
