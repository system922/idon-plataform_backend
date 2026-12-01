import { query }          from '../config/database.js';
import { getSchemaName }  from '../utils/tenantHelper.js';
import { applyDateRange } from '../utils/queryHelpers.js';

export const getSalesByDay = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const tz = 'America/Guayaquil';
    const tableResult = await query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'accounts_receivable'
       ) AS exists`,
      [schema]
    );
    const params = [];
    let sql = tableResult.rows[0].exists
      ? `
        SELECT to_char(sale_day, 'YYYY-MM-DD') AS day,
               COALESCE(SUM(total), 0) AS total
        FROM (
          SELECT
            (o.created_at AT TIME ZONE '${tz}')::date AS sale_day,
            o.total
          FROM "${schema}".pos_orders o
          WHERE o.status = 'paid'
            AND NOT EXISTS (
              SELECT 1
              FROM "${schema}".accounts_receivable ar
              WHERE ar.order_number = o.order_number
            )
          UNION ALL
          SELECT
            (ar.created_at AT TIME ZONE '${tz}')::date AS sale_day,
            ar.amount AS total
          FROM "${schema}".accounts_receivable ar
        ) sales
        WHERE 1 = 1
      `
      : `
        SELECT to_char(created_at AT TIME ZONE '${tz}', 'YYYY-MM-DD') AS day,
               COALESCE(SUM(total), 0) AS total
        FROM "${schema}".pos_orders
        WHERE status = 'paid'
      `;
    const rangeColumn = tableResult.rows[0].exists ? 'sale_day' : 'created_at';
    sql = applyDateRange(sql, params, req.query, rangeColumn);
    sql += tableResult.rows[0].exists
      ? ` GROUP BY sale_day ORDER BY sale_day ASC`
      : ` GROUP BY day ORDER BY day ASC`;

    const { rows } = await query(sql, params);
    res.json(rows.map(r => ({ day: r.day, total: Number(r.total) })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const getPurchasesByDay = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const params = [];
    let sql = `SELECT to_char(date, 'YYYY-MM-DD') AS day, SUM(amount) AS total FROM "${schema}".expenses WHERE 1=1`;
    sql = applyDateRange(sql, params, req.query, 'date');
    sql += ` GROUP BY day ORDER BY day`;

    const { rows } = await query(sql, params);
    res.json(rows.map(r => ({ day: r.day, total: Number(r.total) })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

export const getHoursByDay = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const params = [];
    let sql = `SELECT to_char(date, 'YYYY-MM-DD') AS day, SUM(hours) AS hours FROM "${schema}".work_logs WHERE 1=1`;
    sql = applyDateRange(sql, params, req.query, 'date');
    sql += ` GROUP BY day ORDER BY day`;

    const { rows } = await query(sql, params);
    res.json(rows.map(r => ({ day: r.day, hours: Number(r.hours) })));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};