import { query, getClient } from '../config/database.js';
import { getSchemaName } from '../utils/tenantHelper.js';
import {
  sendReceivableCreatedEmail,
  sendReceivablePaymentEmail,
  sendReceivableSettledEmail,
} from '../services/receivableEmailService.js';
import { validatePaymentEntries } from '../services/receivablePaymentUtils.js';
import { invalidateFinancialCaches } from '../utils/financialCache.js';
import {
  registerPayment,
  listPayments,
} from '../services/receivableService.js';
import { emitRealtimeOperation } from '../socket.js';
import {
  appendBranchCondition,
  resolveBranchScope,
} from '../utils/branchScope.js';

async function getRequestedBranchScope(req, schema) {
  if (req.query.branch_id === undefined) return null;
  return resolveBranchScope(schema, req.user, req.query.branch_id);
}

async function getCurrentBranchId(req, schema) {
  const rawBranchId = req.branchId ?? req.user?.branchId;
  const branchId = Number(rawBranchId);
  if (!Number.isSafeInteger(branchId) || branchId <= 0) {
    const error = new Error('Valid branch context required');
    error.status = 400;
    throw error;
  }
  const scope = await resolveBranchScope(schema, req.user, String(branchId));
  return scope.branchId;
}

function appendReceivableBranchCondition(alias, scope, params) {
  if (!scope) return null;
  const condition = appendBranchCondition(alias, scope, params);
  if (!condition) return null;
  if (scope.branchId == null && Array.isArray(scope.branchIds)) {
    return `(${condition} OR ${alias}.branch_id IS NULL)`;
  }
  return condition;
}

async function getBusinessName(schema) {
  const result = await query(
    'SELECT name FROM public.businesses WHERE schema_name=$1',
    [schema]
  );
  return result.rows[0]?.name || 'IDON';
}

