import { createHash, createHmac, randomUUID } from 'node:crypto';
import { getClient, query } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { resolveBranchScope } from '../utils/branchScope.js';
import { applyPhysicalReturn } from './creditNoteService.js';

const RETURN_CLASSIFICATIONS = new Set([
  'apto_venta',
  'cuarentena',
  'dañada_no_apta',
  'rechazada',
  'desecho'
]);

function serviceError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseJsonArray(value) {
  const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value;
  return Array.isArray(parsed) ? parsed : [];
}

function parseJsonObject(value) {
  const parsed = typeof value === 'string' ? JSON.parse(value || '{}') : value;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

export function normalizeCreditNoteReturnItems(note) {
  const sourceItems = parseJsonArray(parseJsonObject(note.invoice_snapshot).items);
  return parseJsonArray(note.items).map((item, index) => {
    const parsedSourceIndex = item.source_index == null || item.source_index === ''
      ? index
      : Number(item.source_index);
    const sourceIndex = Number.isSafeInteger(parsedSourceIndex) && parsedSourceIndex >= 0
      ? parsedSourceIndex
      : index;
    const sourceItem = sourceItems[sourceIndex] || {};
    return {
      ...item,
      source_index: sourceIndex,
      product_id: item.product_id || item.productId ||
        sourceItem.product_id || sourceItem.productId || null
    };
  });
}

export async function resolveProductIdByBarcode(client, schemaName, barcode) {
  const schema = quoteTenantSchema(schemaName);
  const normalizedBarcode = String(barcode || '').trim();
  if (!schema) throw serviceError('Business context required', 400);
  if (!normalizedBarcode) throw serviceError('Ingrese el código de barras del producto', 400);

  const { rows } = await client.query(
    `SELECT id
     FROM ${schema}.products
     WHERE barcode = $1 AND is_active = TRUE
     LIMIT 2`,
    [normalizedBarcode]
  );
  if (!rows.length) {
    throw serviceError(`No existe un producto activo con el código de barras "${normalizedBarcode}"`, 409);
  }
  if (rows.length > 1) {
    throw serviceError(`El código de barras "${normalizedBarcode}" está asociado a varios productos`, 409);
  }
  return rows[0].id;
}

function normalizeDocument(value) {
  return String(value || '').replace(/\D/g, '');
}

function normalizeVoucherCode(value) {
  return String(value || '').trim().replace(/[\s-]/g, '').toUpperCase();
}

function voucherSecret() {
  const secret = process.env.CUSTOMER_CREDIT_VOUCHER_SECRET;
  if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
    throw serviceError(
      'CUSTOMER_CREDIT_VOUCHER_SECRET debe configurarse con al menos 32 bytes',
      503
    );
  }
  return secret;
}

export function generateCustomerCreditVoucherCode(voucherId, secret = voucherSecret(), version = 0) {
  const codeVersion = Number(version);
  if (!Number.isSafeInteger(codeVersion) || codeVersion < 0) {
    throw serviceError('Versión de código de voucher inválida', 400);
  }
  const message = codeVersion === 0
    ? `customer-credit-voucher:${voucherId}`
    : `customer-credit-voucher:${voucherId}:${codeVersion}`;
  const digest = createHmac('sha256', secret)
    .update(message)
    .digest('hex');
  const codeSpace = 36n ** 6n;
  return (BigInt(`0x${digest}`) % codeSpace)
    .toString(36)
    .toUpperCase()
    .padStart(6, '0');
}

function generateLegacyCustomerCreditVoucherCode(voucherId, secret = voucherSecret()) {
  return createHmac('sha256', secret)
    .update(`customer-credit-voucher:${voucherId}`)
    .digest('hex')
    .slice(0, 32)
    .toUpperCase();
}

export function hashCustomerCreditVoucherCode(code) {
  const normalized = normalizeVoucherCode(code);
  if (!/^(?:[A-Z0-9]{6}|[A-F0-9]{32})$/.test(normalized)) {
    throw serviceError('Código de voucher inválido', 400);
  }
  return createHash('sha256').update(normalized).digest('hex');
}

export function calculateVoucherSaleRemainder(saleTotal, voucherAmount) {
  const total = Number(saleTotal);
  const voucher = Number(voucherAmount);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(voucher) || voucher <= 0) {
    throw serviceError('El total de venta y el voucher deben ser mayores que cero', 400);
  }
  if (voucher > total + 0.001) {
    throw serviceError('El valor del voucher supera el total de la venta', 409);
  }
  return roundMoney(total - voucher);
}

