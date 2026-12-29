import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { runInTransaction } from '../utils/transaction.js';
import { createScheduleNovelty } from '../utils/attendanceSchedule.js';
import { resolveBranchScope } from '../utils/branchScope.js';
import { appendEmployeeBranchCondition } from '../utils/employeeBranchScope.js';

const router = express.Router();
const datePattern = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(value) {
  if (typeof value !== 'string' || !datePattern.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

async function getScheduledTimes(schema, employeeId, type, dbQuery = query) {
  if (!['check_in', 'lunch_out', 'lunch_in', 'check_out'].includes(type)) return null;
  const { rows } = await dbQuery(
    `SELECT ARRAY_AGG(
       TO_CHAR(
         CASE WHEN $2 IN ('check_in', 'lunch_in') THEN shift_start ELSE shift_end END,
         'HH24:MI'
       )
       ORDER BY CASE WHEN $2 IN ('check_in', 'lunch_in') THEN shift_start ELSE shift_end END
     ) AS expected_times
     FROM ${schema}.employee_schedules
     WHERE employee_id = $1 AND schedule_date = CURRENT_DATE`,
    [employeeId, type]
  );
  return rows[0]?.expected_times || [];
}

async function getCurrentTime(dbQuery = query) {
  const { rows } = await dbQuery(
    `SELECT TO_CHAR(
       CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil',
       'HH24:MI:SS'
     ) AS current_time`
  );
  return rows[0]?.current_time || null;
}

router.use((req, res, next) => {
  const action = req.method === 'GET' || req.method === 'HEAD'
    ? 'read'
    : req.method === 'POST'
      ? 'create'
      : req.method === 'PUT' || req.method === 'PATCH'
        ? 'update'
        : req.method === 'DELETE'
          ? 'delete'
          : null;
  if (!action) return next();
  return requireFeatureAction('employees.attendance', action)(req, res, next);
});

/* =========================
   GET ATTENDANCE (HOY)
========================= */
router.get('/today', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);

    const result = await query(`
      SELECT 
        e.id as employee_id,
        e.full_name,
        e.position,
        e.document_number as cedula,

        MAX(CASE WHEN ar.type = 'check_in' THEN ar.event_time END) as entrada,
        MAX(CASE WHEN ar.type = 'lunch_out' THEN ar.event_time END) as salida_almuerzo,
        MAX(CASE WHEN ar.type = 'lunch_in' THEN ar.event_time END) as entrada_almuerzo,
        MAX(CASE WHEN ar.type = 'check_out' THEN ar.event_time END) as salida,
        STRING_AGG(DISTINCT NULLIF(ar.notes, ''), ' · ') AS notes,
        COALESCE((
          SELECT JSON_AGG(JSON_BUILD_OBJECT(
            'shift_start', schedule.shift_start,
            'shift_end', schedule.shift_end
          ) ORDER BY schedule.shift_start)
          FROM ${schema}.employee_schedules schedule
          WHERE schedule.employee_id = e.id
            AND schedule.schedule_date = CURRENT_DATE
        ), '[]'::json) AS scheduled_shifts

      FROM ${schema}.employees e

      LEFT JOIN ${schema}.attendance_records ar 
        ON e.id = ar.employee_id
        AND DATE(ar.event_time) = CURRENT_DATE

      GROUP BY e.id
      ORDER BY e.full_name ASC
    `);

    res.json(result.rows);

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error obteniendo asistencia' });
  }
});

