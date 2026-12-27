import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { resolveBranchScope } from '../utils/branchScope.js';
import { appendEmployeeBranchCondition } from '../utils/employeeBranchScope.js';

const router = express.Router();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const branchIdPattern = /^[1-9]\d*$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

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
  return requireFeatureAction('employees.schedules', action)(req, res, next);
});

function isValidDate(value) {
  if (typeof value !== 'string' || !datePattern.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function dateDifferenceInDays(start, end) {
  return (Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) /
    (24 * 60 * 60 * 1000);
}

function invalid(res, message) {
  return res.status(400).json({ error: message });
}

async function getScheduleBranchScope(schema, req, requestedBranchId) {
  if (!schema) {
    const error = new Error('Business context required');
    error.status = 400;
    throw error;
  }
  const branchId = [
    requestedBranchId,
    req.query.branch_id,
    req.query.branchId,
    req.get('X-Branch-Id'),
    req.branchId,
    req.user?.branchId,
  ].find(value => value != null && value !== '' && value !== 'all');
  if (branchId == null) {
    const error = new Error('Selecciona una sucursal para gestionar los horarios.');
    error.status = 400;
    throw error;
  }
  return resolveBranchScope(schema, req.user, branchId);
}

function appendEmployeeScope(schema, scope, params, alias = 'e') {
  const condition = appendEmployeeBranchCondition(schema, alias, scope, params);
  return condition ? `(${condition})` : null;
}

function getScheduleFields(body) {
  const { employee_id, branch_id, schedule_date, shift_start, shift_end, type, notes } = body;
  if (!uuidPattern.test(String(employee_id || ''))) return 'Selecciona un colaborador válido.';
  if (!branchIdPattern.test(String(branch_id)) || !Number.isSafeInteger(Number(branch_id))) {
    return 'Selecciona una sucursal válida.';
  }
  if (!isValidDate(schedule_date)) return 'La fecha del horario no es válida.';
  if (!timePattern.test(String(shift_start || '')) || !timePattern.test(String(shift_end || ''))) {
    return 'Las horas de inicio y fin no son válidas.';
  }
  if (type != null && (typeof type !== 'string' || type.length > 30)) {
    return 'El tipo de turno no puede superar 30 caracteres.';
  }
  if (notes != null && typeof notes !== 'string') return 'Las notas deben ser texto.';
  return null;
}

async function employeeIsAssignedToBranch(schema, employeeId, branchId) {
  const { rows } = await query(
    `SELECT 1
     FROM "${schema}".employees e
     JOIN "${schema}".employee_branch_assignments eba
       ON eba.employee_id = e.id
      AND eba.branch_id = $2
     WHERE e.id = $1
       AND e.status = 'active'
     LIMIT 1`,
    [employeeId, branchId]
  );
  return rows.length > 0;
}

router.get('/branches', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveBranchScope(schema, req.user, 'all');
    const params = [];
    let branchCondition = '';
    if (Array.isArray(scope.branchIds)) {
      params.push(scope.branchIds);
      branchCondition = `AND b.id = ANY($1::integer[])`;
    }
    const result = await query(
      `SELECT b.id, b.code, b.name
       FROM "${schema}".branches b
       WHERE b.active = TRUE ${branchCondition}
       ORDER BY b.name, b.id`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading schedule branches:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudieron cargar las sucursales.' });
  }
});

router.get('/unassigned', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const scope = await resolveBranchScope(schema, req.user, 'all');
    const params = [];
    const employeeCondition = appendEmployeeScope(schema, scope, params);
    const availableBranchCondition = Array.isArray(scope.branchIds)
      ? `AND eba.branch_id = ANY($${params.length + 1}::integer[])`
      : '';
    if (Array.isArray(scope.branchIds)) params.push(scope.branchIds);

    const result = await query(
      `SELECT s.id, s.employee_id, e.full_name, e.position,
              s.schedule_date, s.shift_start, s.shift_end, s.type, s.notes,
              COALESCE(ARRAY(
                SELECT eba.branch_id
                FROM "${schema}".employee_branch_assignments eba
                JOIN "${schema}".branches b ON b.id = eba.branch_id AND b.active = TRUE
                WHERE eba.employee_id = e.id
                  ${availableBranchCondition}
                ORDER BY eba.branch_id
              ), ARRAY[]::integer[]) AS available_branch_ids
       FROM "${schema}".employee_schedules s
       JOIN "${schema}".employees e ON e.id = s.employee_id
       WHERE s.branch_id IS NULL
         ${employeeCondition ? `AND ${employeeCondition}` : ''}
       ORDER BY s.schedule_date, s.shift_start`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading unassigned schedules:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudieron cargar los horarios pendientes.' });
  }
});