function normalizeReturnRequest({ items, reason, warehouseId }) {
  const parsedWarehouseId = Number(warehouseId);
  const normalizedReason = String(reason || '').trim();
  if (!Number.isSafeInteger(parsedWarehouseId) || parsedWarehouseId <= 0) {
    throw serviceError('Seleccione una bodega válida', 400);
  }
  if (!normalizedReason || normalizedReason.length > 500) {
    throw serviceError('El motivo de devolución es obligatorio y no debe superar 500 caracteres', 400);
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw serviceError('Seleccione al menos un producto para devolver', 400);
  }

  const normalizedItems = items.map(item => {
    const itemIndex = Number(item?.credit_note_item_index);
    const quantity = Number(item?.quantity);
    const classification = String(item?.classification || '');
    if (!Number.isSafeInteger(itemIndex) || itemIndex < 0) {
      throw serviceError('Detalle de nota de crédito inválido', 400);
    }
    if (!Number.isFinite(quantity) || quantity <= 0 ||
        Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-8) {
      throw serviceError('La cantidad devuelta debe ser positiva y tener hasta 3 decimales', 400);
    }
    if (!RETURN_CLASSIFICATIONS.has(classification)) {
      throw serviceError('Clasificación de devolución física inválida', 400);
    }
    const productBarcode = String(item?.product_barcode || '').trim();
    if (productBarcode.length > 100) {
      throw serviceError('El código de barras no debe superar 100 caracteres', 400);
    }
    return {
      credit_note_item_index: itemIndex,
      quantity: Math.round(quantity * 1000) / 1000,
      classification,
      product_barcode: productBarcode || null
    };
  }).sort((left, right) => left.credit_note_item_index - right.credit_note_item_index);

  if (new Set(normalizedItems.map(item => item.credit_note_item_index)).size !== normalizedItems.length) {
    throw serviceError('No repita productos en el detalle de devolución', 400);
  }

  return {
    warehouseId: parsedWarehouseId,
    reason: normalizedReason,
    items: normalizedItems
  };
}

