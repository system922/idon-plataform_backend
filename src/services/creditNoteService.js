import crypto from 'node:crypto';
import { getClient } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { reconcileReceivableCredit } from './receivableService.js';
import { applyMovement } from './inventoryStockService.js';
import { parseFacturaFromXml } from './einvoicingService.js';

function serviceError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function money(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw serviceError(`${label} debe ser válido`, 400);
  }
  if (Math.abs(number * 100 - Math.round(number * 100)) > 1e-8) {
    throw serviceError(`${label} debe tener máximo dos decimales`, 400);
  }
  return Math.round(number * 100) / 100;
}

function hashPayload(payload) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

function priorPayloadMatches(row, payloadHash) {
  const snapshot = row.invoice_snapshot;
  const parsed = typeof snapshot === 'string' ? JSON.parse(snapshot || '{}') : snapshot;
  return parsed?.payloadHash === payloadHash;
}

function addCalendarMonths(date, months) {
  const result = new Date(date);
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(
    result.getUTCFullYear(),
    result.getUTCMonth() + 1,
    0
  )).getUTCDate();
  result.setUTCDate(Math.min(day, lastDay));
  return result;
}

function isFinalConsumer(support) {
  const documentNumber = String(support.customer_ruc || '').replace(/\D/g, '');
  const customerName = String(support.customer_name || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();
  const supportIdentificationType = String(support.signed_xml || '')
    .match(/<tipoIdentificacionComprador>\s*(\d{2})\s*<\/tipoIdentificacionComprador>/)?.[1];
  return ['9999999999', '9999999999999', '9999999999998'].includes(documentNumber) ||
    customerName === 'CONSUMIDOR FINAL' || supportIdentificationType === '07';
}

function assertCreditNoteEligibility(support) {
  if (isFinalConsumer(support)) {
    throw serviceError('No se puede emitir una nota de crédito para una factura de Consumidor Final', 400);
  }
  if (String(support.status) !== 'autorizada') {
    throw serviceError('La factura soporte debe estar autorizada por el SRI', 409);
  }
  const issuedAt = new Date(support.emission_date);
  if (!Number.isFinite(issuedAt.getTime())) {
    throw serviceError('La fecha de emisión de la factura soporte no está disponible', 409);
  }
  if (Date.now() > addCalendarMonths(issuedAt, 12).getTime()) {
    throw serviceError('La nota de crédito solo puede emitirse dentro de los 12 meses de la factura original', 400);
  }
}

const IVA_RATE_BY_PERCENTAGE_CODE = {
  0: 0,
  2: 12,
  3: 14,
  4: 15,
  5: 5,
  6: 8,
  7: 0,
  8: 0,
  10: 13,
};

const IVA_PERCENTAGE_CODE_BY_RATE = {
  0: 0,
  5: 5,
  8: 6,
  12: 2,
  13: 10,
  14: 3,
  15: 4,
};

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseJsonArray(value) {
  const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value;
  return Array.isArray(parsed) ? parsed : [];
}

function getNestedIvaTax(item) {
  let taxes = item?.impuestos?.impuesto ??
    item?.taxes?.impuesto ??
    item?.taxes ??
    item?.tax_details ??
    [];
  if (!Array.isArray(taxes)) taxes = [taxes];
  return taxes.find(tax => String(tax?.codigo ?? tax?.code ?? '') === '2') || taxes[0] || {};
}

function normalizeTaxRate(value) {
  if (value == null || value === '') return null;
  const rate = Number(value);
  if (!Number.isFinite(rate)) return null;
  const normalized = rate > 0 && rate <= 1 ? Math.round(rate * 100) : Math.round(rate);
  return [0, 5, 8, 12, 13, 14, 15].includes(normalized) ? normalized : null;
}

function getSourceIvaRate(item, invoiceIvaAmount) {
  const tax = getNestedIvaTax(item);
  const explicitRate = [
    item?.iva_rate_pct,
    item?.iva_rate,
    item?.tax_rate_pct,
    item?.ivaRate,
    item?.taxRate,
    tax?.tarifa,
  ].find(value => value != null && value !== '');
  const explicit = normalizeTaxRate(explicitRate);
  if (explicit != null) return explicit;

  const percentageCode = item?.iva_percentage_code ??
    item?.codigoPorcentaje ??
    tax?.codigoPorcentaje;
  const codedRate = IVA_RATE_BY_PERCENTAGE_CODE[String(percentageCode)];
  if (codedRate != null) return codedRate;

  const base = Number(item?.iva_base ?? tax?.baseImponible ?? item?.subtotal ?? 0);
  const iva = Number(item?.iva_amount ?? item?.ivaAmount ?? item?.iva ?? tax?.valor ?? 0);
  if (base > 0 && iva > 0) {
    const inferredRate = normalizeTaxRate((iva / base) * 100);
    if (inferredRate != null && inferredRate > 0) return inferredRate;
  }
  if (Number(invoiceIvaAmount || 0) === 0) return 0;
  throw serviceError(
    `No se puede determinar la tarifa IVA del detalle "${item?.description || item?.name || ''}"`,
    409
  );
}

function getSourceIvaPercentageCode(item, rate) {
  const tax = getNestedIvaTax(item);
  const candidate = item?.iva_percentage_code ??
    item?.codigoPorcentaje ??
    tax?.codigoPorcentaje;
  if (candidate != null && candidate !== '') {
    const code = Number(candidate);
    if (Number.isInteger(code) && IVA_RATE_BY_PERCENTAGE_CODE[code] === Number(rate)) {
      return code;
    }
  }
  const code = IVA_PERCENTAGE_CODE_BY_RATE[Number(rate)];
  if (code == null) {
    throw serviceError(`La tarifa IVA ${rate}% no tiene código SRI configurado`, 409);
  }
  return code;
}

function normalizeRawSourceItem(item, index, invoiceIvaAmount) {
  const tax = getNestedIvaTax(item);
  const quantity = Number(item?.quantity ?? item?.qty ?? 0);
  const unitPrice = Number(item?.unit_price ?? item?.unitPrice ?? item?.precioUnitario ?? 0);
  const subtotal = Number(item?.subtotal ?? item?.baseImponible ?? item?.lineTotal ??
    (quantity > 0 ? unitPrice * quantity : 0));
  const discount = Number(item?.discount_amount ?? item?.discount ?? item?.descuento ?? 0);
  const rate = getSourceIvaRate(item, invoiceIvaAmount);
  const ivaAmount = Number(item?.iva_amount ?? item?.ivaAmount ?? item?.iva ?? tax?.valor ?? 0);
  const normalized = {
    ...item,
    product_id: item?.product_id || item?.productId || null,
    source_index: index,
    code: item?.code || item?.codigo || item?.product_code || item?.codigoPrincipal || null,
    description: item?.description || item?.name || item?.descripcion || 'Producto',
    quantity,
    unit_price: unitPrice,
    subtotal: roundMoney(subtotal),
    discount_amount: roundMoney(discount),
    iva_amount: roundMoney(ivaAmount),
    iva_rate_pct: rate,
    iva_code: Number(item?.iva_code ?? tax?.codigo ?? 2),
    iva_percentage_code: getSourceIvaPercentageCode(item, rate),
  };
  if (!(quantity > 0) || !(subtotal >= 0) || !(unitPrice >= 0)) {
    throw serviceError(`El detalle fiscal ${index + 1} de la factura no es válido`, 409);
  }
  return normalized;
}

async function getCreditNoteSourceItems(support) {
  const storedItems = parseJsonArray(support.items);
  if (support.signed_xml) {
    const fiscalInvoice = await parseFacturaFromXml(support.signed_xml);
    if (!Array.isArray(fiscalInvoice.items) || fiscalInvoice.items.length === 0) {
      throw serviceError('El XML firmado de la factura no contiene detalles para la NC', 409);
    }
    if (storedItems.length && storedItems.length !== fiscalInvoice.items.length) {
      throw serviceError('Los detalles guardados no coinciden con la factura firmada', 409);
    }
    return fiscalInvoice.items.map((fiscalItem, index) => {
      const storedItem = storedItems[index] || {};
      const rate = normalizeTaxRate(fiscalItem.ivaRate);
      if (rate == null) throw serviceError('La factura firmada contiene una tarifa IVA no válida', 409);
      const sourceDiscount = roundMoney(fiscalItem.descuento);
      const sourceNetBase = roundMoney(fiscalItem.lineTotal);
      const sourceSubtotal = roundMoney(sourceNetBase + sourceDiscount);
      const source = {
        ...storedItem,
        product_id: storedItem.product_id || storedItem.productId || null,
        source_index: index,
        code: storedItem.code || storedItem.codigo || storedItem.product_code ||
          fiscalItem.codigoPrincipal || null,
        description: fiscalItem.descripcion || storedItem.description || storedItem.name || 'Producto',
        quantity: Number(fiscalItem.cantidad || storedItem.quantity || storedItem.qty || 0),
        unit_price: Number(fiscalItem.unitPrice || storedItem.unit_price || storedItem.unitPrice || 0),
        subtotal: sourceSubtotal,
        discount_amount: sourceDiscount,
        iva_amount: roundMoney(fiscalItem.ivaValue),
        iva_rate_pct: rate,
        iva_code: Number(fiscalItem.ivaCode || 2),
        iva_percentage_code: Number(fiscalItem.ivaPercentageCode || IVA_PERCENTAGE_CODE_BY_RATE[rate]),
        iva_base: roundMoney(fiscalItem.ivaBase || sourceNetBase),
      };
      if (!(source.quantity > 0) || !(source.unit_price >= 0) || !(source.subtotal >= 0)) {
        throw serviceError(`El detalle fiscal ${index + 1} de la factura no es válido`, 409);
      }
      return source;
    });
  }

  if (!storedItems.length) {
    throw serviceError('La factura soporte no contiene detalles disponibles para la NC', 409);
  }
  const sources = storedItems.map((item, index) =>
    normalizeRawSourceItem(item, index, support.iva_amount)
  );
  const itemSubtotal = roundMoney(sources.reduce((sum, item) => sum + item.subtotal, 0));
  const invoiceSubtotal = Number(support.subtotal || 0);
  const headerDiscount = roundMoney(support.discount_amount || 0);
  const inferredDiscount = Math.min(headerDiscount, Math.max(0, roundMoney(itemSubtotal - invoiceSubtotal)));
  const explicitDiscount = roundMoney(sources.reduce((sum, item) => sum + item.discount_amount, 0));
  const discountToAllocate = Math.max(0, inferredDiscount - explicitDiscount);
  if (discountToAllocate > 0 && itemSubtotal > 0) {
    let allocated = 0;
    sources.forEach((item, index) => {
      const cents = index === sources.length - 1
        ? Math.round(discountToAllocate * 100) - allocated
        : Math.round(discountToAllocate * 100 * item.subtotal / itemSubtotal);
      allocated += cents;
      item.discount_amount = roundMoney(item.discount_amount + cents / 100);
    });
  }
  return sources;
}

function findSourceItemIndex(noteItem, sourceItems, usedIndexes, preferredIndex) {
  const explicitIndex = Number(noteItem?.source_index);
  if (Number.isInteger(explicitIndex) && explicitIndex >= 0 &&
      sourceItems[explicitIndex] && !usedIndexes.has(explicitIndex)) {
    return explicitIndex;
  }
  const productId = String(noteItem?.product_id ?? '');
  const code = String(noteItem?.code ?? noteItem?.codigo ?? '');
  const description = String(noteItem?.description ?? noteItem?.name ?? '').trim().toLowerCase();
  const index = sourceItems.findIndex((sourceItem, sourceIndex) => {
    if (usedIndexes.has(sourceIndex)) return false;
    if (productId && String(sourceItem?.product_id ?? sourceItem?.productId ?? '') === productId) return true;
    if (code && String(sourceItem?.code ?? sourceItem?.codigo ?? '') === code) return true;
    return description && String(sourceItem?.description ?? sourceItem?.name ?? '')
      .trim().toLowerCase() === description;
  });
  if (index >= 0) return index;
  return !usedIndexes.has(preferredIndex) && sourceItems[preferredIndex]
    ? preferredIndex
    : -1;
}

function getPreviouslyCreditedQuantities(notes, sourceItems) {
  const quantities = sourceItems.map(() => 0);
  for (const note of notes) {
    const noteItems = parseJsonArray(note.items);
    const usedIndexes = new Set();
    noteItems.forEach((noteItem, noteIndex) => {
      const sourceIndex = findSourceItemIndex(noteItem, sourceItems, usedIndexes, noteIndex);
      if (sourceIndex < 0) return;
      usedIndexes.add(sourceIndex);
      const quantity = Number(noteItem?.quantity ?? noteItem?.qty ?? 0);
      if (Number.isFinite(quantity) && quantity > 0) {
        quantities[sourceIndex] += quantity;
      }
    });
  }
  return quantities;
}

function calculateSelectedCreditItems(selectedItems, sourceItems, previouslyCredited) {
  const usedIndexes = new Set();
  const details = selectedItems.map((selectedItem, selectedIndex) => {
    const sourceIndex = findSourceItemIndex(selectedItem, sourceItems, usedIndexes, selectedIndex);
    if (sourceIndex < 0) {
      throw serviceError(`No se pudo identificar el producto seleccionado "${selectedItem?.description || ''}"`, 400);
    }
    usedIndexes.add(sourceIndex);
    const source = sourceItems[sourceIndex];
    const quantity = Number(selectedItem?.quantity ?? selectedItem?.qty ?? 0);
    const sourceQuantity = Number(source.quantity);
    const previouslyCreditedQuantity = previouslyCredited[sourceIndex] || 0;
    const availableQuantity = Math.max(0, sourceQuantity - previouslyCreditedQuantity);
    if (!Number.isFinite(quantity) || quantity <= 0 ||
        Math.abs(quantity * 1000 - Math.round(quantity * 1000)) > 1e-8) {
      throw serviceError(`La cantidad seleccionada para "${source.description}" debe ser positiva y tener hasta 3 decimales`, 400);
    }
    if (quantity > availableQuantity + 0.000001) {
      throw serviceError(`La cantidad seleccionada de "${source.description}" supera la cantidad disponible (${availableQuantity})`, 400);
    }

    const ratio = quantity / sourceQuantity;
    const subtotal = roundMoney(source.subtotal * ratio);
    const discountAmount = roundMoney(source.discount_amount * ratio);
    const taxableBase = roundMoney(Math.max(0, subtotal - discountAmount));
    const rate = Number(source.iva_rate_pct);
    const completeOriginalLine = previouslyCreditedQuantity <= 0.000001 &&
      Math.abs(quantity - sourceQuantity) <= 0.000001;
    const ivaAmount = completeOriginalLine
      ? roundMoney(source.iva_amount)
      : roundMoney(taxableBase * rate / 100);
    if (discountAmount > subtotal + 0.001 || !Number.isFinite(rate)) {
      throw serviceError(`Los valores fiscales de "${source.description}" no son válidos`, 409);
    }

    return {
      ...source,
      source_index: sourceIndex,
      quantity,
      unit_price: Number(source.unit_price),
      subtotal,
      discount_amount: discountAmount,
      iva_amount: ivaAmount,
      iva_rate_pct: rate,
      iva_code: Number(source.iva_code || 2),
      iva_percentage_code: Number(source.iva_percentage_code),
    };
  });

  const subtotal = roundMoney(details.reduce((sum, item) => sum + item.subtotal, 0));
  const discount = roundMoney(details.reduce((sum, item) => sum + item.discount_amount, 0));
  const ivaAmount = roundMoney(details.reduce((sum, item) => sum + item.iva_amount, 0));
  const total = roundMoney(subtotal - discount + ivaAmount);
  return { details, subtotal, discount, ivaAmount, total };
}

export async function createCreditNote({
  schemaName,
  businessId,
  userId,
  invoiceId,
  reason,
  items = [],
  subtotal,
  ivaAmount,
  discountAmount = 0,
  total,
  customerName,
  customerRuc,
  customerEmail,
  referenceInvoice,
  idempotencyKey = null,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!invoiceId) throw serviceError('invoice_id es requerido para la NC', 400);
  if (!String(reason || '').trim()) throw serviceError('Motivo es requerido', 400);
  if (String(reason).trim().length > 300) {
    throw serviceError('El motivo de la nota de crédito no puede superar 300 caracteres', 400);
  }
  if (!Array.isArray(items)) {
    throw serviceError('El detalle de la nota de crédito no es válido', 400);
  }
  if (!Number.isInteger(invoiceId) && typeof invoiceId === 'string') {
    if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) {
      throw serviceError('invoice_id inválido', 400);
    }
  }

  const ownedClient = client || await getClient();
  let started = false;
  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      started = true;
    }
    const invoice = await ownedClient.query(
      `SELECT *
       FROM ${schema}.einvoices
       WHERE id = $1
       FOR UPDATE`,
      [invoiceId]
    );
    if (!invoice.rows.length) throw serviceError('Factura soporte no encontrada', 404);
    const support = invoice.rows[0];
    assertCreditNoteEligibility(support);

    const supportTotal = money(support.total, 'Total de factura');
    const alreadyCredited = money(support.credited_amount || 0, 'Monto ya acreditado');
    const availableBalance = roundMoney(Math.max(0, supportTotal - alreadyCredited));
    if (availableBalance <= 0) {
      throw serviceError('La factura soporte ya no tiene saldo disponible para otra NC', 400);
    }
    const sourceItems = await getCreditNoteSourceItems(support);
    const { rows: previousNotes } = await ownedClient.query(
      `SELECT items
         FROM ${schema}.credit_notes
        WHERE invoice_id = $1
        FOR SHARE`,
      [support.id]
    );
    const previouslyCredited = getPreviouslyCreditedQuantities(previousNotes, sourceItems);
    let selectedItems = items;
    if (selectedItems.length === 0) {
      money(total, 'Total');
      selectedItems = sourceItems
        .map((item, index) => ({
          source_index: index,
          quantity: Math.max(0, Number(item.quantity) - previouslyCredited[index]),
        }))
        .filter(item => item.quantity > 0);
    }
    if (selectedItems.length === 0) {
      throw serviceError('La nota de crédito debe incluir al menos un detalle disponible', 400);
    }

    const calculated = calculateSelectedCreditItems(selectedItems, sourceItems, previouslyCredited);
    const ncSubtotal = calculated.subtotal;
    const ncIva = calculated.ivaAmount;
    const ncDiscount = calculated.discount;
    const ncTotal = calculated.total;
    if (ncTotal <= 0) throw serviceError('El total de la NC debe ser mayor que cero', 400);
    if (ncTotal > availableBalance + 0.001) {
      throw serviceError(
        `La NC supera el saldo tributario disponible de la factura (${availableBalance.toFixed(2)})`,
        400
      );
    }

    const isFullCredit = Math.abs(ncTotal - availableBalance) <= 0.01;
    if (items.length === 0 && !isFullCredit) {
      const requestedTotal = money(total, 'Total');
      throw serviceError(
        `El detalle total derivado suma ${ncTotal.toFixed(2)} y no coincide con el saldo ${requestedTotal.toFixed(2)}`,
        400
      );
    }

    const invoiceSnapshot = {
      invoiceId: support.id,
      orderId: support.order_id,
      invoiceNumber: support.invoice_number,
      accessKey: support.access_key,
      branchId: support.branch_id,
      emissionPointId: support.emission_point_id,
      customerId: support.customer_id,
      customerName: support.customer_name,
      customerRuc: support.customer_ruc,
      subtotal: money(support.subtotal, 'Subtotal de factura'),
      ivaAmount: money(support.iva_amount, 'IVA de factura'),
      discountAmount: money(support.discount_amount || 0, 'Descuento de factura'),
      total: supportTotal,
      items: sourceItems,
      capturedAt: new Date().toISOString()
    };
    const fiscalSnapshot = {
      invoiceNumber: support.invoice_number,
      accessKey: support.access_key,
      authNumber: support.auth_number,
      subtotal: money(support.subtotal, 'Subtotal fiscal'),
      ivaAmount: money(support.iva_amount, 'IVA fiscal'),
      discountAmount: money(support.discount_amount || 0, 'Descuento fiscal'),
      total: supportTotal,
      status: support.status,
      emissionDate: support.emission_date,
      items: sourceItems,
      creditNoteType: isFullCredit ? 'total' : 'parcial'
    };

    const inserted = await ownedClient.query(
      `INSERT INTO ${schema}.credit_notes
         (invoice_id, reference_invoice, reason, items, invoice_snapshot,
          fiscal_snapshot, branch_id, emission_point_id, subtotal, iva_amount,
          discount_amount, total, remaining_balance, customer_name,
          customer_ruc, customer_email, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'pendiente')
       RETURNING *`,
      [
        support.id,
        referenceInvoice || support.invoice_number || null,
        String(reason).trim(),
        JSON.stringify(calculated.details),
        JSON.stringify(invoiceSnapshot),
        JSON.stringify(fiscalSnapshot),
        support.branch_id,
        support.emission_point_id,
        ncSubtotal,
        ncIva,
        ncDiscount,
        ncTotal,
        ncTotal,
        customerName || support.customer_name,
        customerRuc || support.customer_ruc,
        customerEmail || support.customer_email
      ]
    );
    await ownedClient.query(
      `UPDATE ${schema}.einvoices
       SET credited_amount = COALESCE(credited_amount, 0) + $1,
           updated_at = NOW()
       WHERE id = $2`,
      [ncTotal, support.id]
    );

    if (started) await ownedClient.query('COMMIT');
    return { creditNote: inserted.rows[0], idempotent: false };
  } catch (error) {
    if (started) await ownedClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}