// ─────────────────────────────────────────────────────────────
// RECEIVABLES (cuentas por cobrar) desde órdenes (legacy)
// ─────────────────────────────────────────────────────────────
export const getReceivableListLegacy = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const branchScope = await getRequestedBranchScope(req, schema);
    const { page = 1, limit = 20, search = '', status = 'all' } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let whereConditions = [];
    let params = [];
    let paramIndex = 1;

    if (search) {
      whereConditions.push(`(c.name ILIKE $${paramIndex} OR o.order_number ILIKE $${paramIndex})`);
      params.push(`%${search}%`);
      paramIndex++;
    }

    if (status === 'pending') {
      whereConditions.push(`o.status = 'pending'`);
    } else if (status === 'paid') {
      whereConditions.push(`o.status = 'paid'`);
    } else if (status === 'overdue') {
      whereConditions.push(`o.status = 'pending' AND o.created_at < NOW() - INTERVAL '30 days'`);
    }

    const branchCondition = appendReceivableBranchCondition('o', branchScope, params);
    if (branchCondition) {
      whereConditions.push(branchCondition);
      paramIndex = params.length + 1;
    }
    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : '';

    const countResult = await query(`
      SELECT COUNT(*) as total 
      FROM "${schema}".pos_orders o
      LEFT JOIN "${schema}".customers c ON o.customer_id = c.id
      ${whereClause}
    `, params);
    const total = parseInt(countResult.rows[0].total);

    const result = await query(`
      SELECT 
        o.id,
        o.order_number,
        o.created_at as order_date,
        o.total as amount,
        o.status,
        o.notes,
        c.id as customer_id,
        c.name as customer_name,
        c.email as customer_email,
        c.phone as customer_phone,
        c.document_number as customer_document,
        CASE 
          WHEN o.status = 'paid' THEN o.updated_at
          ELSE NULL
        END as paid_date,
        EXTRACT(DAY FROM (NOW() - o.created_at)) as days_overdue,
        CASE 
          WHEN o.status = 'pending' AND o.created_at < NOW() - INTERVAL '30 days' THEN 'overdue'
          WHEN o.status = 'pending' THEN 'pending'
          ELSE 'paid'
        END as receivable_status
      FROM "${schema}".pos_orders o
      LEFT JOIN "${schema}".customers c ON o.customer_id = c.id
      ${whereClause}
      ORDER BY o.created_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `, [...params, parseInt(limit), offset]);

    const summaryParams = [];
    const summaryBranchCondition = appendReceivableBranchCondition('o', branchScope, summaryParams);
    const summary = await query(`
      SELECT 
        COALESCE(SUM(CASE WHEN o.status = 'pending' THEN o.total ELSE 0 END), 0) as total_pending,
        COALESCE(SUM(CASE WHEN o.status = 'pending' AND o.created_at < NOW() - INTERVAL '30 days' THEN o.total ELSE 0 END), 0) as total_overdue,
        COALESCE(SUM(CASE WHEN o.status = 'paid' THEN o.total ELSE 0 END), 0) as total_paid,
        COUNT(CASE WHEN o.status = 'pending' THEN 1 END) as pending_count,
        COUNT(CASE WHEN o.status = 'paid' THEN 1 END) as paid_count
      FROM "${schema}".pos_orders o
      ${summaryBranchCondition ? `WHERE ${summaryBranchCondition}` : ''}
    `, summaryParams);

    res.json({
      success: true,
      data: result.rows,
      summary: summary.rows[0],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (err) {
    console.error('Error al listar cuentas por cobrar:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
};

export const getReceivableDetailLegacy = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;

    const result = await query(`
      SELECT 
        o.id,
        o.order_number,
        o.created_at as order_date,
        o.subtotal,
        o.tax_amount,
        o.total as amount,
        o.status,
        o.notes,
        c.id as customer_id,
        c.name as customer_name,
        c.email as customer_email,
        c.phone as customer_phone,
        c.document_number as customer_document,
        c.address as customer_address,
        (
          SELECT json_agg(json_build_object(
            'id', i.id,
            'product_name', p.name,
            'quantity', i.quantity,
            'unit_price', p.selling_price,
            'subtotal', p.selling_price * i.quantity
          ))
          FROM "${schema}".pos_order_items i
          LEFT JOIN "${schema}".products p ON i.product_id = p.id
          WHERE i.order_id = o.id
        ) as items,
        (
          SELECT json_agg(json_build_object(
            'id', p.id,
            'payment_method', p.payment_method,
            'amount', p.amount,
            'reference_number', p.reference_number,
            'paid_at', p.paid_at
          ))
          FROM "${schema}".pos_payments p
          WHERE p.order_id = o.id
        ) as payments
      FROM "${schema}".pos_orders o
      LEFT JOIN "${schema}".customers c ON o.customer_id = c.id
      WHERE o.id = $1
    `, [id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    }

    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error('Error al obtener detalle:', err);
    res.status(500).json({ success: false, error: err.message });
  }
};

export const registerPaymentLegacy = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });

    const { id } = req.params;
    const { payment_method, amount, reference_number } = req.body;

    if (!payment_method || !amount || amount <= 0) {
      return res.status(400).json({ success: false, error: 'Monto y método de pago requeridos' });
    }

    const key = req.get('Idempotency-Key') ||
      `legacy-order:${id}:${payment_method}:${Number(amount)}:${reference_number || ''}`;
    const result = await registerPayment({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      branchId: req.user?.branchId || req.branchId || null,
      emissionPointId: req.user?.emissionPointId || req.emissionPointId || null,
      userId: req.user?.userId || req.user?.id || null,
      orderId: id,
      amount: Number(amount),
      method: payment_method,
      reference: reference_number || null,
      idempotencyKey: key,
      notes: 'Cobro legacy adaptado a receivableService'
    });
    await invalidateFinancialCaches(req.businessId);
    emitRealtimeOperation({
      businessId: req.businessId || req.user?.businessId,
      branchId: req.user?.branchId || req.branchId || null,
      emissionPointId: req.user?.emissionPointId || req.emissionPointId || null,
      operation: 'payment',
      action: 'created',
      context: { receivableId: result.receivable?.receivableId }
    });
    res.json({
      success: true,
      idempotent: result.idempotent,
      message: 'Pago registrado exitosamente',
      data: result.receivable
    });
  } catch (err) {
    console.error('Error al registrar pago:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────
// NUEVAS TABLAS (accounts_receivable) – usadas por el frontend
// ─────────────────────────────────────────────────────────────

export const listReceivables = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const branchScope = await getRequestedBranchScope(req, schema);
    const { page = 1, limit = 20, search = '', status = 'all' } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let where = [];
    let params = [];
    let idx = 1;

    if (search) {
      where.push(`(r.customer_name ILIKE $${idx} OR r.order_number ILIKE $${idx})`);
      params.push(`%${search}%`);
      idx++;
    }
    if (status === 'pending') where.push(`r.status = 'pending'`);
    else if (status === 'paid') where.push(`r.status = 'paid'`);
    else if (status === 'overdue') where.push(`r.status = 'pending' AND r.due_date < CURRENT_DATE`);

    const branchCondition = appendReceivableBranchCondition('r', branchScope, params);
    if (branchCondition) {
      where.push(branchCondition);
      idx = params.length + 1;
    }
    const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const countRes = await query(`SELECT COUNT(*) AS total FROM "${schema}".accounts_receivable r ${whereClause}`, params);
    const total = parseInt(countRes.rows[0].total);

    const result = await query(`
      SELECT r.*, r.order_number AS invoice_number,
             c.email AS customer_email, c.phone AS customer_phone, c.document_number AS customer_document,
        CASE
          WHEN r.status IN ('pending', 'partial') AND r.due_date < CURRENT_DATE THEN 'overdue'
          ELSE r.status
        END AS receivable_status,
        CASE WHEN r.due_date < CURRENT_DATE AND r.status IN ('pending', 'partial')
          THEN EXTRACT(DAY FROM NOW() - r.due_date)::int ELSE 0 END AS days_overdue
      FROM "${schema}".accounts_receivable r
      LEFT JOIN "${schema}".customers c ON c.id = r.customer_id
      ${whereClause}
      ORDER BY r.created_at DESC
      LIMIT $${idx} OFFSET $${idx + 1}
    `, [...params, parseInt(limit), offset]);

    const summaryParams = [];
    const summaryBranchCondition = appendReceivableBranchCondition(
      'accounts_receivable',
      branchScope,
      summaryParams
    );
    const summary = await query(`
      SELECT
        COALESCE(SUM(CASE WHEN status IN ('pending', 'partial') AND (due_date IS NULL OR due_date >= CURRENT_DATE) THEN balance ELSE 0 END),0) AS total_pending,
        COALESCE(SUM(CASE WHEN status IN ('pending', 'partial') AND due_date < CURRENT_DATE THEN balance ELSE 0 END),0) AS total_overdue,
        COALESCE(SUM(CASE
          WHEN status='paid' THEN amount
          WHEN balance IS NOT NULL THEN GREATEST(0, amount - balance)
          ELSE COALESCE(paid_amount, 0)
        END),0) AS total_paid,
        COUNT(CASE WHEN status IN ('pending', 'partial') AND (due_date IS NULL OR due_date >= CURRENT_DATE) THEN 1 END) AS pending_count,
        COUNT(CASE WHEN status='paid' THEN 1 END) AS paid_count
      FROM "${schema}".accounts_receivable
      ${summaryBranchCondition ? `WHERE ${summaryBranchCondition}` : ''}
    `, summaryParams);

    res.json({
      success: true,
      data: result.rows,
      summary: summary.rows[0],
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit))
      }
    });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
};

