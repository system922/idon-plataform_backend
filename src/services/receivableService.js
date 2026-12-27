import crypto from 'node:crypto';
import { getClient, query } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { sendReceivableCreatedEmail } from './receivableEmailService.js';
import {
  normalizePaymentMethod,
  registerIncome,
  resolveOptionalBox
} from './cashCentralService.js';

function serviceError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export async function notifyReceivableCreated({ schemaName, receivable, fallbackEmail = null }) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema || !receivable) return false;

  try {
    const [customerResult, businessResult, receivableResult] = await Promise.all([
      receivable.customer_id
        ? query(
          `SELECT name, email, document_number
           FROM ${schema}.customers
           WHERE id = $1
           LIMIT 1`,
          [receivable.customer_id]
        )
        : Promise.resolve({ rows: [] }),
      query(
        'SELECT name FROM public.businesses WHERE schema_name = $1 LIMIT 1',
        [schemaName]
      ),
      receivable.id
        ? query(
          `SELECT *
           FROM ${schema}.accounts_receivable
           WHERE id = $1
           LIMIT 1`,
          [receivable.id]
        )
        : Promise.resolve({ rows: [] })
    ]);
    const customer = customerResult.rows[0] || {};
    const account = receivableResult.rows[0] || receivable;
    const providedEmail = typeof fallbackEmail === 'string'
      ? fallbackEmail.trim()
      : '';
    const customerEmail = customer.email?.trim() || providedEmail || null;
    if (!customerEmail) {
      console.warn(
        `Cuenta por cobrar #${account.id} creada sin email de cliente; notificación omitida`
      );
      return false;
    }

    return await sendReceivableCreatedEmail({
      to: customerEmail,
      customerName: customer.name || account.customer_name,
      businessName: businessResult.rows[0]?.name || 'IDON',
      accountNumber: account.order_number || account.id,
      customerDocument: customer.document_number || null,
      amount: account.amount,
      paidAmount: account.paid_amount,
      pendingBalance: account.balance,
      dueDate: account.due_date,
      description: account.description,
      receivableId: account.id,
      receivable: account
    });
  } catch (error) {
    console.warn(
      `Cuenta por cobrar #${receivable.id} creada, pero no se pudo enviar la notificación:`,
      error
    );
    return false;
  }
}

function toMoney(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw serviceError(`${label} debe ser mayor que cero`, 400);
  }
  if (Math.abs(number * 100 - Math.round(number * 100)) > 1e-8) {
    throw serviceError(`${label} debe tener máximo dos decimales`, 400);
  }
  return Math.round(number * 100) / 100;
}

