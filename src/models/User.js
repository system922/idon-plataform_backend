// ========== backend/models/User.js - TU CÓDIGO ORIGINAL ==========

import { query } from '../config/database.js';

// Listar todos los usuarios de un esquema (tenant)
export async function findAllUsers(schema, dbQuery = query) {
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
     GROUP BY u.id
     ORDER BY u.created_at DESC`
  );
  return rows;
}

export async function findAllBranches(schema, dbQuery = query) {
  const { rows } = await dbQuery(
    `SELECT id, code, name, address, phone, active
     FROM "${schema}".branches
     WHERE active = TRUE
     ORDER BY name, id`
  );
  return rows;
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