import express from 'express';
import { query } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import { authMiddleware } from '../middleware/auth.js';
import { requireFeatureAction } from '../middleware/requireFeatureAction.js';
import { emitToBusiness } from '../socket.js';
import {
  appendBranchCondition,
  resolveBranchScope,
} from '../utils/branchScope.js';

const router = express.Router();
const customerActionByMethod = {
  GET: 'read',
  HEAD: 'read',
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
};

function documentTypeAliases(value) {
  const type = String(value || '').trim().toLowerCase();
  if (type === 'ruc' || type === '04') return ['ruc', '04'];
  if (type === 'cedula' || type === 'cédula' || type === '05' || type === 'ci') {
    return ['cedula', '05'];
  }
  return type ? [type] : null;
}

function branchCondition(alias, scope, params) {
  const condition = appendBranchCondition(alias, scope, params);
  if (!condition) return null;
  return scope.branchId == null && Array.isArray(scope.branchIds)
    ? `(${condition} OR ${alias}.branch_id IS NULL)`
    : condition;
}

router.use((req, res, next) => {
  const action = customerActionByMethod[req.method];
  if (!action) return next();
  return requireFeatureAction('crm.customers', action)(req, res, next);
});

// Función auxiliar para verificar si hay facturación electrónica
async function hasEinvoicing(schema) {
  try {
    const tableCheck = await query(
      `SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = $1 AND table_name = 'einvoice_config'
      )`,
      [schema]
    );
    
    if (!tableCheck.rows[0].exists) {
      return false;
    }
    
    const result = await query(
      `SELECT EXISTS (
        SELECT 1 
        FROM "${schema}".einvoice_config 
        WHERE id = 1 
          AND ruc IS NOT NULL 
          AND ruc != ''
          AND razon_social IS NOT NULL 
          AND razon_social != ''
          AND p12_path IS NOT NULL 
          AND p12_path != ''
      ) as is_configured`,
      []
    );
    
    return result.rows[0]?.is_configured || false;
  } catch (error) {
    if (error.code === '42P01') return false;
    console.error('Error checking einvoicing config:', error);
    return false;
  }
}

/**
 * ========================================
 * RUTAS DE CLIENTES
 * ========================================
 */

/**
 * GET /api/customers
 * Lista todos los clientes con sus órdenes/facturas
 */