export function createPaymentPayloadHash({ amount, method, reference, notes }) {
  const payload = JSON.stringify({
    amount: toMoney(amount, 'El monto'),
    method: String(method || '').trim(),
    reference: String(reference || '').trim(),
    notes: String(notes || '').trim()
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

export function parseIdempotencyNote(note) {
  if (typeof note !== 'string') return null;
  const match = /^ct01a:idempotency:v1:([^:]+):([a-f0-9]{64})(?:\n|$)/.exec(note);
  return match ? { key: match[1], payloadHash: match[2] } : null;
}

export function assertIdempotencyPayload(note, key, payloadHash) {
  const parsed = parseIdempotencyNote(note);
  if (!parsed) return { kind: 'none' };
  if (parsed.key !== key) return { kind: 'none' };
  if (parsed.payloadHash !== payloadHash) {
    throw serviceError('La clave de idempotencia ya fue usada con otro cobro', 409);
  }
  return { kind: 'same' };
}

async function postReceivablePaymentToCentral(ownedClient, {
  schemaName,
  receivable,
  payment,
  branchId,
  sessionId,
  userId,
  method,
  reference,
  notes
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (payment.central_movement_id) {
    return {
      cashCentralBoxId: payment.cash_central_box_id || null,
      centralMovementId: payment.central_movement_id
    };
  }
  const paymentBranchId = receivable.branch_id != null
    ? Number(receivable.branch_id)
    : branchId == null ? null : Number(branchId);
  const scope = paymentBranchId == null ? 'business' : 'branch';
  const box = await resolveOptionalBox({
    schemaName,
    scope,
    branchId: paymentBranchId,
    client: ownedClient
  });
  if (!box) {
    await ownedClient.query(
      `UPDATE ${schema}.receivable_payments
       SET cash_central_box_id = NULL,
           central_movement_id = NULL,
           branch_id = $1
       WHERE id = $2`,
      [paymentBranchId, payment.id]
    );
    return { cashCentralBoxId: null, centralMovementId: null };
  }

  if (sessionId) {
    await ownedClient.query(
      `UPDATE ${schema}.receivable_payments
       SET cash_central_box_id = $1,
           central_movement_id = NULL,
           branch_id = $2
       WHERE id = $3`,
      [box.id, paymentBranchId, payment.id]
    );
    return { cashCentralBoxId: box.id, centralMovementId: null };
  }

  const movement = await registerIncome({
    schemaName,
    boxId: box.id,
    branchId: paymentBranchId,
    paymentMethod: method,
    amount: payment.amount,
    movementType: 'receivable_payment',
    sourceType: 'receivable_payment',
    sourceId: String(payment.id),
    receivableId: receivable.id,
    sessionId: sessionId || null,
    userId: userId || null,
    referenceNumber: reference || null,
    notes: notes || null,
    idempotencyKey: `receivable_payment:${payment.id}:${method}`
  }, ownedClient);
  await ownedClient.query(
    `UPDATE ${schema}.receivable_payments
     SET cash_central_box_id = $1,
         central_movement_id = $2,
         branch_id = $3
     WHERE id = $4`,
    [box.id, movement.movementId, paymentBranchId, payment.id]
  );
  return {
    cashCentralBoxId: box.id,
    centralMovementId: movement.movementId
  };
}

export async function getReceivableBalance({
  schemaName,
  businessId,
  branchId = null,
  receivableId = null,
  customerId = null,
  orderId = null,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  const ownedClient = client || await getClient();
  try {
    let row = null;
    if (receivableId != null) {
      const result = await ownedClient.query(
        `SELECT *
         FROM ${schema}.accounts_receivable
         WHERE id = $1
         FOR UPDATE`,
        [receivableId]
      );
      row = result.rows[0] || null;
    } else if (orderId != null) {
      let result = await ownedClient.query(
        `SELECT *
         FROM ${schema}.accounts_receivable
         WHERE source_type = 'pos_order' AND source_id = $1
         LIMIT 1
         FOR UPDATE`,
        [orderId]
      );
      if (!result.rows.length) {
        result = await ownedClient.query(
          `SELECT ar.*
           FROM ${schema}.accounts_receivable ar
           JOIN ${schema}.pos_orders o ON o.order_number = ar.order_number
           WHERE o.id = $1
           LIMIT 1
           FOR UPDATE`,
          [orderId]
        );
      }
      row = result.rows[0] || null;
    } else if (customerId != null) {
      const result = await ownedClient.query(
        `SELECT *
         FROM ${schema}.accounts_receivable
         WHERE customer_id = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [customerId]
      );
      row = result.rows[0] || null;
    }
    if (!row) throw serviceError('Cuenta por cobrar no encontrada', 404);

    if (branchId != null &&
        row.branch_id != null &&
        Number(row.branch_id) !== Number(branchId)) {
      throw serviceError('La cuenta por cobrar pertenece a otra sucursal', 403);
    }

    const payments = await ownedClient.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric AS paid
       FROM ${schema}.receivable_payments
       WHERE receivable_id = $1`,
      [row.id]
    );
    const paid = Number(payments.rows[0]?.paid || 0);
    const credits = await ownedClient.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric AS credited
       FROM ${schema}.credit_note_applications
       WHERE receivable_id = $1 AND status = 'applied'`,
      [row.id]
    );
    const credited = Number(credits.rows[0]?.credited || 0);
    const amount = Number(row.amount || 0);
    const balance = Math.max(0, amount - paid - credited);
    return {
      receivableId: row.id,
      amount,
      paidAmount: paid,
      creditedAmount: credited,
      balance,
      status: balance <= 0.001 ? 'paid' : (paid + credited > 0 ? 'partial' : 'pending'),
      branchId: row.branch_id == null ? null : Number(row.branch_id),
      emissionPointId: row.emission_point_id == null ? null : Number(row.emission_point_id),
      customerId: row.customer_id,
      orderNumber: row.order_number,
      sourceType: row.source_type,
      sourceId: row.source_id
    };
  } finally {
    if (!client) ownedClient.release();
  }
}

async function ensureReceivableForOrder({ ownedClient, schema, schemaName, branchId, emissionPointId, orderId, sessionId = null }) {
  const order = await ownedClient.query(
    `SELECT o.id, o.order_number, o.customer_id, o.customer_name,
            o.total, o.branch_id, o.emission_point_id
     FROM ${schema}.pos_orders o
     WHERE o.id = $1
     FOR UPDATE`,
    [orderId]
  );
  if (!order.rows.length) throw serviceError('Orden no encontrada', 404);
  const row = order.rows[0];
  const orderBranchId = row.branch_id == null ? branchId : Number(row.branch_id);
  const orderEmissionPointId = row.emission_point_id == null
    ? emissionPointId
    : Number(row.emission_point_id);

  if (branchId != null && orderBranchId != null &&
      Number(orderBranchId) !== Number(branchId)) {
    throw serviceError('La cuenta por cobrar pertenece a otra sucursal', 403);
  }
  if (emissionPointId != null && orderEmissionPointId != null &&
      Number(orderEmissionPointId) !== Number(emissionPointId)) {
    throw serviceError('El cobro no pertenece al punto de emisión seleccionado', 403);
  }

  const existing = await ownedClient.query(
    `SELECT *
     FROM ${schema}.accounts_receivable
     WHERE source_type = 'pos_order' AND source_id = $1
     LIMIT 1
     FOR UPDATE`,
    [orderId]
  );
  if (existing.rows.length) {
    if (sessionId) {
      const receivableSessionColumn = await ownedClient.query(
        `SELECT EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1
             AND table_name = 'accounts_receivable'
             AND column_name = 'session_id'
         ) AS has_session`,
        [schemaName]
      );
      if (receivableSessionColumn.rows[0]?.has_session === true) {
        await ownedClient.query(
          `UPDATE ${schema}.accounts_receivable
           SET session_id = COALESCE(session_id, $1), updated_at = NOW()
           WHERE id = $2`,
          [sessionId, existing.rows[0].id]
        );
      }
    }
    return existing.rows[0];
  }

  const amount = toMoney(row.total, 'El saldo de la orden');
  const created = await ownedClient.query(
    `INSERT INTO ${schema}.accounts_receivable
       (order_number, customer_id, customer_name, amount, paid_amount, balance,
        branch_id, emission_point_id, source_type, source_id, status)
     VALUES ($1, $2, $3, $4, 0, $4, $5, $6, 'pos_order', $7, 'pending')
     RETURNING *`,
    [
      row.order_number,
      row.customer_id,
      row.customer_name,
      amount,
      orderBranchId,
      orderEmissionPointId,
      orderId
    ]
  );
  return created.rows[0];
}

export async function createReceivableForSale({
  schemaName,
  businessId,
  branchId,
  emissionPointId,
  orderId,
  customerId,
  customerName,
  amount,
  paidAmount = 0,
  dueDate = null,
  sessionId = null,
  client
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!client) throw serviceError('A dedicated transaction is required', 500);
  const debt = toMoney(amount, 'El monto a crédito');
  if (debt <= 0) return null;
  const initialPaidAmount = Number(paidAmount || 0);
  if (!Number.isFinite(initialPaidAmount) ||
      initialPaidAmount < 0 ||
      initialPaidAmount > debt) {
    throw serviceError('El abono inicial no puede superar el total', 400);
  }
  const balance = Math.round((debt - initialPaidAmount) * 100) / 100;
  const receivableColumns = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'accounts_receivable'
         AND column_name = 'session_id'
     ) AS has_session`,
    [schemaName]
  );
  const hasSessionColumn = receivableColumns.rows[0]?.has_session === true;

  const order = await client.query(
    `SELECT id, order_number, branch_id, emission_point_id
     FROM ${schema}.pos_orders
     WHERE id = $1
     FOR UPDATE`,
    [orderId]
  );
  if (!order.rows.length) throw serviceError('Orden no encontrada', 404);
  const existing = await client.query(
    `SELECT *
     FROM ${schema}.accounts_receivable
     WHERE source_type = 'pos_order' AND source_id = $1
     LIMIT 1
     FOR UPDATE`,
    [orderId]
  );
  if (existing.rows.length) {
    if (hasSessionColumn && sessionId) {
      await client.query(
        `UPDATE ${schema}.accounts_receivable
         SET session_id = COALESCE(session_id, $1), updated_at = NOW()
         WHERE id = $2`,
        [sessionId, existing.rows[0].id]
      );
    }
    return existing.rows[0];
  }

  let inserted;
  if (hasSessionColumn) {
    inserted = await client.query(
      `INSERT INTO ${schema}.accounts_receivable
         (order_number, customer_id, customer_name, amount, paid_amount, balance,
          due_date, branch_id, emission_point_id, session_id, source_type, source_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pos_order', $11, $12)
       RETURNING *`,
      [
        order.rows[0].order_number,
        customerId,
        customerName,
        debt,
        initialPaidAmount,
        balance,
        dueDate,
        branchId,
        emissionPointId,
        sessionId,
        orderId,
        balance <= 0.001 ? 'paid' : 'pending'
      ]
    );
  } else {
    inserted = await client.query(
      `INSERT INTO ${schema}.accounts_receivable
         (order_number, customer_id, customer_name, amount, paid_amount, balance,
          due_date, branch_id, emission_point_id, source_type, source_id, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pos_order', $10, $11)
       RETURNING *`,
      [
        order.rows[0].order_number,
        customerId,
        customerName,
        debt,
        initialPaidAmount,
        balance,
        dueDate,
        branchId,
        emissionPointId,
        orderId,
        balance <= 0.001 ? 'paid' : 'pending'
      ]
    );
  }
  return inserted.rows[0];
}

export async function createReceivable({
  schemaName,
  businessId,
  branchId,
  emissionPointId = null,
  customerId = null,
  customerName = null,
  amount,
  dueDate = null,
  sourceType,
  sourceId,
  orderNumber = null,
  description = null,
  notes = null,
  client
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!businessId) throw serviceError('Business context required', 400);
  if (!client) throw serviceError('A dedicated transaction is required', 500);
  if (!sourceType || !sourceId) throw serviceError('Receivable source is required', 400);
  const debt = toMoney(amount, 'El monto a crédito');
  if (debt <= 0) throw serviceError('El monto a crédito debe ser mayor que cero', 400);

  const existing = await client.query(
    `SELECT *
     FROM ${schema}.accounts_receivable
     WHERE source_type = $1 AND source_id = $2
     LIMIT 1
     FOR UPDATE`,
    [sourceType, sourceId]
  );
  if (existing.rows.length) return existing.rows[0];

  const inserted = await client.query(
    `INSERT INTO ${schema}.accounts_receivable
       (order_number, invoice_number, customer_id, customer_name, amount, paid_amount,
        balance, issue_date, due_date, status, description, notes, branch_id,
        emission_point_id, source_type, source_id)
     VALUES ($1, NULL, $2, $3, $4, 0, $4, CURRENT_DATE, $5,
             'pending', $6, $7, $8, $9, $10, $11)
     RETURNING *`,
    [
      orderNumber,
      customerId,
      customerName,
      debt,
      dueDate,
      description,
      notes,
      branchId,
      emissionPointId,
      sourceType,
      sourceId
    ]
  );
  return inserted.rows[0];
}

export async function registerPayment({
  schemaName,
  businessId,
  branchId,
  emissionPointId = null,
  userId,
  receivableId = null,
  orderId = null,
  amount,
  method,
  reference = null,
  idempotencyKey,
  notes = null,
  sessionId = null,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!businessId) throw serviceError('Business context required', 400);
  if (!idempotencyKey || typeof idempotencyKey !== 'string' ||
      idempotencyKey.trim().length === 0 || idempotencyKey.length > 100) {
    throw serviceError('Idempotency-Key es requerida', 400);
  }
  if (!String(method || '').trim()) throw serviceError('Método de pago requerido', 400);
  const paymentAmount = toMoney(amount, 'El monto');
  const normalizedMethod = normalizePaymentMethod(method);

  const ownedClient = client || await getClient();
  let transactionStarted = false;
  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      transactionStarted = true;
    }

    if (!sessionId && userId && branchId != null && emissionPointId != null) {
      const openSession = await ownedClient.query(
        `SELECT id
         FROM ${schema}.cash_register_sessions
         WHERE branch_id = $1
           AND emission_point_id = $2
           AND opened_by = $3
           AND status = 'open'
         ORDER BY opened_at DESC
         LIMIT 1`,
        [branchId, emissionPointId, userId]
      );
      sessionId = openSession.rows[0]?.id || null;
    }

    let receivable;
    if (receivableId != null) {
      const result = await ownedClient.query(
        `SELECT *
         FROM ${schema}.accounts_receivable
         WHERE id = $1
         FOR UPDATE`,
        [receivableId]
      );
      receivable = result.rows[0] || null;
      if (!receivable) throw serviceError('Cuenta por cobrar no encontrada', 404);
    } else if (orderId != null) {
      receivable = await ensureReceivableForOrder({
        ownedClient,
        schema,
        schemaName,
        branchId,
        emissionPointId,
        orderId,
        sessionId
      });
    } else {
      throw serviceError('Receivable id u order id requerido', 400);
    }

    if (branchId != null &&
        receivable.branch_id != null &&
        Number(receivable.branch_id) !== Number(branchId)) {
      throw serviceError('La cuenta por cobrar pertenece a otra sucursal', 403);
    }
    if (emissionPointId != null &&
        receivable.emission_point_id != null &&
        Number(receivable.emission_point_id) !== Number(emissionPointId)) {
      throw serviceError('El cobro no pertenece al punto de emisión seleccionado', 403);
    }

    const paymentColumns = await ownedClient.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = $1
           AND table_name = 'receivable_payments'
           AND column_name = 'session_id'
       ) AS has_session`,
      [schemaName]
    );
    const hasPaymentSession = paymentColumns.rows[0]?.has_session === true;
    const priorSessionColumn = hasPaymentSession ? ', session_id' : '';
    const prior = await ownedClient.query(
      `SELECT id, amount, payment_method, reference_number, notes, paid_at, created_at,
              cash_central_box_id, central_movement_id, branch_id${priorSessionColumn}
       FROM ${schema}.receivable_payments
       WHERE receivable_id = $1
         AND notes LIKE $2
       ORDER BY created_at DESC
       LIMIT 10
       FOR UPDATE`,
      [receivable.id, `ct01a:idempotency:v1:${idempotencyKey.trim()}:%`]
    );

    const payloadHash = createPaymentPayloadHash({
      amount: paymentAmount,
      method,
      reference,
      notes
    });
    for (const payment of prior.rows) {
      const check = assertIdempotencyPayload(payment.notes, idempotencyKey.trim(), payloadHash);
      if (check.kind === 'same') {
        const central = await postReceivablePaymentToCentral(ownedClient, {
          schemaName,
          receivable,
          payment,
          branchId,
          sessionId: payment.session_id || sessionId,
          userId,
          method: normalizedMethod,
          reference,
          notes
        });
        const balance = await getReceivableBalance({
          schemaName,
          businessId,
          branchId,
          receivableId: receivable.id,
          client: ownedClient
        });
        if (transactionStarted) await ownedClient.query('COMMIT');
        return {
          idempotent: true,
          payment: {
            ...payment,
            cash_central_box_id: central.cashCentralBoxId,
            central_movement_id: central.centralMovementId
          },
          receivable: balance
        };
      }
    }

    const reconciled = await ownedClient.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric AS paid
       FROM ${schema}.receivable_payments
       WHERE receivable_id = $1`,
      [receivable.id]
    );
    const existingPaid = Number(reconciled.rows[0]?.paid || 0);
    const creditedResult = await ownedClient.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric AS credited
       FROM ${schema}.credit_note_applications
       WHERE receivable_id = $1 AND status = 'applied'`,
      [receivable.id]
    );
    const existingCredited = Number(creditedResult.rows[0]?.credited || 0);
    const accountAmount = Number(receivable.amount || 0);
    const balance = Math.max(0, accountAmount - existingPaid - existingCredited);

    if (paymentAmount > balance + 0.001) {
      throw serviceError('El pago no puede superar el saldo pendiente', 400);
    }

    const nextPaid = existingPaid + paymentAmount;
    const nextBalance = Math.max(0, accountAmount - nextPaid - existingCredited);
    const nextStatus = nextBalance <= 0.001 ? 'paid' : 'partial';
    const idempotencyNote =
      `ct01a:idempotency:v1:${idempotencyKey.trim()}:${payloadHash}\n` +
      (notes ? String(notes).trim() : '');

    const paymentBranchId = receivable.branch_id != null
      ? Number(receivable.branch_id)
      : branchId == null ? null : Number(branchId);
    let inserted;
    if (hasPaymentSession) {
      inserted = await ownedClient.query(
        `INSERT INTO ${schema}.receivable_payments
           (receivable_id, amount, payment_method, reference_number, user_id, notes,
            session_id, paid_at, cash_central_box_id, central_movement_id, branch_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NULL, NULL, $8)
         RETURNING *`,
        [
          receivable.id,
          paymentAmount,
          normalizedMethod,
          reference == null ? null : String(reference).trim(),
          userId || null,
          idempotencyNote,
          sessionId,
          paymentBranchId
        ]
      );
    } else {
      inserted = await ownedClient.query(
        `INSERT INTO ${schema}.receivable_payments
           (receivable_id, amount, payment_method, reference_number, user_id, notes,
            paid_at, cash_central_box_id, central_movement_id, branch_id)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NULL, NULL, $7)
         RETURNING *`,
        [
          receivable.id,
          paymentAmount,
          normalizedMethod,
          reference == null ? null : String(reference).trim(),
          userId || null,
          idempotencyNote,
          paymentBranchId
        ]
      );
    }
    const central = await postReceivablePaymentToCentral(ownedClient, {
      schemaName,
      receivable,
      payment: inserted.rows[0],
      branchId,
      sessionId,
      userId,
      method: normalizedMethod,
      reference,
      notes
    });

    const updated = await ownedClient.query(
      `UPDATE ${schema}.accounts_receivable
       SET paid_amount = $1,
           balance = $2,
           status = $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [nextPaid, nextBalance, nextStatus, receivable.id]
    );

    if (transactionStarted) await ownedClient.query('COMMIT');
    return {
      idempotent: false,
      payment: {
        ...inserted.rows[0],
        cash_central_box_id: central.cashCentralBoxId,
        central_movement_id: central.centralMovementId
      },
      receivable: {
        receivableId: receivable.id,
        amount: accountAmount,
        paidAmount: nextPaid,
        balance: nextBalance,
        status: nextStatus,
        branchId: updated.rows[0].branch_id == null ? null : Number(updated.rows[0].branch_id),
        emissionPointId: updated.rows[0].emission_point_id == null
          ? null
          : Number(updated.rows[0].emission_point_id)
      }
    };
  } catch (error) {
    if (transactionStarted) await ownedClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}