export async function applyCreditNote({
  schemaName,
  businessId,
  branchId = null,
  emissionPointId = null,
  userId,
  creditNoteId,
  amount,
  receivableId = null,
  idempotencyKey,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!idempotencyKey || String(idempotencyKey).length > 100) {
    throw serviceError('Idempotency-Key es requerida', 400);
  }
  const applyAmount = money(amount, 'Monto NC');
  if (applyAmount <= 0) throw serviceError('Monto NC debe ser mayor que cero', 400);

  const ownedClient = client || await getClient();
  let started = false;
  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      started = true;
    }

    const payloadHash = hashPayload({
      creditNoteId,
      amount: applyAmount,
      receivableId
    });
    const prior = await ownedClient.query(
      `SELECT id, invoice_snapshot, receivable_id, amount
       FROM ${schema}.credit_note_applications
       WHERE idempotency_key = $1
       FOR UPDATE`,
      [String(idempotencyKey)]
    );
    if (prior.rows.length) {
      if (!priorPayloadMatches(prior.rows[0], payloadHash)) {
        throw serviceError('La clave de idempotencia ya fue usada con otra NC', 409);
      }
      if (started) await ownedClient.query('COMMIT');
      return {
        idempotent: true,
        application: prior.rows[0],
        creditNoteId,
        appliedToDebt: Number(prior.rows[0].amount || 0),
        balanceToCredit: 0
      };
    }

    const note = await ownedClient.query(
      `SELECT *
       FROM ${schema}.credit_notes
       WHERE id = $1
       FOR UPDATE`,
      [creditNoteId]
    );
    if (!note.rows.length) throw serviceError('Nota de crédito no encontrada', 404);
    const creditNote = note.rows[0];
    const remaining = money(creditNote.remaining_balance || 0, 'Saldo NC');
    if (applyAmount > remaining + 0.001) {
      throw serviceError(`Saldo insuficiente de NC. Disponible: ${remaining.toFixed(2)}`, 400);
    }

    let targetReceivableId = receivableId;
    if (targetReceivableId == null && creditNote.invoice_id) {
      const invoice = await ownedClient.query(
        `SELECT order_id, invoice_number, branch_id, emission_point_id
         FROM ${schema}.einvoices
         WHERE id = $1
         FOR SHARE`,
        [creditNote.invoice_id]
      );
      if (invoice.rows.length) {
        const row = invoice.rows[0];
        let receivable = await ownedClient.query(
          `SELECT id, branch_id, emission_point_id
           FROM ${schema}.accounts_receivable
           WHERE source_type = 'pos_order' AND source_id = $1
           LIMIT 1
           FOR SHARE`,
          [row.order_id]
        );
        if (!receivable.rows.length) {
          receivable = await ownedClient.query(
            `SELECT id, branch_id, emission_point_id
             FROM ${schema}.accounts_receivable
             WHERE invoice_number = $1
             LIMIT 1
             FOR SHARE`,
            [row.invoice_number]
          );
        }
        if (receivable.rows.length) targetReceivableId = receivable.rows[0].id;
      }
    }

    let debtBefore = 0;
    if (targetReceivableId != null) {
      const receivable = await ownedClient.query(
        `SELECT *
         FROM ${schema}.accounts_receivable
         WHERE id = $1
         FOR UPDATE`,
        [targetReceivableId]
      );
      if (!receivable.rows.length) throw serviceError('Cuenta por cobrar no encontrada', 404);
      if (branchId != null && receivable.rows[0].branch_id != null &&
          Number(branchId) !== Number(receivable.rows[0].branch_id)) {
        throw serviceError('La NC pertenece a otra sucursal', 403);
      }
      if (emissionPointId != null && receivable.rows[0].emission_point_id != null &&
          Number(emissionPointId) !== Number(receivable.rows[0].emission_point_id)) {
        throw serviceError('La NC pertenece a otro punto de emisión', 403);
      }
      const balance = await reconcileReceivableCredit({
        schemaName,
        receivableId: targetReceivableId,
        client: ownedClient
      });
      debtBefore = Number(balance.balance || 0);
    }

    const appliedToDebt = Math.min(applyAmount, debtBefore);
    const balanceToCredit = Math.max(0, applyAmount - appliedToDebt);
    const nextRemaining = Math.max(0, remaining - applyAmount);

    const applicationSnapshot = {
      payloadHash,
      creditNoteId,
      amount: applyAmount,
      receivableId: targetReceivableId
    };
    const application = await ownedClient.query(
      `INSERT INTO ${schema}.credit_note_applications
         (credit_note_id, receivable_id, amount, status, idempotency_key,
          invoice_snapshot, fiscal_snapshot, created_by)
       VALUES ($1,$2,$3,'applied',$4,$5,$6,$7)
       RETURNING *`,
      [
        creditNoteId,
        targetReceivableId,
        applyAmount,
        String(idempotencyKey),
        JSON.stringify(applicationSnapshot),
        JSON.stringify(creditNote.fiscal_snapshot || {}),
        userId || null
      ]
    );

    if (targetReceivableId != null && appliedToDebt > 0) {
      await reconcileReceivableCredit({
        schemaName,
        receivableId: targetReceivableId,
        client: ownedClient
      });
    }

    if (balanceToCredit > 0) {
      if (!creditNote.customer_ruc && !creditNote.customer_name) {
        throw serviceError('Cliente requerido para registrar saldo a favor', 400);
      }
      const customerId = creditNote.customer_ruc
        ? await ownedClient.query(
            `SELECT id FROM ${schema}.customers WHERE document_number = $1 LIMIT 1`,
            [creditNote.customer_ruc]
          )
        : { rows: [] };
      if (!customerId.rows.length) throw serviceError('Cliente de la NC no encontrado', 404);
      await ownedClient.query(
        `INSERT INTO ${schema}.credit_note_balances
           (customer_id, customer_ruc, balance, updated_at)
         VALUES ($1,$2,$3,NOW())
         ON CONFLICT (customer_id)
         DO UPDATE SET
           customer_ruc = EXCLUDED.customer_ruc,
           balance = credit_note_balances.balance + EXCLUDED.balance,
           updated_at = NOW()`,
        [customerId.rows[0].id, creditNote.customer_ruc, balanceToCredit]
      );
    }

    await ownedClient.query(
      `UPDATE ${schema}.credit_notes
       SET remaining_balance = $1,
           status = CASE WHEN $1 <= 0 THEN 'utilizada' ELSE status END,
           updated_at = NOW()
       WHERE id = $2`,
      [nextRemaining, creditNoteId]
    );

    if (started) await ownedClient.query('COMMIT');
    return {
      idempotent: false,
      application: application.rows[0],
      creditNoteId,
      appliedToDebt,
      balanceToCredit
    };
  } catch (error) {
    if (started) await ownedClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}

