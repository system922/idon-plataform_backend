import db from '../config/database.js';
import * as auditLogService from '../services/auditLogService.js';
import { getSchemaName } from '../utils/tenantHelper.js';

// POST /api/audit-log
export const createAuditLog = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const {
      table_name,
      action,
      record_id,
      old_values,
      new_values,
      description
    } = req.body;
    const user_id = req.user?.userId;
    if (!user_id) return res.status(401).json({ error: 'Authenticated user required' });
    if (!table_name || !action)
      return res.status(400).json({ error: 'table_name y action requeridos' });
    const normalizedTable = String(table_name).trim().toLowerCase();
    const normalizedAction = String(action).trim().toUpperCase();
    if (
      normalizedTable === 'security' ||
      ['ACCESS_DENIED', 'UNAUTHORIZED_ACCESS', 'LOGIN_FAILURE', 'AUTH_LOGIN_FAILURE',
        'AUTH_TOKEN_INVALID', 'USER_ACCESS_CHANGED', 'CASH_CLOSE_VARIANCE'].includes(normalizedAction)
    ) {
      return res.status(403).json({
        code: 'SERVER_AUDIT_ONLY',
        error: 'Los eventos de seguridad deben registrarse desde el backend',
      });
    }
    if (['drawer_expense', 'income_extra', 'caja_abierta'].includes(action)) {
      return res.status(400).json({
        error: 'Registra los movimientos de cajón desde el flujo de caja autorizado',
      });
    }

    let branch_id = null;
    if (req.user?.branchId != null) {
      const branchId = Number(req.user.branchId);
      if (!Number.isSafeInteger(branchId) || branchId <= 0) {
        return res.status(403).json({ error: 'Invalid authenticated branch context' });
      }
      const branch = await db.query(
        `SELECT id FROM "${schema}".branches WHERE id = $1 AND active = TRUE`,
        [branchId]
      );
      if (!branch.rows.length) {
        return res.status(403).json({ error: 'Authenticated branch is not active in this business' });
      }
      branch_id = branchId;
    }

    // Insertar auditoría
    const log = await auditLogService.createAuditLog(schema, {
      user_id,
      branch_id,
      table_name,
      action,
      record_id,
      old_values,
      new_values,
      description
    });

    res.status(201).json({ log, expense: null });
  } catch (e) {
    console.error('Error registrando log de auditoría/gasto:', e);
    res.status(500).json({ error: 'Error registrando log de auditoría/gasto', detail: e.message });
  }
};

// Opcional: GET /api/audit
export const listAuditLogs = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { table_name, action, user_id, limit } = req.query;
    // Usa la función nueva:
    const logs = await auditLogService.listAuditLogsWithUser(schema, { table_name, action, user_id, limit });
    res.json({ logs });
  } catch (e) {
    res.status(500).json({ error: 'Error listando logs de auditoría', detail: e.message });
  }
};