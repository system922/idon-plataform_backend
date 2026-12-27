import { query } from '../config/database.js';

export function appendEmployeeBranchCondition(schema, employeeAlias, scope, params) {
  if (!Array.isArray(scope?.branchIds)) return null;
  params.push(scope.branchIds);
  return `EXISTS (
    SELECT 1
    FROM "${schema}".employee_branch_assignments eba
    WHERE eba.employee_id = ${employeeAlias}.id
      AND eba.branch_id = ANY($${params.length}::integer[])
  )`;
}

export async function employeeIsInBranchScope(schema, employeeId, scope, dbQuery = query) {
  if (!Array.isArray(scope?.branchIds)) return true;
  const { rows } = await dbQuery(
    `SELECT 1
     FROM "${schema}".employee_branch_assignments
     WHERE employee_id = $1
       AND branch_id = ANY($2::integer[])
     LIMIT 1`,
    [employeeId, scope.branchIds]
  );
  return rows.length > 0;
}
