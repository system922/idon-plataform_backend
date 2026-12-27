import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';

const router = express.Router();
const hoursActionByMethod = {
  GET: 'read',
  HEAD: 'read',
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
};
router.use((req, res, next) => {
  const action = hoursActionByMethod[req.method];
  if (!action) return next();
  return requireFeatureAction('employees.attendance', action)(req, res, next);
});

// Lista de registros de horas
router.get('/', authMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const result = await query(
    `SELECT * FROM "${schema}".worked_hours ORDER BY worked_date DESC`
  );
  res.json(result.rows);
});

// Registrar horas trabajadas
router.post('/', authMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const { employee_id, collaborator_id, worked_date, hours } = req.body;
  const result = await query(
    `INSERT INTO "${schema}".worked_hours (employee_id, worked_date, hours)
     VALUES ($1, $2, $3) RETURNING *`,
    [employee_id || collaborator_id, worked_date, hours]
  );
  res.json(result.rows[0]);
});

// Detalle por ID
router.get('/:id', authMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const { id } = req.params;
  const result = await query(
    `SELECT * FROM "${schema}".worked_hours WHERE id=$1`,
    [id]
  );
  res.json(result.rows[0]);
});

// Editar registro
router.put('/:id', authMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const { id } = req.params;
  const { hours } = req.body;
  await query(
    `UPDATE "${schema}".worked_hours SET hours=$1 WHERE id=$2`,
    [hours, id]
  );
  res.json({ success: true });
});

// Eliminar registro
router.delete('/:id', authMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const { id } = req.params;
  await query(
    `DELETE FROM "${schema}".worked_hours WHERE id=$1`,
    [id]
  );
  res.json({ success: true });
});

// Gráfico: horas trabajadas por día
router.get('/by-day', authMiddleware, async (req, res) => {
  const schema = await getSchemaName(req);
  const result = await query(
    `SELECT to_char(worked_date, 'Dy') as day, SUM(hours)::float as hours
     FROM "${schema}".worked_hours
     GROUP BY day
     ORDER BY MIN(worked_date)`
  );
  res.json(result.rows);
});

export default router;