router.get('/history', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const scope = await resolveBranchScope(
      schema,
      req.user,
      req.query.branch_id ?? req.query.branchId
    );
    const { from, to } = req.query;
    if ((from && !isValidDate(from)) || (to && !isValidDate(to))) {
      return res.status(400).json({ error: 'El rango de fechas no es válido.' });
    }
    if (from && to && from > to) {
      return res.status(400).json({ error: 'La fecha inicial debe ser anterior a la fecha final.' });
    }

    const params = [];
    const employeeCondition = appendEmployeeBranchCondition(schema, 'e', scope, params);
    const attendanceConditions = [];
    const scheduleConditions = [];
    if (from) {
      params.push(from);
      attendanceConditions.push(`DATE(ar.event_time) >= $${params.length}::date`);
      scheduleConditions.push(`s.schedule_date >= $${params.length}::date`);
    }
    if (to) {
      params.push(to);
      attendanceConditions.push(`DATE(ar.event_time) <= $${params.length}::date`);
      scheduleConditions.push(`s.schedule_date <= $${params.length}::date`);
    }
    if (scope.branchId != null) {
      params.push(scope.branchId);
      scheduleConditions.push(`s.branch_id = $${params.length}`);
    } else if (Array.isArray(scope.branchIds)) {
      params.push(scope.branchIds);
      scheduleConditions.push(`s.branch_id = ANY($${params.length}::integer[])`);
    }

    const result = await query(
      `WITH attendance_by_day AS (
         SELECT employee_id, DATE(event_time) AS attendance_date,
                MAX(event_time) FILTER (WHERE type = 'check_in') AS entrada,
                MAX(event_time) FILTER (WHERE type = 'lunch_out') AS salida_almuerzo,
                MAX(event_time) FILTER (WHERE type = 'lunch_in') AS entrada_almuerzo,
                MAX(event_time) FILTER (WHERE type = 'check_out') AS salida,
                STRING_AGG(DISTINCT NULLIF(ar.notes, ''), ' · ') AS notes,
                JSON_AGG(JSON_BUILD_OBJECT(
                  'type', ar.type,
                  'event_time', ar.event_time,
                  'notes', ar.notes
                ) ORDER BY ar.event_time) AS events
         FROM "${schema}".attendance_records ar
         ${attendanceConditions.length ? `WHERE ${attendanceConditions.join(' AND ')}` : ''}
         GROUP BY employee_id, DATE(event_time)
       ),
       employee_days AS (
         SELECT employee_id, attendance_date FROM attendance_by_day
         UNION
         SELECT s.employee_id, s.schedule_date
         FROM "${schema}".employee_schedules s
         ${scheduleConditions.length ? `WHERE ${scheduleConditions.join(' AND ')}` : ''}
       )
       SELECT e.id AS employee_id, e.full_name, e.position,
              e.document_number AS cedula, d.attendance_date,
              a.entrada, a.salida_almuerzo, a.entrada_almuerzo, a.salida, a.notes, a.events,
              (SELECT SUM(wh.hours)::float
               FROM "${schema}".worked_hours wh
               WHERE wh.employee_id = d.employee_id
                 AND wh.worked_date = d.attendance_date) AS worked_hours
       FROM employee_days d
       JOIN "${schema}".employees e ON e.id = d.employee_id
       LEFT JOIN attendance_by_day a
         ON a.employee_id = d.employee_id AND a.attendance_date = d.attendance_date
       ${employeeCondition ? `WHERE ${employeeCondition}` : ''}
       ORDER BY d.attendance_date DESC, e.full_name ASC`,
      params
    );

    res.json(result.rows);
  } catch (err) {
    console.error('Error obteniendo historial de asistencia:', err);
    res.status(err.status || 500).json({ error: err.message || 'Error obteniendo historial de asistencia' });
  }
});


/* =========================
   REGISTRAR EVENTO + CALCULAR HORAS
========================= */
router.post('/', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { employee_id, type } = req.body;
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(employee_id || '')) ||
      !['check_in', 'lunch_out', 'lunch_in', 'check_out'].includes(type)
    ) {
      return res.status(400).json({ error: 'Colaborador o tipo de marcación no válido' });
    }
    const expectedTimes = await getScheduledTimes(schema, employee_id, type);
    const currentTime = await getCurrentTime();
    const notes = createScheduleNovelty(type, currentTime, expectedTimes);

    // Insertar la marcación
    await query(`
      INSERT INTO ${schema}.attendance_records
      (employee_id, type, event_time, notes)
      VALUES ($1, $2, NOW(), $3)
    `, [employee_id, type, notes]);

    // Si es check_out (última marcación), calcular y guardar horas trabajadas
    if (type === 'check_out') {
      await calculateAndSaveWorkedHours(schema, employee_id);
    }

    res.json({ ok: true });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error registrando asistencia' });
  }
});

