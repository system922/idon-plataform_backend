import crypto from 'node:crypto';
import { getClient } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { createReceivableForSale } from './receivableService.js';
import { emitInvoice } from './einvoicingService.js';

const EPSILON = 0.005;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function saleError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function money(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw saleError(`${label} debe ser un monto válido`, 400);
  }
  if (Math.abs(number * 100 - Math.round(number * 100)) > 1e-8) {
    throw saleError(`${label} debe tener máximo dos decimales`, 400);
  }
  return Math.round(number * 100) / 100;
}

function normalizeDiscountApplications(discountsApplied, totalDiscount) {
  if (discountsApplied == null) return [];
  if (!Array.isArray(discountsApplied)) {
    throw saleError('La lista de descuentos aplicados no es válida', 400);
  }

  const applications = discountsApplied.map((entry, index) => {
    const discountId = String(entry?.discount_id || '');
    if (!uuidPattern.test(discountId)) {
      throw saleError(`El descuento ${index + 1} no es válido`, 400);
    }
    return {
      discountId,
      amount: money(entry.amount, `El monto del descuento ${index + 1}`),
    };
  });
  if (new Set(applications.map(entry => entry.discountId)).size !== applications.length) {
    throw saleError('No puedes registrar el mismo descuento más de una vez', 400);
  }
  const applicationsTotal = Math.round(applications.reduce((sum, entry) =>
    sum + entry.amount, 0) * 100) / 100;
  if (Math.abs(applicationsTotal - totalDiscount) > EPSILON) {
    throw saleError('El detalle de descuentos no coincide con el monto total', 400);
  }
  return applications;
}

function positiveQuantity(value) {
  const quantity = Number(value);
  if (!Number.isFinite(quantity) || quantity <= 0 ||
      Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-8) {
    throw saleError('Cada partida debe tener cantidad positiva de hasta tres decimales', 400);
  }
  return quantity;
}

function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw saleError('La venta debe tener al menos una partida', 400);
  }
  return items.map((item, index) => {
    const productId = item.productId || item.product_id;
    if (!productId) throw saleError(`La partida ${index + 1} requiere productId`, 400);
    const quantity = positiveQuantity(item.quantity);
    const unitPrice = money(
      item.unitPrice ?? item.unit_price ?? item.selling_price,
      `El precio de la partida ${index + 1}`
    );
    if (unitPrice <= 0) {
      throw saleError(`El precio de la partida ${index + 1} debe ser mayor que cero`, 400);
    }
    const taxRate = money(item.taxRate ?? item.tax_rate ?? 0, `El IVA de la partida ${index + 1}`);
    const discount = money(item.discount ?? item.discountAmount ?? 0, `El descuento de la partida ${index + 1}`);
    const subtotal = Math.round((quantity * unitPrice - discount) * 100) / 100;
    if (subtotal < 0) throw saleError(`Descuento inválido en la partida ${index + 1}`, 400);
    const providedIvaAmount = item.ivaAmount ?? item.iva_amount;
    if (providedIvaAmount == null) {
      throw saleError(`La partida ${index + 1} requiere el monto de IVA`, 400);
    }
    const ivaAmount = money(providedIvaAmount, `El IVA de la partida ${index + 1}`);
    return {
      productId,
      productName: item.productName || item.product_name || 'Producto',
      code: item.code || '',
      quantity,
      unitPrice,
      taxRate,
      ivaAmount,
      discount,
      lineTotal: Math.round((subtotal + ivaAmount) * 100) / 100
    };
  });
}

function normalizePayments(payments, fallbackPaymentMethod, fallbackAmount, fallbackReference) {
  let normalized = Array.isArray(payments) && payments.length > 0
    ? payments
    : [{
        method: fallbackPaymentMethod || 'cash',
        amount: fallbackAmount,
        reference: fallbackReference
      }];

  normalized = normalized.map((payment, index) => {
    const method = String(payment.method || payment.payment_method || '').trim();
    if (!method) throw saleError(`El pago ${index + 1} requiere método`, 400);
    const amount = money(
      payment.amount ?? payment.paid_amount,
      `El monto del pago ${index + 1}`
    );
    if (amount < 0) throw saleError(`El pago ${index + 1} no puede ser negativo`, 400);
    return {
      method,
      amount,
      reference: payment.reference ?? payment.reference_number ?? null
    };
  }).filter(payment => payment.amount > 0);

  if (normalized.length === 0) {
    throw saleError('La venta requiere al menos un pago válido', 400);
  }

  return normalized;
}