export async function reconcileReceivableCredit({
  schemaName,
  receivableId,
  client
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!client) throw serviceError('A dedicated transaction is required', 500);
  if (!Number.isSafeInteger(Number(receivableId)) || Number(receivableId) <= 0) {
    throw serviceError('Receivable id requerido', 400);
  }

  const receivable = await client.query(
    `SELECT *
     FROM ${schema}.accounts_receivable
     WHERE id = $1
     FOR UPDATE`,
    [Number(receivableId)]
  );
  if (!receivable.rows.length) throw serviceError('Cuenta por cobrar no encontrada', 404);

  const payments = await client.query(
    `SELECT COALESCE(SUM(amount), 0)::numeric AS paid
     FROM ${schema}.receivable_payments
     WHERE receivable_id = $1`,
    [Number(receivableId)]
  );
  const credits = await client.query(
    `SELECT COALESCE(SUM(amount), 0)::numeric AS credited
     FROM ${schema}.credit_note_applications
     WHERE receivable_id = $1 AND status = 'applied'`,
    [Number(receivableId)]
  );
  const amount = Number(receivable.rows[0].amount || 0);
  const paid = Number(payments.rows[0]?.paid || 0);
  const credited = Number(credits.rows[0]?.credited || 0);
  const balance = Math.max(0, amount - paid - credited);
  const status = balance <= 0.001
    ? 'paid'
    : (paid + credited > 0 ? 'partial' : 'pending');

  const updated = await client.query(
    `UPDATE ${schema}.accounts_receivable
     SET paid_amount = $1,
         balance = $2,
         status = $3,
         updated_at = NOW()
     WHERE id = $4
     RETURNING *`,
    [paid, balance, status, Number(receivableId)]
  );
  return updated.rows[0];
}

export async function listPayments({
  schemaName,
  businessId,
  branchId = null,
  receivableId,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!receivableId) throw serviceError('Receivable id requerido', 400);
  const ownedClient = client || await getClient();
  try {
    const balance = await getReceivableBalance({
      schemaName,
      businessId,
      branchId,
      receivableId,
      client: ownedClient
    });
    const result = await ownedClient.query(
      `SELECT rp.id, rp.receivable_id, rp.amount, rp.payment_method,
              rp.reference_number, rp.user_id, rp.notes, rp.paid_at, rp.created_at
       FROM ${schema}.receivable_payments rp
       WHERE rp.receivable_id = $1
       ORDER BY rp.paid_at DESC, rp.created_at DESC, rp.id DESC`,
      [receivableId]
    );
    return { balance, payments: result.rows };
  } finally {
    if (!client) ownedClient.release();
  }
}