router.get('/employees', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const scope = await getScheduleBranchScope(schema, req);
    const params = [];
    const branchCondition = appendEmployeeScope(schema, scope, params);
    const result = await query(
      `SELECT e.id, e.full_name, e.position
       FROM "${schema}".employees e
       WHERE e.status = 'active'
         ${branchCondition ? `AND ${branchCondition}` : ''}
       ORDER BY e.full_name ASC`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading schedule employees:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudieron cargar los colaboradores.' });
  }
});

router.get('/', async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const scope = await getScheduleBranchScope(schema, req);
    const { from, to } = req.query;
    if ((from && !isValidDate(from)) || (to && !isValidDate(to))) {
      return invalid(res, 'El rango de fechas no es válido.');
    }
    if (from && to && from > to) {
      return invalid(res, 'La fecha inicial debe ser anterior a la fecha final.');
    }
    const params = [scope.branchId];
    const conditions = ['s.branch_id = $1'];
    if (from) {
      params.push(from);
      conditions.push(`s.schedule_date >= $${params.length}`);
    }
    if (to) {
      params.push(to);
      conditions.push(`s.schedule_date <= $${params.length}`);
    }
    const result = await query(
      `SELECT s.id, s.employee_id, s.branch_id, b.name AS branch_name, b.code AS branch_code,
              e.full_name, e.position,
              s.schedule_date, s.shift_start, s.shift_end, s.type, s.notes,
              s.created_at
       FROM "${schema}".employee_schedules s
       JOIN "${schema}".employees e ON e.id = s.employee_id
       JOIN "${schema}".branches b ON b.id = s.branch_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY s.schedule_date ASC, s.shift_start ASC`,
      params
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading employee schedules:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudieron cargar los horarios.' });
  }
});

router.post('/copy-week', async (req, res) => {
  const { branch_id, source_from, source_to, target_from, target_to } = req.body || {};
  const dates = [source_from, source_to, target_from, target_to];
  if (
    !branchIdPattern.test(String(branch_id)) ||
    !dates.every(isValidDate) ||
    dateDifferenceInDays(source_from, source_to) !== 6 ||
    dateDifferenceInDays(target_from, target_to) !== 6 ||
    dateDifferenceInDays(source_to, target_from) !== 1
  ) {
    return invalid(res, 'La sucursal o el rango de semanas no es válido.');
  }

  try {
    const schema = await getSchemaName(req);
    const scope = await getScheduleBranchScope(schema, req, branch_id);
    const result = await query(
      `INSERT INTO "${schema}".employee_schedules
         (employee_id, branch_id, schedule_date, shift_start, shift_end, type, notes)
       SELECT source.employee_id, $1, source.schedule_date + 7,
              source.shift_start, source.shift_end, source.type, source.notes
       FROM "${schema}".employee_schedules source
       JOIN "${schema}".employees e ON e.id = source.employee_id AND e.status = 'active'
       WHERE source.branch_id = $1
         AND source.schedule_date BETWEEN $2 AND $3
         AND source.schedule_date + 7 BETWEEN $4 AND $5
         AND EXISTS (
           SELECT 1
           FROM "${schema}".employee_branch_assignments eba
           WHERE eba.employee_id = source.employee_id
             AND eba.branch_id = $1
         )
         AND NOT EXISTS (
           SELECT 1
           FROM "${schema}".employee_schedules existing
           WHERE existing.branch_id = $1
             AND existing.employee_id = source.employee_id
             AND existing.schedule_date = source.schedule_date + 7
             AND existing.shift_start = source.shift_start
             AND existing.shift_end = source.shift_end
         )
       RETURNING id`,
      [scope.branchId, source_from, source_to, target_from, target_to]
    );
    res.status(201).json({ copied: result.rowCount });
  } catch (error) {
    console.error('Error copying employee schedules:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudo copiar la semana anterior.' });
  }
});

router.post('/', async (req, res) => {
  const validationError = getScheduleFields(req.body || {});
  if (validationError) return invalid(res, validationError);

  try {
    const schema = await getSchemaName(req);
    const { employee_id, branch_id, schedule_date, shift_start, shift_end, type, notes } = req.body;
    const scope = await getScheduleBranchScope(schema, req, branch_id);
    if (!await employeeIsAssignedToBranch(schema, employee_id, scope.branchId)) {
      return res.status(403).json({ error: 'No tienes acceso al colaborador seleccionado.' });
    }
    const result = await query(
      `INSERT INTO "${schema}".employee_schedules
         (employee_id, branch_id, schedule_date, shift_start, shift_end, type, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, employee_id, branch_id, schedule_date, shift_start, shift_end, type, notes, created_at`,
      [employee_id, scope.branchId, schedule_date, shift_start, shift_end, type?.trim() || null, notes?.trim() || null]
    );
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error creating employee schedule:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (error.code === '23503') return invalid(res, 'El colaborador seleccionado ya no existe.');
    res.status(500).json({ error: 'No se pudo guardar el horario.' });
  }
});