function toInvoiceCustomer(documentNumber, name, email) {
  const document = String(documentNumber || '').trim();
  return {
    name: String(name || '').trim() || 'CONSUMIDOR FINAL',
    ruc: document || '9999999999',
    email: String(email || '').trim() || null,
    tipo_identificacion: document.length === 13
      ? '04'
      : document.length === 10
        ? '05'
        : '07'
  };
}

export async function emitCreditInvoiceForSale({
  schemaName,
  orderId,
  customerDocumentNumber,
  customerName,
  customerEmail,
  items,
  subtotal,
  taxAmount,
  total,
  discountAmount,
  paymentTermDays,
  authenticatedBranchId,
  authenticatedUserId
}) {
  const originalSubtotal = Math.round(items.reduce((sum, item) =>
    sum + item.quantity * item.unitPrice - item.discount, 0) * 100) / 100;
  const itemSubtotals = items.map(item => Math.round(
    (item.quantity * item.unitPrice - item.discount) * 100
  ) / 100);
  let remainingDiscount = discountAmount;
  const lastDiscountableIndex = itemSubtotals.reduce(
    (lastIndex, itemSubtotal, index) => itemSubtotal > 0 ? index : lastIndex,
    -1
  );
  const invoiceItems = items.map((item, index) => {
    const itemSubtotal = itemSubtotals[index];
    const itemDiscount = itemSubtotal <= 0
      ? 0
      : index === lastDiscountableIndex
        ? remainingDiscount
        : Math.min(
          remainingDiscount,
          originalSubtotal > 0
            ? Math.round(discountAmount * (itemSubtotal / originalSubtotal) * 100) / 100
            : 0
        );
    remainingDiscount = Math.round((remainingDiscount - itemDiscount) * 100) / 100;
    return {
      code: item.code || 'PROD',
      description: item.productName || 'Producto',
      qty: item.quantity,
      unit_price: item.unitPrice,
      subtotal: itemSubtotal,
      discount_amount: itemDiscount,
      iva_amount: item.ivaAmount,
      iva_rate_pct: item.taxRate
    };
  });

  return emitInvoice(schemaName, {
    order_id: orderId,
    authenticated_branch_id: authenticatedBranchId,
    authenticated_user_id: authenticatedUserId,
    customer: toInvoiceCustomer(
      customerDocumentNumber,
      customerName,
      customerEmail
    ),
    items: invoiceItems,
    subtotal,
    iva_amount: taxAmount,
    total,
    descuento: discountAmount,
    ...(paymentTermDays ? {
      plazo: paymentTermDays,
      tiempo: 'Dias'
    } : {}),
    forma_pago: '20'
  });
}

function createPayloadHash(payload) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

function normalizeDueDate(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw saleError('La fecha límite debe tener el formato YYYY-MM-DD y ser válida', 400);
  }
  const parsedDate = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== value) {
    throw saleError('La fecha límite debe tener el formato YYYY-MM-DD y ser válida', 400);
  }
  return value;
}

