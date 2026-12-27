import { query } from '../config/database.js';
import { hasBusinessWideSalesAccess } from './salesReadScope.js';

function branchScopeError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseBranchId(value) {
  if (value == null || value === '' || value === 'all') return null;
  const branchId = Number(value);
  if (!Number.isSafeInteger(branchId) || branchId <= 0) {
    throw branchScopeError(400, 'Filtro de sucursal inválido');
  }
  return branchId;
}

export async function resolveBranchScope(
  schema,
  user,
  requestedBranchId,
  dbQuery = query
) {
  const branchId = parseBranchId(requestedBranchId);
  const businessWide = hasBusinessWideSalesAccess(user);

  if (businessWide) {
    if (branchId == null) {
      return { branchId: null, branchIds: null, businessWide: true };
    }

    const { rows } = await dbQuery(
      `SELECT id FROM "${schema}".branches WHERE id = $1 AND active = TRUE`,
      [branchId]
    );
    if (!rows.length) {
      throw branchScopeError(404, 'Sucursal no encontrada o inactiva');
    }
    return { branchId, branchIds: [branchId], businessWide: true };
  }

  const userId = user?.userId || user?.id;
  if (!userId) {
    throw branchScopeError(403, 'No hay un usuario autorizado para consultar sucursales');
  }

  const { rows } = await dbQuery(
    `SELECT b.id
     FROM "${schema}".branches b
     JOIN "${schema}".user_branch_assignments uba ON uba.branch_id = b.id
     WHERE uba.user_id = $1 AND b.active = TRUE
     ORDER BY b.id`,
    [userId]
  );
  const branchIds = rows.map(row => Number(row.id));

  if (!branchIds.length) {
    throw branchScopeError(403, 'No tienes sucursales activas asignadas');
  }
  if (branchId != null && !branchIds.includes(branchId)) {
    throw branchScopeError(403, 'No tienes acceso a la sucursal seleccionada');
  }

  return {
    branchId,
    branchIds: branchId == null ? branchIds : [branchId],
    businessWide: false,
  };
}

export function appendBranchCondition(alias, scope, params) {
  if (scope.branchId != null) {
    params.push(scope.branchId);
    return `${alias}.branch_id = $${params.length}`;
  }
  if (Array.isArray(scope.branchIds)) {
    params.push(scope.branchIds);
    return `${alias}.branch_id = ANY($${params.length}::integer[])`;
  }
  return null;
}

export { parseBranchId };