router.put('/:id', async (req, res) => {
  if (!uuidPattern.test(req.params.id)) return invalid(res, 'El horario seleccionado no es válido.');
  const validationError = getScheduleFields(req.body || {});
  if (validationError) return invalid(res, validationError);

  try {
    const schema = await getSchemaName(req);
    const { employee_id, branch_id, schedule_date, shift_start, shift_end, type, notes } = req.body;
    const scope = await getScheduleBranchScope(schema, req, branch_id);
    if (!await employeeIsAssignedToBranch(schema, employee_id, scope.branchId)) {
      return res.status(403).json({ error: 'No tienes acceso al colaborador seleccionado.' });
    }
    const access = await query(
      `SELECT s.id
       FROM "${schema}".employee_schedules s
       JOIN "${schema}".employees e ON e.id = s.employee_id
       JOIN "${schema}".employee_branch_assignments eba
         ON eba.employee_id = e.id
        AND eba.branch_id = $2
       WHERE s.id = $1
         AND (s.branch_id = $2 OR s.branch_id IS NULL)`,
      [req.params.id, scope.branchId]
    );
    if (!access.rows.length) return res.status(404).json({ error: 'No se encontró el horario.' });
    const result = await query(
      `UPDATE "${schema}".employee_schedules
       SET employee_id = $1, branch_id = $2, schedule_date = $3, shift_start = $4,
           shift_end = $5, type = $6, notes = $7
       WHERE id = $8
       RETURNING id, employee_id, branch_id, schedule_date, shift_start, shift_end, type, notes, created_at`,
      [employee_id, scope.branchId, schedule_date, shift_start, shift_end, type?.trim() || null, notes?.trim() || null, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'No se encontró el horario.' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating employee schedule:', error);
    if (error.status) return res.status(error.status).json({ error: error.message });
    if (error.code === '23503') return invalid(res, 'El colaborador seleccionado ya no existe.');
    res.status(500).json({ error: 'No se pudo actualizar el horario.' });
  }
});

router.patch('/:id/branch', async (req, res) => {
  if (!uuidPattern.test(req.params.id)) return invalid(res, 'El horario seleccionado no es válido.');
  const { branch_id } = req.body || {};
  if (!branchIdPattern.test(String(branch_id)) || !Number.isSafeInteger(Number(branch_id))) {
    return invalid(res, 'Selecciona una sucursal válida.');
  }

  try {
    const schema = await getSchemaName(req);
    const scope = await getScheduleBranchScope(schema, req, branch_id);
    const result = await query(
      `UPDATE "${schema}".employee_schedules s
       SET branch_id = $2
       WHERE s.id = $1
         AND s.branch_id IS NULL
         AND EXISTS (
           SELECT 1
           FROM "${schema}".employees e
           JOIN "${schema}".employee_branch_assignments eba
             ON eba.employee_id = e.id
            AND eba.branch_id = $2
           WHERE e.id = s.employee_id
         )
       RETURNING s.id, s.branch_id`,
      [req.params.id, scope.branchId]
    );
    if (!result.rows.length) {
      return res.status(404).json({ error: 'No se encontró el horario pendiente o el colaborador no pertenece a esa sucursal.' });
    }
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error assigning legacy schedule branch:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudo asignar la sucursal.' });
  }
});

router.delete('/:id', async (req, res) => {
  if (!uuidPattern.test(req.params.id)) return invalid(res, 'El horario seleccionado no es válido.');
  try {
    const schema = await getSchemaName(req);
    const scope = await getScheduleBranchScope(schema, req, req.query.branch_id ?? req.body?.branch_id);
    const result = await query(
      `DELETE FROM "${schema}".employee_schedules s
       WHERE s.id = $1
         AND s.branch_id = $2`,
      [req.params.id, scope.branchId]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'No se encontró el horario.' });
    res.json({ ok: true });
  } catch (error) {
    console.error('Error deleting employee schedule:', error);
    res.status(error.status || 500).json({ error: error.message || 'No se pudo eliminar el horario.' });
  }
});

export default router;
