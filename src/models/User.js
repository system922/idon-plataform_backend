// ========== backend/models/User.js - TU CÓDIGO ORIGINAL ==========

import { query } from '../config/database.js';

// Listar todos los usuarios de un esquema (tenant)
export async function findAllUsers(schema, dbQuery = query, branchIds = null) {
  const { rows } = await dbQuery(
    `SELECT
       u.id,
       u.email,
       u.first_name,
       u.last_name,
       u.role_id,
       u.is_active,
       u.created_at,
       COALESCE(
         jsonb_agg(DISTINCT jsonb_build_object(
           'id', b.id,
           'code', b.code,
           'name', b.name,
           'active', b.active
         )) FILTER (WHERE b.id IS NOT NULL),
         '[]'::jsonb
       ) AS branches
     FROM "${schema}".users u
     LEFT JOIN "${schema}".user_branch_assignments uba ON uba.user_id = u.id
     LEFT JOIN "${schema}".branches b ON b.id = uba.branch_id
     WHERE $1::integer[] IS NULL
        OR (
          EXISTS (
            SELECT 1
            FROM "${schema}".user_branch_assignments scoped_uba
            WHERE scoped_uba.user_id = u.id
              AND scoped_uba.branch_id = ANY($1::integer[])
          )
          AND NOT EXISTS (
            SELECT 1
            FROM "${schema}".user_branch_assignments out_of_scope_uba
            WHERE out_of_scope_uba.user_id = u.id
              AND NOT (out_of_scope_uba.branch_id = ANY($1::integer[]))
          )
        )
     GROUP BY u.id
     ORDER BY u.created_at DESC`,
    [branchIds]
  );
  return rows;
}

export async function findAllBranches(schema, dbQuery = query, branchIds = null) {
  const { rows } = await dbQuery(
    `SELECT id, code, name, address, phone, active
     FROM "${schema}".branches
     WHERE active = TRUE
       AND ($1::integer[] IS NULL OR id = ANY($1::integer[]))
     ORDER BY name, id`,
    [branchIds]
  );
  return rows;
}

export async function isUserWithinBranchScope(schema, userId, branchIds, dbQuery = query) {
  if (!Array.isArray(branchIds) || branchIds.length === 0) return false;
  const { rows } = await dbQuery(
    `SELECT
       COUNT(DISTINCT uba.branch_id)::int AS total,
       COUNT(DISTINCT uba.branch_id) FILTER (
         WHERE uba.branch_id = ANY($2::integer[])
       )::int AS in_scope
     FROM "${schema}".user_branch_assignments uba
     WHERE uba.user_id = $1`,
    [userId, branchIds]
  );
  const total = Number(rows[0]?.total || 0);
  return total > 0 && total === Number(rows[0]?.in_scope || 0);
}

// Buscar usuario por ID en esquema
export async function findUserById(schema, id, dbQuery = query) {
  const { rows } = await dbQuery(
    `SELECT id, email, first_name, last_name, role_id, is_active, created_at
     FROM "${schema}".users
     WHERE id = $1
     LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

// Crear usuario en esquema
export async function createUser(
  schema,
  { email, password_hash, first_name, last_name, role_id, is_active },
  dbQuery = query
) {
  const { rows } = await dbQuery(
    `INSERT INTO "${schema}".users 
      (email, password_hash, first_name, last_name, role_id, is_active, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     RETURNING id, email, first_name, last_name, role_id, is_active, created_at`,
    [email, password_hash, first_name || '', last_name || '', role_id, is_active]
  );
  return rows[0];
}

// Actualizar usuario en esquema
export async function updateUser(
  schema,
  id,
  { email, password, first_name, last_name, role_id, is_active },
  dbQuery = query
) {
  let setParts = [];
  let params = [];
  let i = 1;

  if (email !== undefined)        { setParts.push(`email = $${i++}`); params.push(email); }
  if (first_name !== undefined)   { setParts.push(`first_name = $${i++}`); params.push(first_name); }
  if (last_name !== undefined)    { setParts.push(`last_name = $${i++}`); params.push(last_name); }
  if (role_id !== undefined)      { setParts.push(`role_id = $${i++}`); params.push(role_id); }
  if (is_active !== undefined)    { setParts.push(`is_active = $${i++}`); params.push(is_active); }
  if (password)                   { setParts.push(`password_hash = $${i++}`); params.push(password); }

  if (setParts.length === 0) return findUserById(schema, id, dbQuery);

  params.push(id);

  const { rows } = await dbQuery(
    `UPDATE "${schema}".users
     SET ${setParts.join(', ')}
     WHERE id = $${i}
     RETURNING id, email, first_name, last_name, role_id, is_active, created_at`,
    params
  );
  return rows[0] || null;
}

// Borrado suave del usuario
export async function deleteUser(schema, id, dbQuery = query) {
  const { rows } = await dbQuery(
    `UPDATE "${schema}".users
     SET is_active = FALSE
     WHERE id = $1
     RETURNING id`,
    [id]
  );
  return rows[0] || null;
}