export async function applyPhysicalReturn({
  client,
  schemaName,
  classification,
  productId,
  warehouseId,
  branchId,
  quantity,
  referenceType = 'physical_return',
  referenceId,
  userId,
  notes
}) {
  const allowed = ['apto_venta', 'cuarentena', 'dañada_no_apta', 'rechazada', 'desecho'];
  if (!allowed.includes(classification)) {
    throw serviceError('Clasificación de devolución física inválida', 400);
  }
  if (classification !== 'apto_venta') {
    return { applied: false, classification };
  }
  if (!client) throw serviceError('A dedicated transaction is required', 500);
  const movement = await applyMovement(client, {
    schemaName,
    productId,
    warehouseId,
    branchId,
    type: 'return',
    quantity,
    referenceType,
    referenceId,
    userId,
    notes
  });
  return { applied: true, classification, movement };
}

const REFUND_TRANSITIONS = {
  solicitado: ['aprobado', 'fallido'],
  aprobado: ['procesando', 'fallido'],
  procesando: ['confirmado', 'fallido'],
  confirmado: [],
  fallido: []
};

export async function createRefundRequest({
  schemaName,
  creditNoteId = null,
  receivableId = null,
  amount,
  origin,
  method,
  evidence = {},
  requestedBy,
  idempotencyKey,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  const refundAmount = money(amount, 'Monto de reembolso');
  if (refundAmount <= 0) throw serviceError('Monto de reembolso debe ser mayor que cero', 400);
  if (!requestedBy) throw serviceError('Solicitante requerido', 400);
  if (!idempotencyKey || String(idempotencyKey).length > 100) {
    throw serviceError('Idempotency-Key es requerida', 400);
  }
  const ownedClient = client || await getClient();
  let started = false;
  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      started = true;
    }
    const payloadHash = hashPayload({
      creditNoteId,
      receivableId,
      amount: refundAmount,
      origin,
      method,
      evidence
    });
    const prior = await ownedClient.query(
      `SELECT *
       FROM ${schema}.refund_requests
       WHERE idempotency_key = $1
       FOR UPDATE`,
      [String(idempotencyKey)]
    );
    if (prior.rows.length) {
      const priorEvidence = typeof prior.rows[0].evidence === 'string'
        ? JSON.parse(prior.rows[0].evidence || '{}')
        : prior.rows[0].evidence;
      if (priorEvidence?.payloadHash !== payloadHash) {
        throw serviceError('La clave de idempotencia ya fue usada con otro reembolso', 409);
      }
      if (started) await ownedClient.query('COMMIT');
      return { idempotent: true, refund: prior.rows[0] };
    }
    const inserted = await ownedClient.query(
      `INSERT INTO ${schema}.refund_requests
         (credit_note_id, receivable_id, amount, origin, method, evidence,
          status, requested_by, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,'solicitado',$7,$8)
       RETURNING *`,
      [
        creditNoteId,
        receivableId,
        refundAmount,
        origin || null,
        method || null,
        JSON.stringify({ ...evidence, payloadHash }),
        requestedBy,
        String(idempotencyKey)
      ]
    );
    if (started) await ownedClient.query('COMMIT');
    return { idempotent: false, refund: inserted.rows[0] };
  } catch (error) {
    if (started) await ownedClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}

