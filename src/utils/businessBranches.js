import { query } from '../config/database.js';
import { quoteTenantSchema } from './tenantSchema.js';

export async function listActiveBusinessBranches(schemaName, dbQuery = query) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) {
    throw new Error('Tenant schema not found');
  }

  const { rows } = await dbQuery(
    `SELECT id, code, name, active, sri_establishment_code
     FROM ${schema}.branches
     WHERE active = TRUE
     ORDER BY id`
  );
  return rows;
}

export async function listBusinessBranches({
  schemaName,
  userId,
  isOwner,
  dbQuery = query,
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) {
    throw new Error('Tenant schema not found');
  }

  const branchQuery = isOwner
    ? `SELECT b.id, b.code, b.name, b.active, b.sri_establishment_code
       FROM ${schema}.branches b
       WHERE b.active = TRUE
       ORDER BY b.id`
    : `SELECT b.id, b.code, b.name, b.active, b.sri_establishment_code
       FROM ${schema}.user_branch_assignments uba
       JOIN ${schema}.branches b ON b.id = uba.branch_id
       WHERE uba.user_id = $1
         AND b.active = TRUE
       ORDER BY b.id`;
  const { rows } = await dbQuery(branchQuery, isOwner ? [] : [userId]);
  return rows;
}