export const exportReceivablesCSV = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const branchScope = await getRequestedBranchScope(req, schema);
    const params = [];
    const branchCondition = appendReceivableBranchCondition('r', branchScope, params);
    const result = await query(`
      SELECT r.order_number, r.customer_name, r.amount, r.paid_amount, r.balance,
             r.issue_date, r.due_date, r.status, r.description, r.notes, r.created_at,
             c.email AS customer_email, c.phone AS customer_phone
      FROM "${schema}".accounts_receivable r
      LEFT JOIN "${schema}".customers c ON c.id = r.customer_id
      ${branchCondition ? `WHERE ${branchCondition}` : ''}
      ORDER BY r.created_at DESC
    `, params);

    const headers = ['N° Orden', 'Cliente', 'Email', 'Teléfono', 'Monto', 'Pagado', 'Saldo', 'Emisión', 'Vencimiento', 'Estado', 'Descripción', 'Notas'];
    const rows = result.rows.map(r => [
      r.order_number || '', r.customer_name || '', r.customer_email || '', r.customer_phone || '',
      r.amount, r.paid_amount, r.balance, r.issue_date, r.due_date, r.status, r.description || '', r.notes || ''
    ]);

    const csv = [headers, ...rows].map(row => row.map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="cuentas-por-cobrar.csv"');
    res.send(csv);
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
};