export async function transitionRefundRequest({
  schemaName,
  refundId,
  targetStatus,
  actorUserId,
  evidence = {},
  externalReference = null,
  failureReason = null,
  client = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  if (!actorUserId) throw serviceError('Actor requerido', 400);
  const ownedClient = client || await getClient();
  let started = false;
  try {
    if (!client) {
      await ownedClient.query('BEGIN');
      started = true;
    }
    const current = await ownedClient.query(
      `SELECT *
       FROM ${schema}.refund_requests
       WHERE id = $1
       FOR UPDATE`,
      [refundId]
    );
    if (!current.rows.length) throw serviceError('Reembolso no encontrado', 404);
    const refund = current.rows[0];
    if (!REFUND_TRANSITIONS[refund.status]?.includes(targetStatus)) {
      throw serviceError(`Transición inválida ${refund.status} -> ${targetStatus}`, 409);
    }

    if (targetStatus === 'aprobado') {
      if (!refund.requested_by || String(refund.requested_by) === String(actorUserId)) {
        throw serviceError('El aprobador debe ser distinto del solicitante', 403);
      }
    }
    if (targetStatus === 'procesando') {
      if (!refund.approved_by ||
          String(refund.requested_by) === String(actorUserId) ||
          String(refund.approved_by) === String(actorUserId)) {
        throw serviceError('El ejecutor debe ser distinto del solicitante y aprobador', 403);
      }
    }
    if (targetStatus === 'confirmado' || targetStatus === 'fallido') {
      if (!refund.executed_by || String(refund.executed_by) !== String(actorUserId)) {
        throw serviceError('Solo el ejecutor asignado puede confirmar o fallar el reembolso', 403);
      }
    }

    let approvedBy = refund.approved_by;
    let executedBy = refund.executed_by;
    if (targetStatus === 'aprobado') approvedBy = actorUserId;
    if (targetStatus === 'procesando') executedBy = actorUserId;

    const updatedEvidence = typeof refund.evidence === 'string'
      ? JSON.parse(refund.evidence || '{}')
      : (refund.evidence || {});

    const updated = await ownedClient.query(
      `UPDATE ${schema}.refund_requests
       SET status = $1,
           approved_by = $2,
           executed_by = $3,
           evidence = $4,
           external_reference = COALESCE($5, external_reference),
           processed_at = CASE WHEN $1 IN ('procesando','confirmado','fallido') THEN NOW() ELSE processed_at END,
           confirmed_at = CASE WHEN $1 = 'confirmado' THEN NOW() ELSE confirmed_at END,
           failed_at = CASE WHEN $1 = 'fallido' THEN NOW() ELSE failed_at END,
           failure_reason = CASE WHEN $1 = 'fallido' THEN $6 ELSE failure_reason END
       WHERE id = $7
       RETURNING *`,
      [
        targetStatus,
        approvedBy,
        executedBy,
        JSON.stringify({ ...updatedEvidence, ...evidence, actorUserId }),
        externalReference,
        failureReason,
        refundId
      ]
    );
    if (started) await ownedClient.query('COMMIT');
    return updated.rows[0];
  } catch (error) {
    if (started) await ownedClient.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    if (!client) ownedClient.release();
  }
}
