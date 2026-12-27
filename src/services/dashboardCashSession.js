import { query } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';

export async function getDashboardCashSession(
  schemaName,
  userId,
  today,
  dbQuery = query
) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema || !userId) return null;

  const { rows } = await dbQuery(
    `SELECT crs.id, crs.branch_id, crs.emission_point_id,
            crs.opened_at, crs.closed_at, crs.status,
            b.name AS branch_name, b.code AS branch_code,
            ep.code AS emission_point_code,
            COALESCE(
              NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
              NULLIF(u.email, '')
            ) AS cashier_name
     FROM ${schema}.cash_register_sessions crs
     JOIN ${schema}.branches b ON b.id = crs.branch_id
     JOIN ${schema}.emission_points ep
       ON ep.id = crs.emission_point_id
      AND ep.branch_id = crs.branch_id
     LEFT JOIN ${schema}.users u ON u.id = crs.opened_by
     WHERE crs.opened_by = $1
       AND (
         crs.status = 'open'
         OR (
           crs.status = 'closed'
           AND (crs.opened_at AT TIME ZONE 'America/Guayaquil')::date = $2::date
         )
       )
     ORDER BY CASE WHEN crs.status = 'open' THEN 0 ELSE 1 END,
              crs.opened_at DESC
     LIMIT 1`,
    [userId, today]
  );

  return rows[0] || null;
}