function requestHash(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function getCreditedLineTotal(item) {
  const subtotal = Number(item?.subtotal);
  const discount = Number(item?.discount_amount || 0);
  const iva = Number(item?.iva_amount || 0);
  const quantity = Number(item?.quantity);
  if (![subtotal, discount, iva, quantity].every(Number.isFinite) ||
      quantity <= 0 || subtotal < 0 || discount < 0 || iva < 0 || discount > subtotal) {
    throw serviceError('El detalle fiscal de la NC no es válido', 409);
  }
  return roundMoney(subtotal - discount + iva);
}

function returnResponse(returnRow, voucherRow, idempotent = false) {
  const codeVersion = Number(voucherRow.code_version || 0);
  const newCode = generateCustomerCreditVoucherCode(voucherRow.id, voucherSecret(), codeVersion);
  const legacyCode = codeVersion === 0
    ? generateLegacyCustomerCreditVoucherCode(voucherRow.id)
    : null;
  const code = hashCustomerCreditVoucherCode(newCode) === voucherRow.code_hash
    ? newCode
    : legacyCode && hashCustomerCreditVoucherCode(legacyCode) === voucherRow.code_hash
      ? legacyCode
      : null;
  if (!code) {
    throw serviceError(
      'No se puede recuperar el voucher: CUSTOMER_CREDIT_VOUCHER_SECRET cambió desde su emisión',
      503
    );
  }
  return {
    idempotent,
    return: {
      id: returnRow.id,
      credit_note_id: returnRow.credit_note_id,
      invoice_id: returnRow.invoice_id,
      total: Number(returnRow.total),
      status: returnRow.status
    },
    voucher: {
      id: voucherRow.id,
      code,
      amount: Number(voucherRow.amount),
      status: voucherRow.status
    }
  };
}

export function formatCreditNoteReturnHistoryEntry(row) {
  const result = returnResponse(
    {
      id: row.return_id,
      credit_note_id: row.credit_note_id,
      invoice_id: row.invoice_id,
      total: row.return_total,
      status: row.return_status
    },
    {
      id: row.voucher_id,
      amount: row.voucher_amount,
      status: row.voucher_status,
      code_hash: row.code_hash,
      code_version: row.code_version
    }
  );
  return {
    ...result,
    reason: row.reason,
    created_at: row.created_at,
    customer: {
      name: row.customer_name,
      document_number: row.customer_document_number
    },
    credit_note: {
      number: row.credit_note_number,
      invoice_number: row.invoice_number
    },
    warehouse: {
      id: row.warehouse_id,
      name: row.warehouse_name
    },
    items: parseJsonArray(row.items)
  };
}

export async function getCreditNoteReturnContext({
  schemaName,
  creditNoteId,
  user
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  const { rows } = await query(
    `SELECT cn.id, cn.invoice_id, cn.reference_invoice, cn.credit_note_number,
            cn.reason, cn.items, cn.status, cn.customer_name, cn.customer_ruc,
            cn.customer_email, cn.invoice_snapshot, ei.branch_id,
            ei.invoice_number, ei.customer_id AS invoice_customer_id,
            ei.customer_name AS invoice_customer_name,
            ei.customer_ruc AS invoice_customer_ruc
     FROM ${schema}.credit_notes cn
     JOIN ${schema}.einvoices ei ON ei.id = cn.invoice_id
     WHERE cn.id = $1`,
    [creditNoteId]
  );
  if (!rows.length) throw serviceError('Nota de crédito no encontrada', 404);
  const note = rows[0];
  if (note.status !== 'autorizada') {
    throw serviceError('Solo se puede devolver una nota de crédito autorizada por el SRI', 409);
  }

  const noteBranchId = Number(note.branch_id);
  if (!Number.isSafeInteger(noteBranchId) || noteBranchId <= 0) {
    throw serviceError('La factura original no tiene una sucursal válida para registrar la devolución', 409);
  }
  await resolveBranchScope(schemaName, user, noteBranchId);
  const branchValues = [noteBranchId];
  const branchCondition = `AND w.branch_id = $1`;
  const warehouses = await query(
    `SELECT w.id, w.name, w.branch_id
     FROM ${schema}.warehouses w
     WHERE w.active = TRUE
       AND w.type IN ('SUCURSAL', 'ADICIONAL')
       AND w.branch_id IS NOT NULL
       ${branchCondition}
     ORDER BY w.branch_id, w.name`,
    branchValues
  );

  const { rows: returnedRows } = await query(
    `SELECT ri.credit_note_item_index,
            COALESCE(SUM(ri.quantity), 0) AS returned_quantity,
            COALESCE(SUM(ri.credit_amount), 0) AS returned_amount
     FROM ${schema}.customer_return_items ri
     JOIN ${schema}.customer_returns r ON r.id = ri.customer_return_id
     WHERE r.credit_note_id = $1 AND r.status = 'completed'
     GROUP BY ri.credit_note_item_index`,
    [creditNoteId]
  );
  const { rows: returnHistoryRows } = await query(
    `SELECT r.id AS return_id, r.credit_note_id, r.invoice_id, r.total AS return_total,
            r.status AS return_status, r.reason, r.created_at, r.warehouse_id,
            r.customer_name, r.customer_document_number,
            cn.credit_note_number, ei.invoice_number,
            w.name AS warehouse_name, v.id AS voucher_id, v.amount AS voucher_amount,
            v.status AS voucher_status, v.code_hash, v.code_version,
            COALESCE(
              json_agg(json_build_object(
                'credit_note_item_index', ri.credit_note_item_index,
                'description', ri.description,
                'quantity', ri.quantity,
                'classification', ri.classification,
                'credit_amount', ri.credit_amount
              ) ORDER BY ri.created_at)
              FILTER (WHERE ri.id IS NOT NULL),
              '[]'::json
            ) AS items
     FROM ${schema}.customer_returns r
     JOIN ${schema}.customer_credit_vouchers v ON v.customer_return_id = r.id
     JOIN ${schema}.warehouses w ON w.id = r.warehouse_id
     JOIN ${schema}.credit_notes cn ON cn.id = r.credit_note_id
     JOIN ${schema}.einvoices ei ON ei.id = r.invoice_id
     LEFT JOIN ${schema}.customer_return_items ri ON ri.customer_return_id = r.id
     WHERE r.credit_note_id = $1 AND r.status = 'completed'
     GROUP BY r.id, w.name, v.id, cn.credit_note_number, ei.invoice_number
     ORDER BY r.created_at DESC`,
    [creditNoteId]
  );
  const returnedByIndex = new Map(returnedRows.map(row => [
    Number(row.credit_note_item_index),
    {
      quantity: Number(row.returned_quantity),
      amount: Number(row.returned_amount)
    }
  ]));
  const items = normalizeCreditNoteReturnItems(note).map((item, index) => {
    const returned = returnedByIndex.get(index) || { quantity: 0, amount: 0 };
    const quantity = Number(item.quantity ?? item.qty);
    return {
      credit_note_item_index: index,
      source_index: Number(item.source_index ?? index),
      product_id: item.product_id,
      code: item.code || item.product_code || null,
      description: item.description || item.name || 'Producto',
      quantity_credited: quantity,
      quantity_returned: returned.quantity,
      quantity_available: Math.max(0, Math.round((quantity - returned.quantity) * 1000) / 1000),
      amount_credited: getCreditedLineTotal(item),
      amount_returned: roundMoney(returned.amount)
    };
  });

  return {
    credit_note: {
      id: note.id,
      status: note.status,
      credit_note_number: note.credit_note_number,
      invoice_id: note.invoice_id,
      invoice_number: note.invoice_number || note.reference_invoice,
      reason: note.reason
    },
    customer: {
      id: note.invoice_customer_id || note.invoice_snapshot?.customerId || null,
      name: note.customer_name || note.invoice_customer_name,
      document_number: note.customer_ruc || note.invoice_customer_ruc,
      email: note.customer_email
    },
    items,
    returns: returnHistoryRows.map(formatCreditNoteReturnHistoryEntry),
    warehouses: warehouses.rows
  };
}

export async function listCreditNoteReturns({ schemaName, user }) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  const branchScope = await resolveBranchScope(schemaName, user, null);
  const branchCondition = Array.isArray(branchScope.branchIds)
    ? 'AND r.branch_id = ANY($1::integer[])'
    : '';
  const params = Array.isArray(branchScope.branchIds) ? [branchScope.branchIds] : [];
  const { rows } = await query(
    `SELECT r.id AS return_id, r.credit_note_id, r.invoice_id, r.total AS return_total,
            r.status AS return_status, r.reason, r.created_at, r.warehouse_id,
            r.customer_name, r.customer_document_number,
            cn.credit_note_number, ei.invoice_number,
            w.name AS warehouse_name, v.id AS voucher_id, v.amount AS voucher_amount,
            v.status AS voucher_status, v.code_hash, v.code_version,
            COALESCE(
              json_agg(json_build_object(
                'credit_note_item_index', ri.credit_note_item_index,
                'description', ri.description,
                'quantity', ri.quantity,
                'classification', ri.classification,
                'credit_amount', ri.credit_amount
              ) ORDER BY ri.created_at)
              FILTER (WHERE ri.id IS NOT NULL),
              '[]'::json
            ) AS items
     FROM ${schema}.customer_returns r
     JOIN ${schema}.customer_credit_vouchers v ON v.customer_return_id = r.id
     JOIN ${schema}.warehouses w ON w.id = r.warehouse_id
     JOIN ${schema}.credit_notes cn ON cn.id = r.credit_note_id
     JOIN ${schema}.einvoices ei ON ei.id = r.invoice_id
     LEFT JOIN ${schema}.customer_return_items ri ON ri.customer_return_id = r.id
     WHERE r.status = 'completed'
       ${branchCondition}
     GROUP BY r.id, w.name, v.id, cn.credit_note_number, ei.invoice_number
     ORDER BY r.created_at DESC`,
    params
  );
  return rows.map(formatCreditNoteReturnHistoryEntry);
}

export async function createCreditNoteReturn({
  schemaName,
  creditNoteId,
  warehouseId,
  reason,
  items,
  idempotencyKey,
  user,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!idempotencyKey || String(idempotencyKey).length > 100) {
    throw serviceError('Idempotency-Key es requerida', 400);
  }
  const normalized = normalizeReturnRequest({ warehouseId, reason, items });
  const payloadHash = requestHash({
    creditNoteId: Number(creditNoteId),
    ...normalized
  });
  const ownedClient = client || await getClient();
  let started = false;

  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      started = true;
    }
    const { rows: notes } = await ownedClient.query(
      `SELECT cn.*, ei.branch_id, ei.customer_id AS invoice_customer_id,
              ei.customer_ruc AS invoice_customer_ruc,
              ei.customer_name AS invoice_customer_name
       FROM ${schema}.credit_notes cn
       JOIN ${schema}.einvoices ei ON ei.id = cn.invoice_id
       WHERE cn.id = $1
       FOR UPDATE OF cn`,
      [creditNoteId]
    );
    if (!notes.length) throw serviceError('Nota de crédito no encontrada', 404);
    const note = notes[0];
    if (note.status !== 'autorizada') {
      throw serviceError('Solo se puede devolver una nota de crédito autorizada por el SRI', 409);
    }
    const noteBranchId = Number(note.branch_id);
    if (!Number.isSafeInteger(noteBranchId) || noteBranchId <= 0) {
      throw serviceError('La factura original no tiene una sucursal válida para registrar la devolución', 409);
    }

    const { rows: priorReturns } = await ownedClient.query(
      `SELECT * FROM ${schema}.customer_returns
       WHERE idempotency_key = $1
       FOR UPDATE`,
      [String(idempotencyKey)]
    );
    if (priorReturns.length) {
      const priorReturn = priorReturns[0];
      if (Number(priorReturn.credit_note_id) !== Number(creditNoteId) ||
          priorReturn.request_hash !== payloadHash) {
        throw serviceError('La clave de idempotencia ya fue usada para otra devolución', 409);
      }
      const { rows: priorVouchers } = await ownedClient.query(
        `SELECT * FROM ${schema}.customer_credit_vouchers
         WHERE customer_return_id = $1`,
        [priorReturn.id]
      );
      if (!priorVouchers.length) throw serviceError('El voucher de la devolución no existe', 409);
      const response = returnResponse(priorReturn, priorVouchers[0], true);
      if (started) await ownedClient.query('COMMIT');
      return response;
    }

    const documentNumber = normalizeDocument(note.customer_ruc || note.invoice_customer_ruc);
    if (!documentNumber || ['9999999999', '9999999999999', '9999999999998'].includes(documentNumber)) {
      throw serviceError('La nota de crédito no tiene un cliente identificable para emitir el voucher', 409);
    }
    const customerId = note.invoice_customer_id ||
      (await ownedClient.query(
        `SELECT id FROM ${schema}.customers WHERE document_number = $1 LIMIT 1`,
        [documentNumber]
      )).rows[0]?.id ||
      null;

    const { rows: warehouseRows } = await ownedClient.query(
      `SELECT id, branch_id, type
       FROM ${schema}.warehouses
       WHERE id = $1 AND active = TRUE
         AND type IN ('SUCURSAL', 'ADICIONAL')
         AND branch_id IS NOT NULL
       FOR SHARE`,
      [normalized.warehouseId]
    );
    if (!warehouseRows.length) throw serviceError('La bodega no existe o no está disponible', 404);
    const warehouse = warehouseRows[0];
    if (Number(warehouse.branch_id) !== noteBranchId) {
      throw serviceError('La bodega debe pertenecer a la sucursal de la factura original', 409);
    }
    const branchScope = await resolveBranchScope(
      schemaName,
      user,
      noteBranchId,
      ownedClient.query.bind(ownedClient)
    );

    const noteItems = normalizeCreditNoteReturnItems(note);
    const { rows: returnedRows } = await ownedClient.query(
      `SELECT ri.credit_note_item_index,
              COALESCE(SUM(ri.quantity), 0) AS returned_quantity,
              COALESCE(SUM(ri.credit_amount), 0) AS returned_amount
       FROM ${schema}.customer_return_items ri
       JOIN ${schema}.customer_returns r ON r.id = ri.customer_return_id
       WHERE r.credit_note_id = $1 AND r.status = 'completed'
       GROUP BY ri.credit_note_item_index`,
      [creditNoteId]
    );
    const returnedByIndex = new Map(returnedRows.map(row => [
      Number(row.credit_note_item_index),
      {
        quantity: Number(row.returned_quantity),
        amount: Number(row.returned_amount)
      }
    ]));
    const allocatedItems = [];
    for (const requested of normalized.items) {
      const noteItem = noteItems[requested.credit_note_item_index];
      if (!noteItem) throw serviceError('El detalle solicitado no pertenece a la nota de crédito', 400);
      const creditedQuantity = Number(noteItem.quantity ?? noteItem.qty);
      if (!Number.isFinite(creditedQuantity) || creditedQuantity <= 0) {
        throw serviceError('La cantidad acreditada del producto no es válida', 409);
      }
      const previouslyReturned = returnedByIndex.get(requested.credit_note_item_index) ||
        { quantity: 0, amount: 0 };
      const availableQuantity = Math.max(0, creditedQuantity - previouslyReturned.quantity);
      if (requested.quantity > availableQuantity + 0.000001) {
        throw serviceError(
          `La cantidad devuelta supera lo acreditado disponible (${availableQuantity})`,
          409
        );
      }
      let productId = noteItem.product_id;
      if (requested.classification === 'apto_venta' && !productId) {
        if (!requested.product_barcode) {
          throw serviceError(
            `La línea "${noteItem.description || 'el producto'}" no conserva su producto de inventario; ingrese su código de barras`,
            409
          );
        }
        productId = await resolveProductIdByBarcode(
          ownedClient,
          schemaName,
          requested.product_barcode
        );
      }
      const creditedAmount = getCreditedLineTotal(noteItem);
      const remainingAmount = Math.max(0, roundMoney(creditedAmount - previouslyReturned.amount));
      const isFinalQuantity = Math.abs(requested.quantity - availableQuantity) <= 0.000001;
      const creditAmount = isFinalQuantity
        ? remainingAmount
        : roundMoney(remainingAmount * requested.quantity / availableQuantity);
      allocatedItems.push({
        ...requested,
        source_index: Number(noteItem.source_index ?? requested.credit_note_item_index),
        product_id: productId || null,
        description: noteItem.description || noteItem.name || 'Producto',
        credit_amount: creditAmount
      });
    }
    const returnTotal = roundMoney(allocatedItems.reduce((sum, item) => sum + item.credit_amount, 0));
    if (returnTotal <= 0) throw serviceError('El monto de devolución debe ser mayor que cero', 409);

    const returnId = randomUUID();
    const { rows: insertedReturns } = await ownedClient.query(
      `INSERT INTO ${schema}.customer_returns
         (id, credit_note_id, invoice_id, customer_id, customer_document_number,
          customer_name, branch_id, warehouse_id, reason, total, status,
          idempotency_key, request_hash, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'completed',$11,$12,$13)
       RETURNING *`,
      [
        returnId,
        note.id,
        note.invoice_id,
        customerId,
        documentNumber,
        note.customer_name || note.invoice_customer_name,
        branchScope.branchId ?? Number(warehouse.branch_id),
        normalized.warehouseId,
        normalized.reason,
        returnTotal,
        String(idempotencyKey),
        payloadHash,
        user?.userId || user?.id || null
      ]
    );
    const returnRow = insertedReturns[0];

    for (const item of allocatedItems) {
      const { rows: detailRows } = await ownedClient.query(
        `INSERT INTO ${schema}.customer_return_items
           (customer_return_id, credit_note_item_index, source_index, product_id,
            description, quantity, classification, credit_amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         RETURNING id`,
        [
          returnId,
          item.credit_note_item_index,
          item.source_index,
          item.product_id,
          item.description,
          item.quantity,
          item.classification,
          item.credit_amount
        ]
      );

      if (item.classification === 'apto_venta') {
        const movement = await applyPhysicalReturn({
          client: ownedClient,
          schemaName,
          classification: item.classification,
          productId: item.product_id,
          warehouseId: normalized.warehouseId,
          branchId: Number(warehouse.branch_id),
          quantity: item.quantity,
          referenceType: 'customer_return',
          referenceId: returnId,
          userId: user?.userId || user?.id,
          notes: `Devolución ${returnId} · NC ${note.credit_note_number || note.id}`
        });
        await ownedClient.query(
          `UPDATE ${schema}.customer_return_items
           SET inventory_movement_id = $1
           WHERE id = $2`,
          [movement.movement.movement.id, detailRows[0].id]
        );
      }
    }

    let voucherRows = [];
    for (let attempt = 0; attempt < 10 && voucherRows.length === 0; attempt += 1) {
      const voucherId = randomUUID();
      const codeHash = hashCustomerCreditVoucherCode(generateCustomerCreditVoucherCode(voucherId));
      const result = await ownedClient.query(
        `INSERT INTO ${schema}.customer_credit_vouchers
           (id, customer_return_id, credit_note_id, invoice_id, customer_id,
            customer_document_number, customer_name, amount, code_hash, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10)
         ON CONFLICT (code_hash) DO NOTHING
         RETURNING *`,
        [
          voucherId,
          returnId,
          note.id,
          note.invoice_id,
          customerId,
          documentNumber,
          note.customer_name || note.invoice_customer_name,
          returnTotal,
          codeHash,
          user?.userId || user?.id || null
        ]
      );
      voucherRows = result.rows;
    }
    if (!voucherRows.length) {
      throw serviceError('No se pudo generar un código único para el voucher', 503);
    }

    const response = returnResponse(returnRow, voucherRows[0]);
    if (started) {
      await ownedClient.query('COMMIT');
      started = false;
    }
    return response;
  } catch (error) {
    if (started) await ownedClient.query('ROLLBACK').catch(() => {});
    if (error.code === '23505' && /idempotency_key/i.test(error.constraint || '')) {
      throw serviceError('La clave de idempotencia ya fue usada para otra operación', 409);
    }
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}