router.get('/', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) {
      return res.status(400).json({ error: 'Business context required' });
    }

    const { page = 1, limit = 20, search = '', status = 'all' } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const useEinvoicing = await hasEinvoicing(schema);
    const branchScope = req.query.branch_id === undefined
      ? null
      : await resolveBranchScope(schema, req.user, req.query.branch_id);

    let whereConditions = [];
    let params = [];
    let paramIndex = 1;

    if (search) {
      whereConditions.push(`(c.name ILIKE $${paramIndex} OR c.email ILIKE $${paramIndex} OR c.document_number ILIKE $${paramIndex})`);
      params.push(`%${search}%`);
      paramIndex++;
    }

    if (status === 'active') {
      whereConditions.push(`c.is_active = true`);
    } else if (status === 'inactive') {
      whereConditions.push(`c.is_active = false`);
    }

    let orderBranchCondition = null;
    let spentBranchCondition = null;
    let branchOrdersJoin = '';
    if (branchScope) {
      orderBranchCondition = branchCondition('o', branchScope, params);
      if (orderBranchCondition) {
        branchOrdersJoin = useEinvoicing
          ? `JOIN "${schema}".pos_orders o ON o.id = e.order_id`
          : '';
        const transactionCustomer = useEinvoicing
          ? 'e.customer_ruc = c.document_number'
          : 'o.customer_id = c.id';
        whereConditions.push(`EXISTS (
          SELECT 1
          FROM "${schema}".${useEinvoicing
            ? 'einvoices e'
            : 'pos_orders o'}
          ${useEinvoicing ? branchOrdersJoin : ''}
          WHERE ${transactionCustomer}
            AND ${useEinvoicing ? "e.status = 'autorizada'" : "o.status = 'paid'"}
            AND ${orderBranchCondition}
        )`);
      }
      spentBranchCondition = orderBranchCondition;
      paramIndex = params.length + 1;
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    // Total de registros
    const countResult = await query(
      `SELECT COUNT(*) as total FROM "${schema}".customers c ${whereClause}`,
      params
    );
    const total = parseInt(countResult.rows[0].total);

    // Subconsultas según el tipo de facturación
    let ordersSubquery = '';
    let spentSubquery = '';
    
    if (useEinvoicing) {
      // Para facturación electrónica: usar customer_ruc (document_number del cliente)
      ordersSubquery = `COALESCE(
        (SELECT COUNT(*) FROM "${schema}".einvoices e 
         ${branchOrdersJoin}
         WHERE e.customer_ruc = c.document_number AND e.status = 'autorizada'
         ${orderBranchCondition ? `AND ${orderBranchCondition}` : ''}),
        0
      ) as total_orders`;
      
      spentSubquery = `COALESCE(
        (SELECT SUM(e.total) FROM "${schema}".einvoices e 
         ${branchOrdersJoin}
         WHERE e.customer_ruc = c.document_number AND e.status = 'autorizada'
         ${spentBranchCondition ? `AND ${spentBranchCondition}` : ''}),
        0
      ) as total_spent`;
    } else {
      // Para POS: usar customer_id
      ordersSubquery = `COALESCE(
        (SELECT COUNT(*) FROM "${schema}".pos_orders o 
         WHERE o.customer_id = c.id AND o.status = 'paid'
         ${orderBranchCondition ? `AND ${orderBranchCondition}` : ''}),
        0
      ) as total_orders`;
      
      spentSubquery = `COALESCE(
        (SELECT SUM(o.total) FROM "${schema}".pos_orders o 
         WHERE o.customer_id = c.id AND o.status = 'paid'
         ${spentBranchCondition ? `AND ${spentBranchCondition}` : ''}),
        0
      ) as total_spent`;
    }

    const result = await query(
      `SELECT 
         c.id, 
         c.name, 
         c.email, 
         c.phone, 
         c.document_type, 
         c.document_number,
         c.address, 
         c.notes, 
         c.is_active, 
         c.created_at, 
         c.updated_at,
         ${ordersSubquery},
         ${spentSubquery}
       FROM "${schema}".customers c
       ${whereClause}
       ORDER BY c.name ASC
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      [...params, parseInt(limit), offset]
    );

    res.json({
      success: true,
      data: result.rows,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit))
      },
      metadata: {
        invoiceSource: useEinvoicing ? 'einvoicing' : 'pos',
        einvoicingConfigured: useEinvoicing
      }
    });
  } catch (err) {
    console.error('Error al listar clientes:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/customers/stats
 * Estadísticas de clientes
 */
router.get('/stats', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const useEinvoicing = await hasEinvoicing(schema);
    const branchScope = req.query.branch_id === undefined
      ? null
      : await resolveBranchScope(schema, req.user, req.query.branch_id);
    const branchParams = [];
    let customerBranchCondition = '';
    let orderBranchCondition = '';
    let branchOrdersJoin = '';

    if (branchScope) {
      orderBranchCondition = branchCondition('o', branchScope, branchParams);
      if (orderBranchCondition) {
        branchOrdersJoin = useEinvoicing
          ? `JOIN "${schema}".pos_orders o ON o.id = e.order_id`
          : '';
        const transactionCustomer = useEinvoicing
          ? 'e.customer_ruc = c.document_number'
          : 'o.customer_id = c.id';
        customerBranchCondition = `WHERE EXISTS (
          SELECT 1
          FROM "${schema}".${useEinvoicing ? 'einvoices e' : 'pos_orders o'}
          ${useEinvoicing ? branchOrdersJoin : ''}
          WHERE ${transactionCustomer}
            AND ${useEinvoicing ? "e.status = 'autorizada'" : "o.status = 'paid'"}
            AND ${orderBranchCondition}
        )`;
      }
    }

    let customersWithOrdersSubquery = '';
    
    if (useEinvoicing) {
      // Usar customer_ruc para contar clientes únicos con facturas
      customersWithOrdersSubquery = `(
        SELECT COUNT(DISTINCT c.id) 
        FROM "${schema}".customers c
        INNER JOIN "${schema}".einvoices e ON e.customer_ruc = c.document_number
        ${branchOrdersJoin}
        WHERE e.status = 'autorizada'
          ${orderBranchCondition ? `AND ${orderBranchCondition}` : ''}
      )`;
    } else {
      customersWithOrdersSubquery = `(
        SELECT COUNT(DISTINCT customer_id) 
        FROM "${schema}".pos_orders o
        WHERE customer_id IS NOT NULL AND status = 'paid'
          ${orderBranchCondition ? `AND ${orderBranchCondition}` : ''}
      )`;
    }

    const result = await query(
      `SELECT
         COUNT(*) as total_customers,
         COUNT(CASE WHEN is_active = true THEN 1 END) as active_customers,
         COUNT(CASE WHEN is_active = false THEN 1 END) as inactive_customers,
         COUNT(CASE WHEN created_at > NOW() - INTERVAL '30 days' THEN 1 END) as new_last_30_days,
         ${customersWithOrdersSubquery} as customers_with_orders
       FROM "${schema}".customers c
       ${customerBranchCondition}`,
      branchParams
    );

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error al obtener estadísticas:', err);
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * GET /api/customers/by-document
 * Busca cliente por número de documento
 */
router.get('/by-document', authMiddleware, async (req, res) => {
  try {
    const { document_number, document_type } = req.query;
    if (typeof document_number !== 'string' || !document_number.trim()) {
      return res.status(400).json({ error: 'document_number requerido' });
    }
    if (document_type !== undefined &&
        (typeof document_type !== 'string' || !document_type.trim())) {
      return res.status(400).json({ error: 'document_type debe ser una cadena válida' });
    }

    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const result = await query(
      `SELECT id, name, email, phone, document_number, document_type, address, notes
       FROM "${schema}".customers
       WHERE TRIM(document_number) = TRIM($1)
         AND ($2::text[] IS NULL OR LOWER(TRIM(document_type)) = ANY($2::text[]))
       LIMIT 1`,
      [document_number.trim(), documentTypeAliases(document_type)]
    );

    return res.json(result.rows[0] || null);
  } catch (err) {
    console.error('Error al buscar por documento:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/customers/cedula
 * Busca cliente por cédula
 */
router.get('/cedula', authMiddleware, async (req, res) => {
  try {
    const { cedula } = req.query;
    if (!cedula) return res.status(400).json({ error: 'cedula es requerida' });

    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const cleanCedula = cedula.trim();
    const result = await query(
      `SELECT id, name, email, phone, document_number
       FROM "${schema}".customers
       WHERE TRIM(document_number) = $1`,
      [cleanCedula]
    );

    if (result.rows.length === 0) return res.json([]);
    res.json(result.rows);
  } catch (err) {
    console.error('Error al buscar por cédula:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/customers/:id
 * Obtiene un cliente específico con su consumo
 */
router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;
    const useEinvoicing = await hasEinvoicing(schema);
    
    let ordersSubquery = '';
    let spentSubquery = '';
    
    if (useEinvoicing) {
      // Usar customer_ruc en lugar de customer_id
      ordersSubquery = `COALESCE(
        (SELECT COUNT(*) FROM "${schema}".einvoices e 
         WHERE e.customer_ruc = c.document_number AND e.status = 'autorizada'), 
        0
      ) as total_orders`;
      
      spentSubquery = `COALESCE(
        (SELECT SUM(e.total) FROM "${schema}".einvoices e 
         WHERE e.customer_ruc = c.document_number AND e.status = 'autorizada'), 
        0
      ) as total_spent`;
    } else {
      ordersSubquery = `COALESCE(
        (SELECT COUNT(*) FROM "${schema}".pos_orders o 
         WHERE o.customer_id = c.id AND o.status = 'paid'), 
        0
      ) as total_orders`;
      
      spentSubquery = `COALESCE(
        (SELECT SUM(o.total) FROM "${schema}".pos_orders o 
         WHERE o.customer_id = c.id AND o.status = 'paid'), 
        0
      ) as total_spent`;
    }

    const result = await query(
      `SELECT 
         c.id, c.name, c.email, c.phone, c.document_type, c.document_number,
         c.address, c.notes, c.is_active, c.created_at, c.updated_at,
         ${ordersSubquery},
         ${spentSubquery}
       FROM "${schema}".customers c
       WHERE c.id = $1`,
      [id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
    }

    res.json({ 
      success: true, 
      data: result.rows[0],
      metadata: {
        invoiceSource: useEinvoicing ? 'einvoicing' : 'pos'
      }
    });
  } catch (err) {
    console.error('Error al obtener cliente:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/customers - Crear cliente
 */
router.post('/', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const name = String(req.body.nombre ?? req.body.name ?? '').trim();
    const documentNumber = String(req.body.cedula ?? req.body.document_number ?? '').trim();
    const email = req.body.email == null ? null : String(req.body.email).trim();
    const phone = req.body.phone == null ? null : String(req.body.phone).trim();
    const rawDocumentType = req.body.tipo_documento ?? req.body.document_type;

    if (!name || !documentNumber) {
      return res.status(400).json({ success: false, error: 'Nombre y número de documento son requeridos' });
    }
    if (documentNumber.length > 50) {
      return res.status(400).json({ success: false, error: 'El número de documento supera el máximo permitido' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: 'Email inválido' });
    }

    const aliases = documentTypeAliases(rawDocumentType);
    const document_type = aliases?.includes('ruc')
      ? 'ruc'
      : aliases?.includes('cedula')
        ? 'cedula'
        : String(rawDocumentType || (documentNumber.length === 13 ? 'ruc' : 'cedula'))
          .trim()
          .toLowerCase();
    const result = await query(
      `INSERT INTO "${schema}".customers
         (name, email, phone, document_number, document_type, address, notes, is_active, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true, NOW())
       ON CONFLICT (document_number) DO NOTHING
       RETURNING id, name, email, phone, document_number, document_type, address, notes, is_active`,
      [
        name,
        email || null,
        phone || null,
        documentNumber,
        document_type,
        req.body.address || null,
        req.body.notes || null
      ]
    );

    let customer = result.rows[0];
    const created = Boolean(customer);
    if (!customer) {
      const existing = await query(
        `SELECT id, name, email, phone, document_number, document_type, address, notes, is_active
         FROM "${schema}".customers
         WHERE TRIM(document_number) = $1
         LIMIT 1`,
        [documentNumber]
      );
      customer = existing.rows[0];
      if (!customer) throw new Error('No se pudo confirmar el cliente después de guardar');
    } else {
      emitToBusiness(req.businessId || req.user?.businessId, 'data_changed', { entity: 'customers', action: 'created' });
    }

    res.status(created ? 201 : 200).json({
      success: true,
      id: customer.id,
      data: customer,
      message: created ? 'Cliente creado exitosamente' : 'Cliente existente'
    });
  } catch (err) {
    console.error('Error al crear cliente:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/customers/:id - Actualizar cliente
 */
router.put('/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;
    const { nombre, cedula, email, phone, tipo_documento, address, notes, is_active } = req.body;

    const existing = await query(
      `SELECT id FROM "${schema}".customers WHERE id = $1`,
      [id]
    );

    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
    }

    if (cedula) {
      const duplicate = await query(
        `SELECT id FROM "${schema}".customers WHERE document_number = $1 AND id != $2`,
        [cedula, id]
      );
      if (duplicate.rows.length > 0) {
        return res.status(400).json({ success: false, error: 'Ya existe otro cliente con este número de documento' });
      }
    }

    const document_type = tipo_documento || (cedula?.length === 13 ? 'ruc' : 'cedula');

    const result = await query(
      `UPDATE "${schema}".customers
       SET name = COALESCE($1, name),
           email = $2,
           phone = $3,
           document_number = COALESCE($4, document_number),
           document_type = COALESCE($5, document_type),
           address = $6,
           notes = $7,
           is_active = COALESCE($8, is_active),
           updated_at = NOW()
       WHERE id = $9
       RETURNING id, name, email, phone, document_number, document_type, address, notes, is_active`,
      [nombre, email || null, phone || null, cedula, document_type, address || null, notes || null, is_active, id]
    );

    emitToBusiness(req.businessId || req.user?.businessId, 'data_changed', { entity: 'customers', action: 'updated' });
    res.json({
      success: true,
      data: result.rows[0],
      message: 'Cliente actualizado exitosamente'
    });
  } catch (err) {
    console.error('Error al actualizar cliente:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/customers/:id - Eliminar o desactivar cliente
 */
router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;
    const { permanent = false } = req.query;

    const existing = await query(
      `SELECT id, document_number FROM "${schema}".customers WHERE id = $1`,
      [id]
    );

    if (existing.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
    }

    const useEinvoicing = await hasEinvoicing(schema);
    let hasTransactions = false;
    
    if (useEinvoicing) {
      // Usar document_number para buscar en einvoices.customer_ruc
      const documentNumber = existing.rows[0].document_number;
      const invoicesCheck = await query(
        `SELECT COUNT(*) as count FROM "${schema}".einvoices WHERE customer_ruc = $1`,
        [documentNumber]
      );
      hasTransactions = parseInt(invoicesCheck.rows[0].count) > 0;
    } else {
      const ordersCheck = await query(
        `SELECT COUNT(*) as count FROM "${schema}".pos_orders WHERE customer_id = $1`,
        [id]
      );
      hasTransactions = parseInt(ordersCheck.rows[0].count) > 0;
    }

    if (permanent === 'true' && !hasTransactions) {
      await query(`DELETE FROM "${schema}".customers WHERE id = $1`, [id]);
      emitToBusiness(req.businessId || req.user?.businessId, 'data_changed', { entity: 'customers', action: 'deleted' });
      res.json({ success: true, message: 'Cliente eliminado permanentemente' });
    } else {
      await query(
        `UPDATE "${schema}".customers SET is_active = false, updated_at = NOW() WHERE id = $1`,
        [id]
      );
      emitToBusiness(req.businessId || req.user?.businessId, 'data_changed', { entity: 'customers', action: 'deleted' });
      res.json({ success: true, message: 'Cliente desactivado exitosamente' });
    }
  } catch (err) {
    console.error('Error al eliminar cliente:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;