export async function createSale({
  schemaName,
  businessId,
  userId,
  cashSessionId,
  customerId = null,
  customerName = null,
  customerDocumentNumber = null,
  customerEmail = null,
  collaboratorId = null,
  orderType = 'dine_in',
  orderNumber = null,
  items,
  payments,
  paymentMethod = null,
  amountPaid = null,
  referenceNumber = null,
  dueDate = null,
  paymentTermDays = null,
  notes = null,
  discountId = null,
  discountAmount = 0,
  discountsApplied = null,
  idempotencyKey = null,
  deferInvoice = false,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw saleError('Business context required', 400);
  if (!businessId) throw saleError('Business context required', 400);
  const normalizedItems = normalizeItems(items);
  const subtotal = Math.round(normalizedItems.reduce((sum, item) =>
    sum + item.quantity * item.unitPrice - item.discount, 0) * 100) / 100;
  const discount = money(discountAmount, 'El descuento');
  const normalizedDiscounts = normalizeDiscountApplications(discountsApplied, discount);
  if (discount > subtotal + EPSILON) {
    throw saleError('El descuento no puede superar el subtotal', 400);
  }
  let netSubtotal = 0;
  let netTax = 0;
  let remainingDiscount = discount;
  const itemSubtotals = normalizedItems.map(item =>
    Math.round((item.quantity * item.unitPrice - item.discount) * 100) / 100
  );
  const lastDiscountableIndex = itemSubtotals.reduce(
    (lastIndex, itemSubtotal, index) => itemSubtotal > 0 ? index : lastIndex,
    -1
  );
  for (const [index, item] of normalizedItems.entries()) {
    const itemSubtotal = itemSubtotals[index];
    const itemDiscount = itemSubtotal <= 0
      ? 0
      : index === lastDiscountableIndex
        ? remainingDiscount
        : Math.min(
          remainingDiscount,
          subtotal > 0
            ? Math.round(discount * (itemSubtotal / subtotal) * 100) / 100
            : 0
        );
    remainingDiscount = Math.round((remainingDiscount - itemDiscount) * 100) / 100;
    const discountedItemSubtotal = Math.round(Math.max(0, itemSubtotal - itemDiscount) * 100) / 100;
    netSubtotal += discountedItemSubtotal;
    netTax += itemSubtotal > 0
      ? Math.round(item.ivaAmount * (discountedItemSubtotal / itemSubtotal) * 100) / 100
      : 0;
  }
  netSubtotal = Math.round(netSubtotal * 100) / 100;
  netTax = Math.round(netTax * 100) / 100;
  const total = Math.round((netSubtotal + netTax) * 100) / 100;

  let normalizedPayments = normalizePayments(
    payments,
    paymentMethod,
    amountPaid,
    referenceNumber
  );
  const creditMethods = new Set(['credit', 'credito', 'por_cobrar', 'account']);
  const creditPayments = normalizedPayments.filter(payment =>
    creditMethods.has(String(payment.method).toLowerCase()));
  const immediatePayments = normalizedPayments.filter(payment =>
    !creditMethods.has(String(payment.method).toLowerCase()));
  let creditAmount = Math.round(creditPayments.reduce((sum, payment) =>
    sum + payment.amount, 0) * 100) / 100;
  const paidAmount = Math.round(immediatePayments.reduce((sum, payment) =>
    sum + payment.amount, 0) * 100) / 100;
  if (creditPayments.length > 0) {
    if (paidAmount > total + EPSILON) {
      throw saleError('El monto pagado no puede superar el total de la venta', 400);
    }
    creditAmount = Math.round(Math.max(0, total - paidAmount) * 100) / 100;
    normalizedPayments = [
      ...immediatePayments,
      ...(creditAmount > EPSILON
        ? [{ ...creditPayments[0], amount: creditAmount }]
        : [])
    ];
  } else if (Math.abs(paidAmount - total) > EPSILON) {
    throw saleError('La suma de pagos debe ser igual al total de la venta', 400);
  }
  const receivableDueDate = creditAmount > EPSILON
    ? normalizeDueDate(dueDate)
    : null;

  if (creditAmount <= EPSILON && immediatePayments.length === 0) {
    throw saleError('La venta requiere pagos inmediatos o crédito válido', 400);
  }

  normalizedPayments = normalizedPayments.filter(payment =>
    !creditMethods.has(String(payment.method).toLowerCase()));
  const ownedClient = client || await getClient();
  let transactionStarted = false;
  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      transactionStarted = true;
    }

    if (!userId) {
      throw saleError('Authenticated user required', 401);
    }

    if (!cashSessionId) {
      throw saleError('Active cash session required', 409);
    }

    const { rows: cashSessions } = await ownedClient.query(
      `SELECT id, journey_id, branch_id, emission_point_id, opened_at
       FROM ${schema}.cash_register_sessions
       WHERE id = $1
         AND opened_by = $2
         AND status = 'open'
       FOR UPDATE`,
      [cashSessionId, userId]
    );
    if (!cashSessions.length) {
      throw saleError('No hay caja abierta. Debes aperturar caja antes de vender.', 409);
    }
    const activeBranchId = Number(cashSessions[0].branch_id);
    const activeEmissionPointId = Number(cashSessions[0].emission_point_id);
    const activeCashSessionId = String(cashSessions[0].id);
    const activeJourneyId = cashSessions[0].journey_id
      ? String(cashSessions[0].journey_id)
      : null;
    if (!Number.isSafeInteger(activeBranchId) || activeBranchId <= 0) {
      throw saleError('Sucursal válida requerida', 403);
    }
    if (!Number.isSafeInteger(activeEmissionPointId) || activeEmissionPointId <= 0) {
      throw saleError('Punto de emisión válido requerido', 403);
    }

    await ownedClient.query(
      `SELECT ep.id
       FROM ${schema}.emission_points ep
       JOIN ${schema}.branches b ON b.id = ep.branch_id
       WHERE ep.id = $1
         AND ep.branch_id = $2
         AND ep.active = TRUE
         AND b.active = TRUE
       FOR SHARE`,
      [activeEmissionPointId, activeBranchId]
    ).then(result => {
      if (!result.rows.length) {
        throw saleError('Punto de emisión inactivo o ajeno a la sucursal', 403);
      }
    });

    const branch = await ownedClient.query(
      `SELECT id FROM ${schema}.branches
       WHERE id = $1 AND active = TRUE
       FOR SHARE`,
      [activeBranchId]
    );
    if (!branch.rows.length) {
      throw saleError('Sucursal inactiva', 403);
    }

    const payloadHash = createPayloadHash({
      customerId,
      customerName,
      customerDocumentNumber,
      collaboratorId,
      orderType,
      items: normalizedItems,
      payments: normalizedPayments,
      creditAmount,
      dueDate: receivableDueDate,
      discount,
      discounts: normalizedDiscounts,
      notes
    });
    const effectiveKey = idempotencyKey || `sale:auto:${payloadHash}`;

    if (effectiveKey) {
      const prior = await ownedClient.query(
        `SELECT id, order_number, status, notes
         FROM ${schema}.pos_orders
         WHERE notes LIKE $1
         LIMIT 1
         FOR UPDATE`,
        [`POS-01:idempotency:v1:${effectiveKey}:%`]
      );
      if (prior.rows.length) {
        const priorHash = String(prior.rows[0].notes || '').match(
          /^POS-01:idempotency:v1:[^:]+:([a-f0-9]{64})(?:\n|$)/
        )?.[1];
        if (priorHash && priorHash !== payloadHash) {
          throw saleError('La clave de idempotencia ya fue usada con otra venta', 409);
        }
        const result = await ownedClient.query(
          `SELECT o.*,
                  COALESCE(
                    json_agg(json_build_object(
                      'id', oi.id,
                      'product_id', oi.product_id,
                      'product_name', oi.product_name,
                      'quantity', oi.quantity,
                      'unit_price', oi.unit_price,
                      'tax_rate', oi.tax_rate,
                      'iva_amount', oi.iva_amount,
                      'line_total', oi.line_total
                    )) FILTER (WHERE oi.id IS NOT NULL),
                    '[]'::json
                  ) AS items
           FROM ${schema}.pos_orders o
           LEFT JOIN ${schema}.pos_order_items oi ON oi.order_id = o.id
           WHERE o.id = $1
           GROUP BY o.id`,
          [prior.rows[0].id]
        );
        if (transactionStarted) await ownedClient.query('ROLLBACK');
        return {
          idempotent: true,
          order: result.rows[0],
          payments: normalizedPayments,
          creditAmount,
          subtotal: netSubtotal,
          taxAmount: netTax,
          total
        };
      }
    }

    let validatedDiscounts = [];
    if (normalizedDiscounts.length > 0) {
      const { rows: discountRows } = await ownedClient.query(
        `SELECT id, name, type, value, code, stackable, is_active
         FROM ${schema}.pos_discounts
         WHERE id = ANY($1::uuid[])
         FOR SHARE`,
        [normalizedDiscounts.map(entry => entry.discountId)]
      );
      if (discountRows.length !== normalizedDiscounts.length ||
          discountRows.some(row => !row.is_active)) {
        throw saleError('Uno o más descuentos ya no están disponibles', 409);
      }
      if (discountRows.length > 1 && discountRows.some(row => !row.stackable)) {
        throw saleError('Solo se pueden acumular descuentos configurados como acumulables', 400);
      }
      const discountsById = new Map(discountRows.map(row => [String(row.id), row]));
      validatedDiscounts = normalizedDiscounts.map(application => ({
        ...application,
        discount: discountsById.get(application.discountId),
      }));
    }

    if (collaboratorId != null) {
      const collaborator = await ownedClient.query(
        `SELECT id FROM ${schema}.employees
         WHERE id = $1
           AND (status IS NULL OR status NOT IN ('inactive', 'terminated'))
         LIMIT 1
         FOR SHARE`,
        [collaboratorId]
      );
      if (!collaborator.rows.length) {
        throw saleError('Colaborador inválido o inactivo', 400);
      }
    }

    const datePrefix = new Date()
      .toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' })
      .replace(/-/g, '')
      .slice(2);
    let generatedNumber;
    if (orderNumber) {
      generatedNumber = String(orderNumber).trim();
    } else {
      const counter = await ownedClient.query(
        `SELECT ${schema}.get_next_order_number() AS next_number`
      );
      generatedNumber = `${datePrefix}-${String(counter.rows[0].next_number).padStart(3, '0')}`;
    }

    const localStatus = creditAmount > 0 && paidAmount <= EPSILON
      ? 'draft'
      : 'paid';
    const saleContextMarker =
      `POS-01:cash-context:v1:session=${activeCashSessionId}:journey=${activeJourneyId || 'none'}\n`;
    const saleNotes = [
      idempotencyKey
        ? `POS-01:idempotency:v1:${effectiveKey}:${payloadHash}`
        : null,
      saleContextMarker.trim(),
      notes ? String(notes).trim() : null,
    ].filter(Boolean).join('\n');

    const relationColumns = await ownedClient.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'session_id'
         ) AS has_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'journey_id'
         ) AS has_journey,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_payments' AND column_name = 'session_id'
         ) AS has_payment_session`,
      [schemaName]
    );
    const hasOrderSession = relationColumns.rows[0]?.has_session === true;
    const hasOrderJourney = relationColumns.rows[0]?.has_journey === true;
    const hasPaymentSession = relationColumns.rows[0]?.has_payment_session === true;
    const orderValues = [
      generatedNumber,
      orderType,
      localStatus,
      customerId,
      customerName,
      customerDocumentNumber,
      customerEmail,
      collaboratorId,
      activeBranchId,
      activeEmissionPointId,
      netSubtotal,
      netTax,
      total,
      discountId,
      discount,
      saleNotes,
      userId
    ];
    const orderColumns = [
      'order_number', 'order_type', 'status', 'customer_id', 'customer_name',
      'customer_document_number', 'customer_email', 'collaborator_id',
      'branch_id', 'emission_point_id', 'subtotal', 'tax_amount', 'total',
      'discount_id', 'discount_amount', 'printed', 'notes', 'created_by',
    ];
    const orderPlaceholders = [
      '$1', '$2', '$3', '$4', '$5', '$6', '$7', '$8', '$9', '$10',
      '$11', '$12', '$13', '$14', '$15', 'FALSE', '$16', '$17',
    ];
    const orderInsertValues = [...orderValues];
    if (hasOrderSession) {
      orderColumns.push('session_id');
      orderInsertValues.push(activeCashSessionId);
      orderPlaceholders.push(`$${orderInsertValues.length}`);
    }
    if (hasOrderJourney) {
      orderColumns.push('journey_id');
      orderInsertValues.push(activeJourneyId);
      orderPlaceholders.push(`$${orderInsertValues.length}`);
    }
    const orderInsert = await ownedClient.query(
      `INSERT INTO ${schema}.pos_orders
         (${orderColumns.join(', ')})
       VALUES (${orderPlaceholders.join(', ')})
       RETURNING *`,
      orderInsertValues
    );
    const order = orderInsert.rows[0];

    for (const application of validatedDiscounts) {
      const appliedDiscount = application.discount;
      await ownedClient.query(
        `INSERT INTO ${schema}.pos_order_discounts
           (order_id, discount_id, discount_name, discount_type, discount_value,
            amount, original_subtotal, final_subtotal, coupon_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          order.id,
          appliedDiscount.id,
          appliedDiscount.name,
          appliedDiscount.type,
          appliedDiscount.value,
          application.amount,
          subtotal,
          netSubtotal,
          appliedDiscount.type === 'coupon' ? appliedDiscount.code : null,
        ]
      );
    }

    if (collaboratorId != null) {
      await ownedClient.query(
        `INSERT INTO ${schema}.order_collaborators (order_id, collaborator_id)
         VALUES ($1, $2)
         ON CONFLICT (order_id, collaborator_id) DO NOTHING`,
        [order.id, collaboratorId]
      );
    }

    for (const item of normalizedItems) {
      await ownedClient.query(
        `INSERT INTO ${schema}.pos_order_items
           (order_id, product_id, product_name, code, quantity,
            unit_price, tax_rate, iva_amount, line_total, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          order.id,
          item.productId,
          item.productName,
          item.code,
          item.quantity,
          item.unitPrice,
          item.taxRate,
          item.ivaAmount,
          item.lineTotal,
          null
        ]
      );
    }

    for (const payment of normalizedPayments) {
      if (hasPaymentSession) {
        await ownedClient.query(
          `INSERT INTO ${schema}.pos_payments
             (order_id, payment_method, amount, reference_number, session_id, status, paid_at)
           VALUES ($1, $2, $3, $4, $5, 'completed', NOW())`,
          [order.id, payment.method, payment.amount, payment.reference, activeCashSessionId]
        );
      } else {
        await ownedClient.query(
          `INSERT INTO ${schema}.pos_payments
             (order_id, payment_method, amount, reference_number, status, paid_at)
           VALUES ($1, $2, $3, $4, 'completed', NOW())`,
          [order.id, payment.method, payment.amount, payment.reference]
        );
      }
    }

    let receivable = null;
    if (creditAmount > EPSILON) {
      if (!customerId) {
        throw saleError('La venta a crédito requiere customerId', 400);
      }
      receivable = await createReceivableForSale({
        schemaName,
        businessId,
        branchId: activeBranchId,
        emissionPointId: activeEmissionPointId,
        orderId: order.id,
        customerId,
        customerName,
        amount: creditAmount,
        paidAmount: 0,
        dueDate: receivableDueDate,
        sessionId: activeCashSessionId,
        client: ownedClient
      });
    }

    if (transactionStarted) await ownedClient.query('COMMIT');
    let invoice = null;
    let invoiceError = null;
    if (creditAmount > EPSILON && transactionStarted && !deferInvoice) {
      try {
        invoice = await emitCreditInvoiceForSale({
          schemaName,
          orderId: order.id,
          customerDocumentNumber,
          customerName,
          customerEmail,
          items: normalizedItems,
          subtotal: netSubtotal,
          taxAmount: netTax,
          total,
          discountAmount: discount,
          paymentTermDays,
          authenticatedBranchId: activeBranchId,
          authenticatedUserId: userId
        });
      } catch (error) {
        invoiceError = error.message;
      }
    }
    return {
      idempotent: false,
      order,
      subtotal: netSubtotal,
      taxAmount: netTax,
      total,
      payments: normalizedPayments,
      creditAmount,
      receivable,
      invoice,
      invoiceError
    };
  } catch (error) {
    if (transactionStarted) await ownedClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}