export async function regenerateCustomerCreditVoucherCode({
  schemaName,
  returnId,
  user,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  const ownedClient = client || await getClient();
  let started = false;

  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      started = true;
    }

    const { rows } = await ownedClient.query(
      `SELECT r.id AS return_id, r.credit_note_id, r.invoice_id, r.total AS return_total,
              r.status AS return_status, r.branch_id,
              v.id AS voucher_id, v.amount AS voucher_amount,
              v.status AS voucher_status, v.code_hash, v.code_version
       FROM ${schema}.customer_returns r
       JOIN ${schema}.customer_credit_vouchers v ON v.customer_return_id = r.id
       WHERE r.id = $1
       FOR UPDATE OF r, v`,
      [returnId]
    );
    if (!rows.length) throw serviceError('Devolución no encontrada', 404);

    const row = rows[0];
    if (row.return_status !== 'completed') {
      throw serviceError('Solo se puede regenerar el código de una devolución completada', 409);
    }
    if (row.voucher_status !== 'active') {
      throw serviceError('No se puede regenerar el código: el voucher ya fue utilizado o anulado', 409);
    }
    const branchId = Number(row.branch_id);
    if (!Number.isSafeInteger(branchId) || branchId <= 0) {
      throw serviceError('La devolución no tiene una sucursal válida', 409);
    }
    await resolveBranchScope(
      schemaName,
      user,
      branchId,
      ownedClient.query.bind(ownedClient)
    );

    const currentVersion = Number(row.code_version || 0);
    if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) {
      throw serviceError('La versión del código de voucher no es válida', 409);
    }
    const secret = voucherSecret();
    let updatedVoucher = null;
    for (let attempt = 1; attempt <= 10 && !updatedVoucher; attempt += 1) {
      const nextVersion = currentVersion + attempt;
      const newCode = generateCustomerCreditVoucherCode(row.voucher_id, secret, nextVersion);
      const newCodeHash = hashCustomerCreditVoucherCode(newCode);
      if (newCodeHash === row.code_hash) continue;
      const savepoint = `voucher_code_rotation_${attempt}`;
      await ownedClient.query(`SAVEPOINT ${savepoint}`);
      let updateResult;
      try {
        updateResult = await ownedClient.query(
          `UPDATE ${schema}.customer_credit_vouchers
           SET code_hash = $1, code_version = $2
           WHERE id = $3 AND status = 'active' AND code_version = $4
           RETURNING *`,
          [newCodeHash, nextVersion, row.voucher_id, currentVersion]
        );
      } catch (error) {
        await ownedClient.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await ownedClient.query(`RELEASE SAVEPOINT ${savepoint}`);
        if (error.code === '23505') continue;
        throw error;
      }
      await ownedClient.query(`RELEASE SAVEPOINT ${savepoint}`);
      if (!updateResult.rows.length) {
        throw serviceError('El voucher dejó de estar activo; actualice el historial e intente nuevamente', 409);
      }
      updatedVoucher = updateResult.rows[0];
    }
    if (!updatedVoucher) {
      throw serviceError('No se pudo generar un código único para el voucher', 503);
    }

    const result = returnResponse(
      {
        id: row.return_id,
        credit_note_id: row.credit_note_id,
        invoice_id: row.invoice_id,
        total: row.return_total,
        status: row.return_status
      },
      updatedVoucher
    );
    if (started) {
      await ownedClient.query('COMMIT');
      started = false;
    }
    return result;
  } catch (error) {
    if (started) await ownedClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}