export const createReceivable = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const branchId = await getCurrentBranchId(req, schema);
    // Provisioned accounts_receivable table: do not create it at request time.
    const {
      customer_id,
      customer_name,
      customer_email: providedCustomerEmail,
      customer_document: providedCustomerDocument,
      amount,
      issue_date,
      due_date,
      description,
      notes,
      order_number,
      invoice_number,
    } = req.body;
    const orderNum = order_number || invoice_number || null;
    if (!amount || amount <= 0) return res.status(400).json({ success: false, error: 'Monto requerido' });

    let cName = customer_name;
    let customerEmail = typeof providedCustomerEmail === 'string' ? providedCustomerEmail.trim() : null;
    let customerDocument = providedCustomerDocument || null;
    if (customer_id) {
      const cRes = await query(`SELECT name, email, document_number FROM "${schema}".customers WHERE id=$1`, [customer_id]);
      if (cRes.rows.length) {
        cName = cName || cRes.rows[0].name;
        customerEmail = cRes.rows[0].email?.trim() || customerEmail;
        customerDocument = customerDocument || cRes.rows[0].document_number;
      }
    }

    const result = await query(`
      INSERT INTO "${schema}".accounts_receivable
        (order_number, customer_id, customer_name, amount, paid_amount, balance, issue_date, due_date, status, description, notes, branch_id)
      VALUES ($1,$2,$3,$4,0,$4,$5,$6,'pending',$7,$8,$9)
      RETURNING *
    `, [orderNum, customer_id || null, cName || 'Sin cliente', amount, issue_date || new Date(), due_date || null, description || null, notes || null, branchId]);

    await invalidateFinancialCaches(req.businessId);
    if (customerEmail) {
      try {
        await sendReceivableCreatedEmail({
          to: customerEmail,
          customerName: cName,
          businessName: await getBusinessName(schema),
          accountNumber: result.rows[0].order_number || result.rows[0].id,
          customerDocument,
          amount: result.rows[0].amount,
          paidAmount: result.rows[0].paid_amount,
          pendingBalance: result.rows[0].balance,
          dueDate: result.rows[0].due_date,
          description: result.rows[0].description,
          receivableId: result.rows[0].id,
          receivable: result.rows[0],
        });
      } catch (emailError) {
        console.warn('Cuenta por cobrar creada, pero no se pudo enviar la notificación:', emailError);
      }
    } else {
      console.warn(`Cuenta por cobrar #${result.rows[0].id} creada sin email de cliente; notificación omitida`);
    }

    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
};

export const createReceivableFromOrder = async (req, res) => {
  const client = await getClient();
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const branchId = await getCurrentBranchId(req, schema);
    // Provisioned accounts_receivable table: do not create it at request time.

    const {
      order_id,
      order_number,
      customer_id,
      customer_name,
      customer_document,
      customer_email,
      total_amount,
      paid_amount,
      payment_method,
      reference_number,
      notes,
      due_date
    } = req.body;

    if (!order_id || !order_number || !total_amount || total_amount <= 0) {
      return res.status(400).json({ 
        success: false, 
        error: 'Datos incompletos: order_id, order_number y total_amount son requeridos' 
      });
    }

    const dueDateValue = due_date || null;
    if (dueDateValue) {
      const parsedDueDate = typeof dueDateValue === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(dueDateValue)
        ? new Date(`${dueDateValue}T00:00:00.000Z`)
        : null;
      if (!parsedDueDate || Number.isNaN(parsedDueDate.getTime()) ||
          parsedDueDate.toISOString().slice(0, 10) !== dueDateValue) {
        return res.status(400).json({
          success: false,
          error: 'La fecha límite debe tener el formato YYYY-MM-DD y ser válida'
        });
      }
    }

    // Validar que el cliente no sea CONSUMIDOR FINAL
    if (!customer_id && (!customer_name || customer_name.trim().toUpperCase() === 'CONSUMIDOR FINAL')) {
      return res.status(400).json({
        success: false,
        error: 'No se puede crear cuenta por cobrar para CONSUMIDOR FINAL. Ingrese datos reales del cliente.'
      });
    }

    await client.query('BEGIN');

    const customerResult = customer_id
      ? await client.query(`SELECT name, email, document_number FROM "${schema}".customers WHERE id=$1`, [customer_id])
      : { rows: [] };
    const receivableCustomerName = customerResult.rows[0]?.name || customer_name || 'CLIENTE SIN NOMBRE';
    const fallbackCustomerEmail = typeof customer_email === 'string' ? customer_email.trim() : '';
    const customerEmail = customerResult.rows[0]?.email?.trim() || fallbackCustomerEmail || null;
    const abono = parseFloat(paid_amount) || 0;
    const total = parseFloat(total_amount);
    const saldo = Math.max(0, total - abono);

    const result = await client.query(`
      INSERT INTO "${schema}".accounts_receivable
      (order_number, customer_id, customer_name, amount, paid_amount, balance, issue_date, due_date, status, description, notes, branch_id, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, CURRENT_DATE,
              COALESCE($7::date, (CURRENT_DATE + INTERVAL '30 days')::date),
              $8, $9, $10, $11, NOW(), NOW())
      RETURNING *
    `, [
      order_number,
      customer_id || null,
      receivableCustomerName,
      total,
      abono,
      saldo,
      dueDateValue,
      saldo > 0 ? 'pending' : 'paid',
      `Cuenta por cobrar - Orden #${order_number}`,
      notes || null,
      branchId
    ]);

    const receivable = result.rows[0];

    // Si hay un abono, registrar el pago - SIN la columna notes
    if (abono > 0 && payment_method) {
      await client.query(`
        INSERT INTO "${schema}".pos_payments
        (order_id, payment_method, amount, reference_number, status, paid_at)
        VALUES ($1, $2, $3, $4, 'completed', NOW())
      `, [
        order_id,
        payment_method,
        abono,
        reference_number || null
      ]);
    }

    // Registrar auditoría
    await client.query(`
      INSERT INTO "${schema}".audit_logs 
      (user_id, branch_id, table_name, action, new_values, description, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
    `, [
      req.user?.userId || null,
      req.user?.branchId || null,
      'accounts_receivable',
      'INSERT',
      receivable,
      `Cuenta por cobrar creada - Orden #${order_number} - Total: $${total} - Abono: $${abono} - Saldo: $${saldo}`
    ]);

    await client.query('COMMIT');
    await invalidateFinancialCaches(req.businessId);

    if (customerEmail) {
      try {
        await sendReceivableCreatedEmail({
          to: customerEmail,
          customerName: receivableCustomerName,
          businessName: await getBusinessName(schema),
          accountNumber: receivable.order_number || receivable.id,
          customerDocument: customerResult.rows[0]?.document_number || customer_document || null,
          amount: receivable.amount,
          paidAmount: receivable.paid_amount,
          pendingBalance: receivable.balance,
          dueDate: receivable.due_date,
          description: receivable.description,
          receivableId: receivable.id,
        });
      } catch (emailError) {
        console.warn('Cuenta por cobrar creada desde orden, pero no se pudo enviar la notificación:', emailError);
      }
    } else {
      console.warn(`Cuenta por cobrar #${receivable.id} creada sin email de cliente; notificación omitida`);
    }

    res.status(201).json({
      success: true,
      data: {
        ...receivable,
        abono: abono,
        saldo: saldo,
        tipo: abono > 0 ? 'abono_parcial' : 'credito_total',
        mensaje: abono > 0 
          ? `Abono de $${abono.toFixed(2)} registrado. Saldo pendiente: $${saldo.toFixed(2)}`
          : `Cuenta por cobrar registrada por $${total.toFixed(2)}`
      }
    });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error al crear cuenta por cobrar desde orden:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
};

