import { query } from '../config/database.js';
import { loadCurrentRole } from './requireFeatureAction.js';
import { resolveTenantContext } from '../utils/tenantHelper.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';

const BUSINESS_WIDE_ROLES = new Set([
  'admin',
  'administrator',
  'administrador',
  'business admin',
  'business administrator',
  'admin business',
]);
const CASHIER_ROLES = new Set(['cajero', 'cashier', 'cashier clerk']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function scopeError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseBranchId(value) {
  if (value == null || value === '') return null;
  const branchId = Number(value);
  if (!Number.isSafeInteger(branchId) || branchId <= 0) {
    throw scopeError(400, 'Sucursal inválida');
  }
  return branchId;
}

function requestValue(req, key) {
  if (key === 'scope') {
    return req.params?.scope ??
      req.query?.scope ??
      req.body?.scope ??
      req.body?.scopeType ??
      req.query?.scope_type ??
      req.body?.scope_type;
  }
  return req.params?.[key] ??
    req.query?.[key] ??
    req.body?.[key] ??
    req.query?.[`${key}_id`] ??
    req.body?.[`${key}_id`];
}

function normalizedRole(role) {
  return String(role?.roleCode || role?.roleName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .trim();
}

function isBusinessWide(role) {
  const identity = normalizedRole(role);
  return role?.isOwner === true ||
    BUSINESS_WIDE_ROLES.has(identity) ||
    /(^|\s)(admin|administrator|administrador)(\s|$)/.test(identity);
}

async function assertBranchAssignment({ dbQuery, schema, userId, branchId }) {
  const { rows } = await dbQuery(
    `SELECT b.id
     FROM ${schema}.branches b
     WHERE b.id = $1
       AND b.active = TRUE
       AND EXISTS (
         SELECT 1
         FROM ${schema}.user_branch_assignments uba
         WHERE uba.branch_id = b.id
           AND uba.user_id = $2
       )
     LIMIT 1`,
    [branchId, userId]
  );
  if (!rows.length) {
    throw scopeError(403, 'No tienes acceso a la sucursal seleccionada');
  }
}

export function createRequireTreasuryScope({
  dbQuery = query,
  getRole = loadCurrentRole,
  getTenantContext = resolveTenantContext,
} = {}) {
  return function requireTreasuryScope({
    boxIdParam = null,
    movementIdParam = null,
    reconciliationIdParam = null,
    scopeFromRequest = false,
    businessWideOnly = false,
    businessScopeOnly = false,
    cashierForbidden = false,
    unscopedBusinessRead = false,
  } = {}) {
    return async (req, res, next) => {
      try {
        const context = await getTenantContext(req, dbQuery);
        const schema = quoteTenantSchema(context.schemaName);
        const role = await getRole(req);
        if (!schema || !role) {
          throw scopeError(403, 'No hay un rol de negocio autorizado');
        }

        const wide = isBusinessWide(role);
        if (cashierForbidden && CASHIER_ROLES.has(normalizedRole(role))) {
          throw scopeError(403, 'El cajero no tiene acceso a esta operación');
        }
        if (businessWideOnly && !wide) {
          throw scopeError(403, 'Esta operación requiere acceso de owner o administrador');
        }

        const userId = req.user?.userId || req.user?.id;
        let targetBoxId = boxIdParam
          ? req.params?.[boxIdParam]
          : requestValue(req, 'boxId');
        let targetBranchId = parseBranchId(requestValue(req, 'branchId'));
        let targetScope = businessScopeOnly
          ? 'business'
          : scopeFromRequest
            ? requestValue(req, 'scope')
            : null;
        let movement = null;
        let reconciliation = null;

        if (movementIdParam) {
          const movementId = req.params?.[movementIdParam];
          if (typeof movementId !== 'string' || !UUID_PATTERN.test(movementId)) {
            throw scopeError(400, 'Movimiento inválido');
          }
          const result = await dbQuery(
            `SELECT id, box_id, branch_id, transfer_id
             FROM ${schema}.cash_central_movements
             WHERE id = $1`,
            [movementId]
          );
          movement = result.rows[0] || null;
          if (!movement) throw scopeError(404, 'Movimiento no encontrado');
          targetBoxId = movement.box_id;
        }

        if (reconciliationIdParam) {
          const reconciliationId = req.params?.[reconciliationIdParam];
          if (typeof reconciliationId !== 'string' ||
              !UUID_PATTERN.test(reconciliationId)) {
            throw scopeError(400, 'Conciliación inválida');
          }
          const result = await dbQuery(
            `SELECT id, box_id, branch_id, scope_type
             FROM ${schema}.cash_central_reconciliations
             WHERE id = $1`,
            [reconciliationId]
          );
          reconciliation = result.rows[0] || null;
          if (!reconciliation) throw scopeError(404, 'Conciliación no encontrada');
          targetBoxId = reconciliation.box_id;
        }

        let box = null;
        if (targetBoxId) {
          if (typeof targetBoxId !== 'string' || !UUID_PATTERN.test(targetBoxId)) {
            throw scopeError(400, 'Caja central inválida');
          }
          const result = await dbQuery(
            `SELECT id, branch_id, scope_type, is_active
             FROM ${schema}.cash_central_boxes
             WHERE id = $1`,
            [targetBoxId]
          );
          box = result.rows[0] || null;
          if (!box) throw scopeError(404, 'Caja central no encontrada');
          if (targetScope && targetScope !== box.scope_type) {
            throw scopeError(400, 'El scope no coincide con la caja central');
          }
          const boxBranchId = box.branch_id == null ? null : Number(box.branch_id);
          if (targetBranchId != null && targetBranchId !== boxBranchId) {
            throw scopeError(403, 'La caja central no pertenece a la sucursal seleccionada');
          }
          targetBranchId = boxBranchId;
          targetScope = box.scope_type;
          if (box.scope_type === 'business' && CASHIER_ROLES.has(normalizedRole(role))) {
            throw scopeError(403, 'El cajero no puede acceder a la caja BUSINESS');
          }
        } else if (targetScope === 'business' &&
                   CASHIER_ROLES.has(normalizedRole(role))) {
          throw scopeError(403, 'El cajero no puede acceder al scope BUSINESS');
        }
        if (targetScope === 'business' && targetBranchId != null) {
          throw scopeError(400, 'Una caja BUSINESS no se filtra por sucursal');
        }

        if (!wide && targetBranchId == null && unscopedBusinessRead) {
          targetScope = 'business';
        }
        if (!wide && targetScope !== 'business') {
          if (targetBranchId == null) {
            targetBranchId = parseBranchId(req.user?.branchId);
          }
          if (targetBranchId == null) {
            throw scopeError(403, 'Selecciona una sucursal autorizada');
          }
          if (CASHIER_ROLES.has(normalizedRole(role)) &&
              Number(req.user?.branchId) !== targetBranchId) {
            throw scopeError(403, 'El cajero solo puede acceder a su sucursal');
          }
          await assertBranchAssignment({ dbQuery, schema, userId, branchId: targetBranchId });
        } else if (!wide && targetScope === 'business' &&
                   CASHIER_ROLES.has(normalizedRole(role))) {
          throw scopeError(403, 'El cajero no puede acceder al scope BUSINESS');
        } else if (targetBranchId != null) {
          const { rows } = await dbQuery(
            `SELECT id
             FROM ${schema}.branches
             WHERE id = $1 AND active = TRUE
             LIMIT 1`,
            [targetBranchId]
          );
          if (!rows.length) throw scopeError(404, 'Sucursal no encontrada o inactiva');
        }

        req.treasuryRole = role;
        req.treasuryScope = {
          businessWide: wide,
          branchId: targetBranchId,
          scopeType: targetScope || (targetBranchId == null ? 'business' : 'branch'),
          box,
          movement,
          reconciliation,
        };
        return next();
      } catch (error) {
        if (error.status) return res.status(error.status).json({ error: error.message });
        return next(error);
      }
    };
  };
}

export const requireTreasuryScope = createRequireTreasuryScope();