async function readVoucher({
  schemaName,
  code,
  saleTotal,
  customerId,
  customerDocumentNumber,
  client = null,
  forUpdate = false
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  const codeHash = hashCustomerCreditVoucherCode(code);
  const dbQuery = client ? client.query.bind(client) : query;
  const { rows } = await dbQuery(
    `SELECT * FROM ${schema}.customer_credit_vouchers
     WHERE code_hash = $1
     ${forUpdate ? 'FOR UPDATE' : ''}`,
    [codeHash]
  );
  if (!rows.length) throw serviceError('Voucher inválido o no disponible', 404);
  const voucher = rows[0];
  if (voucher.status !== 'active') {
    throw serviceError('Voucher inválido o no disponible', 409);
  }
  if (voucher.expires_at && new Date(voucher.expires_at).getTime() <= Date.now()) {
    throw serviceError('El voucher está vencido', 409);
  }
  const normalizedDoc = normalizeDocument(customerDocumentNumber);
  const voucherDoc = normalizeDocument(voucher.customer_document_number);
  if (!normalizedDoc || !voucherDoc || normalizedDoc !== voucherDoc) {
    throw serviceError('El voucher pertenece a otro cliente', 403);
  }
  if (voucher.customer_id && customerId &&
      String(voucher.customer_id) !== String(customerId)) {
    throw serviceError('El voucher pertenece a otro cliente', 403);
  }
  const remaining = calculateVoucherSaleRemainder(saleTotal, voucher.amount);
  return { voucher, remaining };
}

export async function validateCustomerCreditVoucher({
  schemaName,
  code,
  saleTotal,
  customerId = null,
  customerDocumentNumber,
  client = null
}) {
  const { voucher, remaining } = await readVoucher({
    schemaName,
    code,
    saleTotal,
    customerId,
    customerDocumentNumber,
    client
  });
  return {
    id: voucher.id,
    amount: Number(voucher.amount),
    remaining,
    customer_name: voucher.customer_name,
    customer_document_number: voucher.customer_document_number,
    credit_note_id: voucher.credit_note_id
  };
}

export async function redeemCustomerCreditVoucher({
  schemaName,
  code,
  saleTotal,
  customerId = null,
  customerDocumentNumber,
  orderId,
  idempotencyKey,
  payloadHash,
  userId,
  sessionId,
  client
}) {
  if (!client) throw serviceError('Una transacción de venta es obligatoria para consumir el voucher', 500);
  if (!idempotencyKey || String(idempotencyKey).length > 100) {
    throw serviceError('payment_idempotency_key es requerida', 400);
  }
  if (!payloadHash || !/^[a-f0-9]{64}$/i.test(payloadHash)) {
    throw serviceError('La huella del pago del voucher no es válida', 400);
  }
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  const codeHash = hashCustomerCreditVoucherCode(code);
  const { rows } = await client.query(
    `SELECT * FROM ${schema}.customer_credit_vouchers
     WHERE code_hash = $1
     FOR UPDATE`,
    [codeHash]
  );
  if (!rows.length) throw serviceError('Voucher inválido o no disponible', 404);
  const voucher = rows[0];

  if (voucher.status === 'used') {
    const sameRequest = String(voucher.redeemed_order_id) === String(orderId) &&
      voucher.redemption_idempotency_key === String(idempotencyKey) &&
      voucher.redemption_payload_hash === payloadHash;
    if (!sameRequest) throw serviceError('El voucher ya fue utilizado', 409);
    return {
      idempotent: true,
      id: voucher.id,
      amount: Number(voucher.amount),
      order_id: voucher.redeemed_order_id
    };
  }
  if (voucher.status !== 'active') throw serviceError('Voucher inválido o no disponible', 409);
  if (voucher.expires_at && new Date(voucher.expires_at).getTime() <= Date.now()) {
    throw serviceError('El voucher está vencido', 409);
  }
  const normalizedDoc = normalizeDocument(customerDocumentNumber);
  const voucherDoc = normalizeDocument(voucher.customer_document_number);
  if (!normalizedDoc || !voucherDoc || normalizedDoc !== voucherDoc ||
      (voucher.customer_id && customerId &&
       String(voucher.customer_id) !== String(customerId))) {
    throw serviceError('El voucher pertenece a otro cliente', 403);
  }
  calculateVoucherSaleRemainder(saleTotal, voucher.amount);

  let updated;
  try {
    ({ rows: updated } = await client.query(
      `UPDATE ${schema}.customer_credit_vouchers
       SET status = 'used',
           redeemed_order_id = $1,
           redemption_idempotency_key = $2,
           redemption_payload_hash = $3,
           redeemed_by = $4,
           redeemed_session_id = $5,
           redeemed_at = NOW()
       WHERE id = $6 AND status = 'active'
       RETURNING id, amount`,
      [orderId, String(idempotencyKey), payloadHash, userId || null, sessionId || null, voucher.id]
    ));
  } catch (error) {
    if (error.code === '23505' && /idempotency_key/i.test(error.constraint || '')) {
      throw serviceError('La clave de idempotencia ya fue usada para otro canje', 409);
    }
    throw error;
  }
  if (!updated.length) throw serviceError('El voucher ya fue utilizado', 409);
  return {
    idempotent: false,
    id: updated[0].id,
    amount: Number(updated[0].amount),
    order_id: orderId
  };
}