export const updateReceivable = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    // Provisioned accounts_receivable table: do not create it at request time.
    const { id } = req.params;
    const { customer_id, customer_name, amount, issue_date, due_date, status, description, notes, order_number, invoice_number } = req.body;
    const orderNum = order_number || invoice_number || null;

    const result = await query(`
      UPDATE "${schema}".accounts_receivable
      SET customer_id=$1, customer_name=$2, amount=$3, issue_date=$4, due_date=$5, status=$6,
          description=$7, notes=$8, order_number=$9, updated_at=NOW()
      WHERE id=$10 RETURNING *
    `, [customer_id || null, customer_name || null, amount, issue_date, due_date, status || 'pending', description || null, notes || null, orderNum, id]);

    if (!result.rows.length) return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    await invalidateFinancialCaches(req.businessId);
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  }
};

export const deleteReceivable = async (req, res) => {
  const client = await getClient();
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    // Provisioned accounts_receivable table: do not create it at request time.
    const { id } = req.params;

    await client.query('BEGIN');

    const oldRecord = await client.query(
      `SELECT * FROM "${schema}".accounts_receivable WHERE id = $1`,
      [id]
    );

    if (oldRecord.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    }

    const result = await client.query(
      `DELETE FROM "${schema}".accounts_receivable WHERE id = $1 RETURNING id`,
      [id]
    );

    if (!result.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    }

    // Registrar auditoría - record_id = null
    const oldValues = oldRecord.rows[0];
    await client.query(`
      INSERT INTO "${schema}".audit_logs 
      (user_id, branch_id, table_name, action, old_values, description, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
    `, [
      req.user?.userId || null,
      req.user?.branchId || null,
      'accounts_receivable',
      'DELETE',
      oldValues,
      `Cuenta por cobrar eliminada - Orden #${oldValues.order_number || 'N/A'} - Cliente: ${oldValues.customer_name || 'N/A'} - Monto: $${oldValues.amount || 0}`
    ]);

    await client.query('COMMIT');
    await invalidateFinancialCaches(req.businessId);

    res.json({ 
      success: true, 
      message: 'Cuenta por cobrar eliminada'
    });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Error al eliminar cuenta por cobrar:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
};