router.patch('/:employeeId/times', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { employeeId } = req.params;
    const { times } = req.body;
    const supportedTypes = ['check_in', 'lunch_out', 'lunch_in', 'check_out'];

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(employeeId)) {
      return res.status(400).json({ error: 'Identificador de colaborador no válido' });
    }
    if (!times || typeof times !== 'object' || Array.isArray(times)) {
      return res.status(400).json({ error: 'Debes enviar las horas que deseas editar' });
    }

    const entries = Object.entries(times);
    if (
      entries.length === 0 ||
      entries.some(([type, time]) =>
        !supportedTypes.includes(type) ||
        typeof time !== 'string' ||
        !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
      )
    ) {
      return res.status(400).json({ error: 'Una o más horas de asistencia no son válidas' });
    }

    const result = await runInTransaction(async client => {
      const queryWithClient = client.query.bind(client);
      const { rows } = await client.query(
        `SELECT DISTINCT ON (type) id, type, TO_CHAR(event_time, 'HH24:MI') AS time
         FROM ${schema}.attendance_records
         WHERE employee_id = $1
           AND type = ANY($2::text[])
           AND DATE(event_time) = CURRENT_DATE
         ORDER BY type, event_time DESC, id DESC`,
        [employeeId, supportedTypes]
      );
      if (entries.some(([type]) => !rows.some(row => row.type === type))) {
        return { notFound: true };
      }

      const updatedTimes = new Map(rows.map(row => [row.type, row.time]));
      entries.forEach(([type, time]) => updatedTimes.set(type, time));
      const chronologicalTimes = supportedTypes
        .filter(type => updatedTimes.has(type))
        .map(type => updatedTimes.get(type));
      if (chronologicalTimes.some((time, index) =>
        index > 0 && time < chronologicalTimes[index - 1]
      )) {
        return { invalidOrder: true };
      }

      for (const [type, time] of entries) {
        const record = rows.find(row => row.type === type);
        const novelty = ['check_in', 'check_out'].includes(type)
          ? createScheduleNovelty(
          type,
          time,
          await getScheduledTimes(schema, employeeId, type, queryWithClient)
          )
          : null;
        await client.query(
          `UPDATE ${schema}.attendance_records
           SET event_time = CURRENT_DATE + $2::time,
               notes = CASE
                 WHEN $3::text IS NOT NULL THEN $3
                 WHEN notes LIKE 'Novedad:%' THEN NULL
                 ELSE notes
               END
           WHERE id = $1 AND employee_id = $4`,
          [record.id, time, novelty, employeeId]
        );
      }

      return { updated: true };
    });

    if (result.notFound) {
      return res.status(404).json({ error: 'No se encontraron todas las marcaciones de hoy' });
    }
    if (result.invalidOrder) {
      return res.status(400).json({ error: 'Las horas deben mantener el orden de las marcaciones' });
    }

    if (entries.some(([type]) => type === 'check_out')) {
      await calculateAndSaveWorkedHours(schema, employeeId);
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('Error actualizando horas de asistencia:', err);
    res.status(500).json({ error: 'Error actualizando las horas de asistencia' });
  }
});