export const getReceivablePayments = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    const { id } = req.params;
    const result = await listPayments({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      branchId: req.user?.branchId || req.branchId || null,
      receivableId: Number(id)
    });
    res.json({ success: true, data: result.payments, balance: result.balance });
  } catch (err) {
    console.error('Error al obtener historial de pagos:', err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
};

export const addPaymentToReceivable = async (req, res) => {
  const client = await getClient();
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ error: 'Business context required' });
    // Provisioned accounts_receivable table: do not create it at request time.
    const { id } = req.params;
    const {
      payment_method,
      amount,
      reference_number,
      user_id,
      notes,
      update_order = false,
      payments = [],
    } = req.body;
    const paymentUserId = req.user?.userId || null;
    const paymentAmount = Number(amount);
    const hasPaymentDetails = Array.isArray(payments) && payments.length > 0;

    if (
      (payments !== undefined && !Array.isArray(payments)) ||
      (!payment_method && !hasPaymentDetails) ||
      !Number.isFinite(paymentAmount) ||
      paymentAmount <= 0
    ) {
      return res.status(400).json({ success: false, error: 'Monto y método de pago requeridos' });
    }

    await client.query('BEGIN');
    const recRes = await client.query(`SELECT * FROM "${schema}".accounts_receivable WHERE id=$1 FOR UPDATE`, [id]);
    if (!recRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ success: false, error: 'Cuenta no encontrada' });
    }

    const rec = recRes.rows[0];
    if (rec.status === 'paid') {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: 'Esta cuenta ya está pagada' });
    }

    const currentBalance = Number(rec.balance) || 0;
    if (paymentAmount > currentBalance + 0.001) {
      await client.query('ROLLBACK');
      return res.status(400).json({ success: false, error: 'El pago no puede superar el saldo pendiente' });
    }

    let relatedOrderId = null;
    if (update_order && rec.order_number) {
      const orderResult = await client.query(`
        SELECT id
        FROM "${schema}".pos_orders
        WHERE order_number = $1
        ORDER BY created_at DESC
        LIMIT 1
      `, [rec.order_number]);
      relatedOrderId = orderResult.rows[0]?.id || null;
    }

    let paymentEntries = hasPaymentDetails ? payments : [{
      method: payment_method,
      amount: paymentAmount,
      reference_number,
      notes,
    }];
    if (hasPaymentDetails || (update_order && relatedOrderId)) {
      if (!hasPaymentDetails) {
        paymentEntries = [{ method: payment_method, amount: paymentAmount, reference_number, notes }];
      }
      const validatedEntries = validatePaymentEntries(paymentEntries, paymentAmount);
      if (!validatedEntries) {
        await client.query('ROLLBACK');
        return res.status(400).json({ success: false, error: 'El detalle de pagos no coincide con el monto abonado' });
      }
      paymentEntries = validatedEntries;
    }

    if (update_order && relatedOrderId) {
      for (const payment of paymentEntries) {
        await client.query(`
          INSERT INTO "${schema}".pos_payments
            (order_id, payment_method, amount, reference_number, status, paid_at)
          VALUES ($1, $2, $3, $4, 'completed', NOW())
        `, [
          relatedOrderId,
          payment.method,
          Number(payment.amount),
          payment.reference_number || null,
        ]);
      }
    }

    const paymentResults = [];
    for (let index = 0; index < paymentEntries.length; index++) {
      const payment = paymentEntries[index];
      const result = await registerPayment({
        schemaName: schema,
        businessId: req.businessId || req.user?.businessId,
        branchId: req.user?.branchId || req.branchId || null,
        emissionPointId: req.user?.emissionPointId || req.emissionPointId || null,
        userId: paymentUserId,
        receivableId: Number(id),
        amount: Number(payment.amount),
        method: payment.method || payment_method,
        reference: payment.reference_number || reference_number || null,
        idempotencyKey: req.get('Idempotency-Key')
          ? `${req.get('Idempotency-Key')}:${index + 1}`
          : `legacy-receivable:${id}:${paymentAmount}:${index + 1}`,
        notes: payment.notes || notes || null,
        client
      });
      paymentResults.push(result);
    }

    const reconciled = paymentResults[paymentResults.length - 1]?.receivable;
    const newPaid = Number(reconciled?.paidAmount ?? rec.paid_amount) + 0;
    const newBalance = Number(reconciled?.balance ?? Math.max(0, currentBalance - paymentAmount));
    const newStatus = reconciled?.status ?? (newBalance <= 0 ? 'paid' : 'pending');

    // Guardar valores antiguos para auditoría
    const oldValues = { ...rec };


    if (newStatus === 'paid' && rec.order_number) {
      const { rows: openReceivables } = await client.query(`
        SELECT EXISTS (
          SELECT 1
          FROM "${schema}".accounts_receivable
          WHERE order_number = $1
            AND COALESCE(balance, 0) > 0
        ) AS has_open_receivables
      `, [rec.order_number]);
      if (!openReceivables[0]?.has_open_receivables) {
        if (relatedOrderId) {
          await client.query(`
            UPDATE "${schema}".pos_orders
            SET status = 'paid', updated_at = NOW()
            WHERE id = $1 AND status <> 'paid'
          `, [relatedOrderId]);
        } else {
          await client.query(`
            UPDATE "${schema}".pos_orders
            SET status = 'paid', updated_at = NOW()
            WHERE order_number = $1 AND status <> 'paid'
          `, [rec.order_number]);
        }
        const { rows: waterPosTables } = await client.query(
          `SELECT to_regclass(format('%I.%I', $1, 'water_pos_sales')) IS NOT NULL AS exists`,
          [schema]
        );
        if (waterPosTables[0]?.exists) {
          await client.query(`
            UPDATE "${schema}".water_pos_sales
            SET status = 'paid'
            WHERE order_id IN (
              SELECT id FROM "${schema}".pos_orders WHERE order_number = $1
            )
              AND status <> 'paid'
          `, [rec.order_number]);
        }
      }
    }

    // Obtener el registro actualizado para auditoría
    const updatedRecord = await client.query(
      `SELECT * FROM "${schema}".accounts_receivable WHERE id = $1`,
      [id]
    );
    const customerResult = rec.customer_id
      ? await client.query(`SELECT name, email, document_number FROM "${schema}".customers WHERE id=$1`, [rec.customer_id])
      : { rows: [] };
    const paymentHistory = await client.query(`
      SELECT rp.id, rp.receivable_id, rp.amount, rp.payment_method, rp.reference_number,
             rp.user_id, rp.notes, rp.paid_at, rp.created_at,
             concat_ws(' ', u.first_name, u.last_name) AS registered_by_name
      FROM "${schema}".receivable_payments rp
      LEFT JOIN "${schema}".users u ON u.id=rp.user_id
      WHERE rp.receivable_id=$1
      ORDER BY rp.paid_at DESC, rp.created_at DESC, rp.id DESC
      LIMIT 5
    `, [id]);
    const paymentMethodSummary = [...new Set(
      paymentEntries.map(payment => payment.method || payment_method)
    )].join(', ');

    // Registrar auditoría - record_id = null
    await client.query(`
      INSERT INTO "${schema}".audit_logs 
      (user_id, branch_id, table_name, action, old_values, new_values, description, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
    `, [
      paymentUserId,
      req.user?.branchId || null,
      'accounts_receivable',
      'UPDATE',
      oldValues,
      updatedRecord.rows[0],
      `Pago registrado - Cuenta #${rec.order_number || id} - Monto: $${paymentAmount.toFixed(2)} - Método: ${paymentMethodSummary} - Nuevo saldo: $${newBalance.toFixed(2)}`
    ]);

    await client.query('COMMIT');
    await invalidateFinancialCaches(req.businessId);
    const customerEmail = customerResult.rows[0]?.email?.trim() || null;
    if (customerEmail) {
      try {
        const businessName = await getBusinessName(schema);
        await sendReceivablePaymentEmail({
          to: customerEmail,
          customerName: customerResult.rows[0].name || rec.customer_name,
          businessName,
          receivableId: id,
          accountNumber: rec.order_number || id,
          customerDocument: customerResult.rows[0].document_number,
          totalAmount: updatedRecord.rows[0].amount,
          paymentMethod: paymentMethodSummary,
          referenceNumber: [...new Set(
            paymentEntries.map(payment => payment.reference_number || reference_number).filter(Boolean)
          )].join(', '),
          recentPayments: paymentHistory.rows,
          amountPaid: paymentAmount,
          paidAt: paymentHistory.rows[0]?.paid_at || new Date(),
          pendingBalance: updatedRecord.rows[0].balance,
        });
        if (newBalance <= 0) {
          await sendReceivableSettledEmail({
            to: customerEmail,
            customerName: customerResult.rows[0].name || rec.customer_name,
            businessName,
            receivableId: id,
            totalPaid: updatedRecord.rows[0].paid_amount,
          });
        }
      } catch (emailError) {
        console.warn('Pago registrado, pero no se pudo enviar la notificación:', emailError);
      }
    } else {
      console.warn(`Pago de cuenta por cobrar #${id} registrado sin email de cliente; notificación omitida`);
    }
    res.json({ 
      success: true, 
      message: 'Pago registrado exitosamente',
      data: updatedRecord.rows[0]
    });

  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    client.release();
  }
};

export const addPaymentToReceivableCommon = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    if (!schema) return res.status(400).json({ success: false, error: 'Business context required' });
    const { id } = req.params;
    const {
      payment_method,
      amount,
      reference_number,
      notes,
      payments = [],
    } = req.body;
    const paymentAmount = Number(amount);
    if (
      !Number.isFinite(paymentAmount) ||
      paymentAmount <= 0 ||
      (!payment_method && (!Array.isArray(payments) || payments.length === 0))
    ) {
      return res.status(400).json({ success: false, error: 'Monto y método de pago requeridos' });
    }

    let method = String(payment_method || '').trim();
    let reference = reference_number == null ? null : String(reference_number).trim();
    if (Array.isArray(payments) && payments.length > 0) {
      const entries = validatePaymentEntries(payments, paymentAmount);
      if (!entries) {
        return res.status(400).json({
          success: false,
          error: 'El detalle de pagos no coincide con el monto abonado'
        });
      }
      method = [...new Set(entries.map(entry => entry.method || 'efectivo'))].join(', ');
      reference = [...new Set(entries.map(entry => entry.reference_number).filter(Boolean))]
        .join(', ') || reference;
    }

    const key = req.get('Idempotency-Key') ||
      `receivable:${id}:${paymentAmount}:${method}:${reference || ''}`;
    const result = await registerPayment({
      schemaName: schema,
      businessId: req.businessId || req.user?.businessId,
      branchId: req.user?.branchId || req.branchId || null,
      emissionPointId: req.user?.emissionPointId || req.emissionPointId || null,
      userId: req.user?.userId || req.user?.id || null,
      receivableId: Number(id),
      amount: paymentAmount,
      method,
      reference,
      idempotencyKey: key,
      notes
    });
    await invalidateFinancialCaches(req.businessId);
    emitRealtimeOperation({
      businessId: req.businessId || req.user?.businessId,
      branchId: req.user?.branchId || req.branchId || null,
      emissionPointId: req.user?.emissionPointId || req.emissionPointId || null,
      operation: 'payment',
      action: 'created',
      context: { receivableId: result.receivable?.receivableId }
    });
    return res.json({
      success: true,
      idempotent: result.idempotent,
      message: 'Pago registrado exitosamente',
      data: result.receivable
    });
  } catch (error) {
    console.error(error);
    return res.status(error.status || 500).json({
      success: false,
      error: error.message
    });
  }
};