/* =========================
   CALCULAR Y GUARDAR HORAS TRABAJADAS
========================= */
async function calculateAndSaveWorkedHours(schema, employee_id) {
  try {
    // Obtener todas las marcaciones de hoy para este empleado
    const recordsResult = await query(`
      SELECT type, event_time
      FROM ${schema}.attendance_records
      WHERE employee_id = $1 
        AND DATE(event_time) = CURRENT_DATE
      ORDER BY event_time ASC
    `, [employee_id]);

    const records = recordsResult.rows;

    // Clasificar marcaciones por tipo
    const recordsByType = {};
    records.forEach(r => {
      if (!recordsByType[r.type]) recordsByType[r.type] = [];
      recordsByType[r.type].push(r.event_time);
    });

    let hoursWorked = 0;

    // Caso 1: Solo 2 marcaciones (check_in + check_out, sin almuerzo)
    if (recordsByType['check_in'] && recordsByType['check_out'] && 
        !recordsByType['lunch_out'] && !recordsByType['lunch_in']) {
      const entrada = new Date(recordsByType['check_in'][0]);
      const salida = new Date(recordsByType['check_out'][recordsByType['check_out'].length - 1]);
      hoursWorked = (salida - entrada) / (1000 * 60 * 60); // Convertir ms a horas
      console.log(`✅ Caso 1 (2 marcaciones - Sin almuerzo): ${hoursWorked.toFixed(2)} horas`);
    }
    
    // Caso 2: 4 marcaciones (check_in + lunch_out + lunch_in + check_out)
    else if (recordsByType['check_in'] && recordsByType['lunch_out'] && 
             recordsByType['lunch_in'] && recordsByType['check_out']) {
      const entrada = new Date(recordsByType['check_in'][0]);
      const salidaAlmuerzo = new Date(recordsByType['lunch_out'][recordsByType['lunch_out'].length - 1]);
      const entradaAlmuerzo = new Date(recordsByType['lunch_in'][0]);
      const salida = new Date(recordsByType['check_out'][recordsByType['check_out'].length - 1]);

      const mañana = (salidaAlmuerzo - entrada) / (1000 * 60 * 60);
      const tarde = (salida - entradaAlmuerzo) / (1000 * 60 * 60);
      hoursWorked = mañana + tarde;
      console.log(`✅ Caso 2 (4 marcaciones - Con almuerzo): ${mañana.toFixed(2)}h (mañana) + ${tarde.toFixed(2)}h (tarde) = ${hoursWorked.toFixed(2)} horas`);
    }
    
    // Caso 3: 3 marcaciones (check_in + lunch_out + check_out, sin entrada almuerzo)
    else if (recordsByType['check_in'] && recordsByType['lunch_out'] && 
             recordsByType['check_out'] && !recordsByType['lunch_in']) {
      const entrada = new Date(recordsByType['check_in'][0]);
      const salidaAlmuerzo = new Date(recordsByType['lunch_out'][recordsByType['lunch_out'].length - 1]);
      const salida = new Date(recordsByType['check_out'][recordsByType['check_out'].length - 1]);
      
      const mañana = (salidaAlmuerzo - entrada) / (1000 * 60 * 60);
      const tarde = (salida - salidaAlmuerzo) / (1000 * 60 * 60);
      hoursWorked = mañana + tarde;
      console.log(`✅ Caso 3 (3 marcaciones - Sin entrada almuerzo): ${mañana.toFixed(2)}h + ${tarde.toFixed(2)}h = ${hoursWorked.toFixed(2)} horas`);
    }

    // Guardar en tabla worked_hours si hay horas calculadas
    if (hoursWorked > 0) {
      // Primero, verificar si ya existe registro para hoy
      const existingResult = await query(`
        SELECT id FROM ${schema}.worked_hours
        WHERE employee_id = $1 AND worked_date = CURRENT_DATE
      `, [employee_id]);

      if (existingResult.rows.length > 0) {
        // Actualizar si existe
        await query(`
          UPDATE ${schema}.worked_hours
          SET hours = $1
          WHERE employee_id = $2 AND worked_date = CURRENT_DATE
        `, [hoursWorked, employee_id]);
        console.log(`🔄 Actualizado worked_hours: ${hoursWorked.toFixed(2)} horas`);
      } else {
        // Insertar si no existe
        await query(`
          INSERT INTO ${schema}.worked_hours (employee_id, worked_date, hours)
          VALUES ($1, CURRENT_DATE, $2)
        `, [employee_id, hoursWorked]);
        console.log(`✅ Guardado en worked_hours: ${hoursWorked.toFixed(2)} horas`);
      }
    } else {
      console.log('⚠️ No se pudo calcular horas (marcaciones incompletas)');
    }

  } catch (err) {
    console.error('❌ Error calculando horas trabajadas:', err);
    // No lanzar error para que no falle el POST de asistencia
  }
}

export default router;