// ─────────────────────────────────────────────────────────────
// CUSTOMERS (para AccountingReceivablePage)
// ─────────────────────────────────────────────────────────────

export const listAccountingCustomers = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { limit = 200 } = req.query;
    const branchScope = await getRequestedBranchScope(req, schema);
    const params = [];
    let branchCustomerCondition = '';
    if (branchScope) {
      const receivableCondition = appendReceivableBranchCondition('r', branchScope, params);
      const orderCondition = appendReceivableBranchCondition('o', branchScope, params);
      const customerConditions = [];
      if (receivableCondition) {
        customerConditions.push(`EXISTS (
          SELECT 1 FROM "${schema}".accounts_receivable r
          WHERE r.customer_id = customers.id AND ${receivableCondition}
        )`);
      }
      if (orderCondition) {
        customerConditions.push(`EXISTS (
          SELECT 1 FROM "${schema}".pos_orders o
          WHERE o.customer_id = customers.id AND ${orderCondition}
        )`);
      }
      if (customerConditions.length) {
        branchCustomerCondition = `AND (${customerConditions.join(' OR ')})`;
      }
    }
    params.push(parseInt(limit));
    const limitIndex = params.length;
    const result = await query(`
      SELECT customers.id, customers.name, customers.email, customers.phone,
             customers.document_type, customers.document_number, customers.address,
             customers.is_active
      FROM "${schema}".customers customers
      WHERE customers.is_active = true
        ${branchCustomerCondition}
      ORDER BY name
      LIMIT $${limitIndex}
    `, params);
    res.json({ success: true, data: result.rows });
  } catch (err) {
    console.error(err);
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
};

export const createAccountingCustomer = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { name, email, phone, document_type, document_number, address } = req.body;
    if (!name?.trim()) return res.status(400).json({ success: false, error: 'Nombre requerido' });
    if (typeof email !== 'string' || !email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ success: false, error: 'Email válido requerido' });
    }

    const result = await query(`
      INSERT INTO "${schema}".customers (name, email, phone, document_type, document_number, address, is_active)
      VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING *
    `, [name, email.trim(), phone || null, document_type || null, document_number || null, address || null]);

    res.status(201).json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  }
};

export const updateAccountingCustomer = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { id } = req.params;
    const { name, email, phone, document_type, document_number, address } = req.body;

    const result = await query(`
      UPDATE "${schema}".customers
      SET name=$1, email=$2, phone=$3, document_type=$4, document_number=$5, address=$6, updated_at=NOW()
      WHERE id=$7 RETURNING *
    `, [name, email || null, phone || null, document_type || null, document_number || null, address || null, id]);

    if (!result.rows.length) return res.status(404).json({ success: false, error: 'Cliente no encontrado' });
    res.json({ success: true, data: result.rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  }
};

export const deleteAccountingCustomer = async (req, res) => {
  try {
    const schema = await getSchemaName(req);
    const { id } = req.params;
    await query(`UPDATE "${schema}".customers SET is_active=false WHERE id=$1`, [id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: err.message });
  }
};