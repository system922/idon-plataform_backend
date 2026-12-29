import crypto from 'node:crypto';
import { getClient } from '../config/database.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import { runInTransactionWithRetry } from '../utils/transaction.js';
import { getPeriodProfitTotals } from './reportProfitService.js';

const PAYMENT_METHODS = new Set(['cash', 'card', 'transfer', 'other']);

function serviceError(message, status = 409, code = null, details = null) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  if (details) error.details = details;
  return error;
}

function tenantSchema(schemaName) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw serviceError('Business context required', 400);
  return schema;
}

function toMoney(value, label = 'El monto') {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw serviceError(`${label} debe ser mayor que cero`, 400);
  }
  if (Math.abs(number * 100 - Math.round(number * 100)) > 1e-8) {
    throw serviceError(`${label} debe tener máximo dos decimales`, 400);
  }
  return Math.round(number * 100) / 100;
}

function toCount(value, label = 'El conteo') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw serviceError(`${label} debe ser un número mayor o igual a cero`, 400);
  }
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-8) {
    throw serviceError(`${label} debe tener máximo dos decimales`, 400);
  }
  return Math.round(value * 100) / 100;
}

function canonical(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'number') return String(Math.round(value * 100) / 100);
  return String(value);
}

export function normalizePaymentMethod(method) {
  const value = String(method || '').trim().toLowerCase();
  if (['efectivo', 'cash', 'dinero', 'especie'].includes(value)) return 'cash';
  if ([
    'tarjeta',
    'card',
    'credit',
    'debit',
    'credito',
    'crédito',
    'debito',
    'débito',
    'tarjeta de credito',
    'tarjeta de crédito',
    'tarjeta de debito',
    'tarjeta de débito'
  ].includes(value)) return 'card';
  if ([
    'transferencia',
    'transfer',
    'bank_transfer',
    'banco',
    'banca',
    'transferencia bancaria',
    'transferencia electronica',
    'transferencia electrónica'
  ].includes(value)) return 'transfer';
  if (['otro', 'other', 'otros'].includes(value)) return 'other';
  if (PAYMENT_METHODS.has(value)) return value;
  throw serviceError(`Método de pago no soportado: ${method}`, 400);
}

function assertPayload(existing, payload) {
  const comparable = {
    boxId: existing.box_id,
    branchId: existing.branch_id,
    direction: existing.direction,
    paymentMethod: existing.payment_method,
    amount: existing.amount,
    movementType: existing.movement_type,
    withdrawalSubtype: existing.withdrawal_subtype,
    sourceType: existing.source_type,
    sourceId: existing.source_id,
    referenceNumber: existing.reference_number,
    journeyId: existing.journey_id,
    sessionId: existing.session_id,
    closingId: existing.closing_id,
    receivableId: existing.receivable_id,
    purchaseReceiptId: existing.purchase_receipt_id,
    expenseId: existing.expense_id,
    transferId: existing.transfer_id,
    userId: existing.user_id,
    notes: existing.notes
  };
  for (const [key, value] of Object.entries(payload)) {
    if (canonical(comparable[key]) !== canonical(value)) {
      throw serviceError('La clave de idempotencia ya fue usada con otro movimiento', 409);
    }
  }
}

async function findOwnedClient(client) {
  if (client) return { ownedClient: client, ownsTransaction: false };
  const ownedClient = await getClient();
  return { ownedClient, ownsTransaction: true };
}

export async function resolveBox({ schemaName, scope, branchId = null, client = null }) {
  const schema = tenantSchema(schemaName);
  if (!['business', 'branch'].includes(scope)) {
    throw serviceError('Scope de caja central no soportado', 400);
  }
  if (scope === 'branch' && (branchId == null || Number.isNaN(Number(branchId)))) {
    throw serviceError('Sucursal requerida para caja central de sucursal', 400);
  }

  const { ownedClient, ownsTransaction } = await findOwnedClient(client);
  try {
    const result = await ownedClient.query(
      `SELECT *
       FROM ${schema}.cash_central_boxes
       WHERE scope_type = $1
         AND is_active = TRUE
         AND ($2::boolean = FALSE OR branch_id = $3)
       LIMIT 2
       FOR UPDATE`,
      [scope, scope === 'branch', Number(branchId)]
    );
    if (result.rows.length !== 1) {
      if (scope === 'business') {
        throw serviceError('Caja central BUSINESS activa única no encontrada', 404);
      }
      throw serviceError('Caja central activa de la sucursal no encontrada', 404);
    }
    return result.rows[0];
  } finally {
    if (ownsTransaction) ownedClient.release();
  }
}

export async function resolveOptionalBox(args) {
  try {
    return await resolveBox(args);
  } catch (error) {
    if (error.status !== 404) throw error;
    console.warn('[Treasury] Central box unavailable; source operation will continue', {
      schemaName: args.schemaName,
      scope: args.scope,
      branchId: args.branchId ?? null
    });
    return null;
  }
}

export async function resolvePaymentBox({
  schemaName,
  boxId = null,
  scope = null,
  branchId = null,
  client = null
}) {
  if (scope != null && !['business', 'branch'].includes(scope)) {
    throw serviceError('Scope de caja central no soportado', 400);
  }

  const selectedBoxId = boxId == null ? null : String(boxId).trim();
  const selectedBranchId = branchId == null || branchId === ''
    ? null
    : Number(branchId);
  if (selectedBranchId != null &&
      (!Number.isSafeInteger(selectedBranchId) || selectedBranchId <= 0)) {
    throw serviceError('Sucursal inválida para caja central', 400);
  }
  if (scope === 'business' && selectedBranchId != null) {
    throw serviceError('Una caja BUSINESS no puede asociarse a una sucursal', 400);
  }
  if (scope === 'branch' && selectedBranchId == null) {
    throw serviceError('Sucursal requerida para caja central de sucursal', 400);
  }

  if (!selectedBoxId && scope == null && selectedBranchId == null) {
    return resolveOptionalBox({ schemaName, scope: 'business', client });
  }

  if (selectedBoxId) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selectedBoxId)) {
      throw serviceError('Caja central inválida', 400);
    }
    const { ownedClient, ownsTransaction } = await findOwnedClient(client);
    try {
      const box = await getBoxById(ownedClient, tenantSchema(schemaName), selectedBoxId);
      if (!box || box.is_active !== true) {
        throw serviceError('Caja central no existe o no está activa', 404);
      }
      if (scope != null && box.scope_type !== scope) {
        throw serviceError('El scope no coincide con la caja central', 400);
      }
      const boxBranchId = box.branch_id == null ? null : Number(box.branch_id);
      if (selectedBranchId != null && selectedBranchId !== boxBranchId) {
        throw serviceError('La caja central no pertenece a la sucursal seleccionada', 400);
      }
      if (box.scope_type === 'business' && boxBranchId != null) {
        throw serviceError('La caja BUSINESS no puede tener sucursal', 400);
      }
      if (box.scope_type === 'branch' && boxBranchId == null) {
        throw serviceError('La caja central no tiene sucursal asociada', 400);
      }
      return box;
    } finally {
      if (ownsTransaction) ownedClient.release();
    }
  }

  return resolveBox({
    schemaName,
    scope: scope || 'branch',
    branchId: selectedBranchId,
    client
  });
}

async function getBoxById(ownedClient, schema, boxId) {
  const result = await ownedClient.query(
    `SELECT *
     FROM ${schema}.cash_central_boxes
     WHERE id = $1
     FOR UPDATE`,
    [boxId]
  );
  return result.rows[0] || null;
}

async function getMethodBalance(ownedClient, schema, boxId, paymentMethod, from = null, to = null) {
  const openingResult = await ownedClient.query(
    `SELECT opening_balance
     FROM ${schema}.cash_central_boxes
     WHERE id = $1`,
    [boxId]
  );
  if (!openingResult.rows.length) throw serviceError('Caja central no encontrada', 404);
  const opening = paymentMethod === 'cash'
    ? Number(openingResult.rows[0].opening_balance || 0)
    : 0;
  const movementTotals = await getMovementTotalsByMethod(
    ownedClient,
    schema,
    boxId,
    from,
    to
  );
  const income = movementTotals[paymentMethod].income;
  const expense = movementTotals[paymentMethod].expense;
  return {
    opening,
    income,
    expense,
    balance: Math.round((opening + income - expense) * 100) / 100
  };
}

async function getMovementTotalsByMethod(ownedClient, schema, boxId, from = null, to = null) {
  const result = await ownedClient.query(
    `SELECT payment_method,
            COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE 0 END), 0)::numeric AS income,
            COALESCE(SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END), 0)::numeric AS expense
     FROM ${schema}.cash_central_movements
     WHERE box_id = $1
       AND status = 'posted'
       AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
       AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
     GROUP BY payment_method`,
    [boxId, from, to]
  );
  const totals = Object.fromEntries(
    [...PAYMENT_METHODS].map(method => [method, { income: 0, expense: 0 }])
  );
  for (const row of result.rows) {
    const method = normalizePaymentMethod(row.payment_method);
    totals[method].income += Number(row.income || 0);
    totals[method].expense += Number(row.expense || 0);
  }
  return totals;
}

async function getReconciliationOpeningByMethod(
  ownedClient,
  schema,
  box,
  { excludeReconciliationId = null, beforePeriodFrom = null } = {}
) {
  const latest = await ownedClient.query(
    `SELECT r.*, COALESCE(
       json_agg(json_build_object(
         'payment_method', m.payment_method,
         'counted_amount', m.counted_amount
       )) FILTER (WHERE m.id IS NOT NULL),
       '[]'::json
     ) AS methods
     FROM ${schema}.cash_central_reconciliations r
     LEFT JOIN ${schema}.cash_central_reconciliation_methods m
       ON m.reconciliation_id = r.id
     WHERE r.box_id = $1
       AND r.status IN ('confirmed', 'adjusted')
       AND ($2::uuid IS NULL OR r.id <> $2)
       AND ($3::timestamptz IS NULL OR r.period_to < $3::timestamptz)
     GROUP BY r.id
     ORDER BY
       CASE WHEN $3::timestamptz IS NULL THEN r.confirmed_at END DESC NULLS LAST,
       CASE WHEN $3::timestamptz IS NOT NULL THEN r.period_to END DESC NULLS LAST,
       r.confirmed_at DESC NULLS LAST
     LIMIT 1`,
    [box.id, excludeReconciliationId, beforePeriodFrom]
  );
  const openingByMethod = { cash: 0, card: 0, transfer: 0, other: 0 };
  if (latest.rows.length) {
    for (const row of latest.rows[0].methods || []) {
      const method = normalizePaymentMethod(row.payment_method);
      openingByMethod[method] = Number(row.counted_amount || 0);
    }
  } else {
    openingByMethod.cash = Number(box.opening_balance || 0);
  }
  return openingByMethod;
}

async function getReconciliationPeriodBalance({
  schemaName,
  box,
  from,
  to,
  client = null,
}) {
  const schema = tenantSchema(schemaName);
  const { ownedClient, ownsTransaction } = await findOwnedClient(client);
  try {
    const openingByMethod = await getReconciliationOpeningByMethod(ownedClient, schema, box);
    const movementTotals = await getMovementTotalsByMethod(
      ownedClient,
      schema,
      box.id,
      from,
      to
    );
    const byMethod = {};
    let openingBalance = 0;
    let income = 0;
    let expense = 0;
    for (const method of ['cash', 'card', 'transfer', 'other']) {
      const opening = openingByMethod[method];
      const methodIncome = movementTotals[method].income;
      const methodExpense = movementTotals[method].expense;
      byMethod[method] = {
        opening,
        income: methodIncome,
        expense: methodExpense,
        balance: Math.round((opening + methodIncome - methodExpense) * 100) / 100,
      };
      openingBalance += opening;
      income += methodIncome;
      expense += methodExpense;
    }
    const total = Math.round((openingBalance + income - expense) * 100) / 100;
    return {
      boxId: box.id,
      openingBalance: Math.round(openingBalance * 100) / 100,
      byMethod,
      balanceByMethod: byMethod,
      income,
      expense,
      total,
      totalBalance: total,
    };
  } finally {
    if (ownsTransaction) ownedClient.release();
  }
}

async function registerMovementInternal(ownedClient, {
  schemaName,
  boxId,
  branchId = null,
  direction,
  paymentMethod,
  amount,
  movementType,
  withdrawalSubtype = null,
  sourceType,
  sourceId = null,
  referenceNumber = null,
  journeyId = null,
  sessionId = null,
  closingId = null,
  receivableId = null,
  purchaseReceiptId = null,
  expenseId = null,
  transferId = null,
  userId = null,
  notes = null,
  idempotencyKey = null
}) {
  const schema = tenantSchema(schemaName);
  if (!['in', 'out'].includes(direction)) {
    throw serviceError('Dirección de movimiento no soportada', 400);
  }
  if (!movementType || typeof movementType !== 'string') {
    throw serviceError('Tipo de movimiento requerido', 400);
  }
  if (!sourceType || typeof sourceType !== 'string') {
    throw serviceError('Tipo de origen requerido', 400);
  }

  const method = normalizePaymentMethod(paymentMethod);
  const money = toMoney(amount);
  if (withdrawalSubtype != null &&
      !['owner_withdrawal', 'bank_deposit'].includes(withdrawalSubtype)) {
    throw serviceError('Subtipo de retiro no soportado', 400);
  }
  if (movementType === 'withdrawal' && withdrawalSubtype == null) {
    throw serviceError('Subtipo de retiro requerido', 400);
  }

  const box = await getBoxById(ownedClient, schema, boxId);
  if (!box || box.is_active !== true) {
    throw serviceError('Caja central no existe o no está activa', 404);
  }
  const boxBranchId = box.branch_id == null ? null : Number(box.branch_id);
  const inputBranchId = branchId == null ? null : Number(branchId);

  if (box.scope_type === 'business') {
    if (inputBranchId != null) {
      throw serviceError('Una caja BUSINESS no puede asociarse a una sucursal', 400);
    }
  } else {
    if (inputBranchId != null && inputBranchId !== boxBranchId) {
      throw serviceError('La sucursal no coincide con la caja central', 400);
    }
  }
  const movementBranchId = boxBranchId;

  const key = idempotencyKey == null ? null : String(idempotencyKey).trim();
  if (key !== null && (!key || key.length > 100)) {
    throw serviceError('Idempotency-Key inválida', 400);
  }

  if (key) {
    const prior = await ownedClient.query(
      `SELECT *
       FROM ${schema}.cash_central_movements
       WHERE idempotency_key = $1
       LIMIT 1
       FOR UPDATE`,
      [key]
    );
    if (prior.rows.length) {
      const existing = prior.rows[0];
      const payload = {
        boxId,
        branchId: movementBranchId,
        direction,
        paymentMethod: method,
        amount: money,
        movementType,
        withdrawalSubtype,
        sourceType,
        sourceId,
        referenceNumber,
        journeyId,
        sessionId,
        closingId,
        receivableId,
        purchaseReceiptId,
        expenseId,
        transferId,
        userId,
        notes
      };
      assertPayload(existing, payload);
      const balance = await getMethodBalance(ownedClient, schema, boxId, method);
      return {
        movementId: existing.id,
        boxId: existing.box_id,
        balanceAfter: balance.balance,
        idempotent: true
      };
    }
  }

  const insert = await ownedClient.query(
    `INSERT INTO ${schema}.cash_central_movements (
       box_id, branch_id, direction, payment_method, amount, movement_type,
       withdrawal_subtype, status, source_type, source_id, reference_number,
       journey_id, session_id, closing_id, receivable_id, purchase_receipt_id,
       expense_id, transfer_id, user_id, notes, idempotency_key
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,'posted',$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20
     ) RETURNING *`,
    [
      boxId, movementBranchId, direction, method, money, movementType,
      withdrawalSubtype, sourceType, sourceId, referenceNumber,
      journeyId, sessionId, closingId, receivableId, purchaseReceiptId,
      expenseId, transferId, userId, notes, key
    ]
  );
  const movement = insert.rows[0];
  const balance = await getMethodBalance(ownedClient, schema, boxId, method);
  return {
    movementId: movement.id,
    boxId: movement.box_id,
    balanceAfter: balance.balance,
    idempotent: false
  };
}

export async function registerMovement(args, client = null) {
  if (client) return registerMovementInternal(client, args);
  return runInTransactionWithRetry(async (ownedClient) =>
    registerMovementInternal(ownedClient, args)
  );
}

export async function registerIncome(args, client = null) {
  return registerMovement({ ...args, direction: 'in' }, client);
}

export async function registerExpense(args, client = null) {
  return registerMovement({ ...args, direction: 'out' }, client);
}

export async function registerWithdrawal({
  withdrawalSubtype,
  movementType = 'withdrawal',
  ...args
}, client = null) {
  if (!['owner_withdrawal', 'bank_deposit'].includes(withdrawalSubtype)) {
    throw serviceError('Subtipo de retiro no soportado', 400);
  }
  return registerMovement({
    ...args,
    direction: 'out',
    movementType,
    withdrawalSubtype
  }, client);
}

export async function registerTransfer({
  schemaName,
  sourceBoxId,
  destinationBoxId,
  branchId = null,
  paymentMethod = null,
  amount = null,
  methods: requestedMethods = null,
  userId = null,
  idempotencyKey = null
}, client = null) {
  const schema = tenantSchema(schemaName);
  const methodsInput = requestedMethods == null
    ? [{ paymentMethod, amount }]
    : requestedMethods;
  if (!Array.isArray(methodsInput) || !methodsInput.length ||
      methodsInput.length > PAYMENT_METHODS.size) {
    throw serviceError('Debe ingresar entre uno y cuatro métodos de pago', 400);
  }
  const seenMethods = new Set();
  const methods = methodsInput.map(item => {
    const method = normalizePaymentMethod(item?.paymentMethod);
    if (seenMethods.has(method)) {
      throw serviceError('No se puede repetir un método de pago en la transferencia', 400);
    }
    seenMethods.add(method);
    return { paymentMethod: method, amount: toMoney(item?.amount) };
  }).sort((left, right) =>
    [...PAYMENT_METHODS].indexOf(left.paymentMethod) -
    [...PAYMENT_METHODS].indexOf(right.paymentMethod)
  );
  const transferCents = methods.reduce(
    (total, method) => total + Math.round(method.amount * 100),
    0
  );
  const money = transferCents / 100;
  const method = methods[0].paymentMethod;
  const methodsSignature = methods.map(item =>
    `${item.paymentMethod}:${Math.round(item.amount * 100)}`
  ).join('|');
  if (!sourceBoxId || !destinationBoxId || sourceBoxId === destinationBoxId) {
    throw serviceError('Las cajas origen y destino deben ser diferentes', 400);
  }
  const key = idempotencyKey == null ? null : String(idempotencyKey).trim();
  if (key !== null && (!key || key.length > 100)) {
    throw serviceError('Idempotency-Key inválida', 400);
  }

  const operation = async (ownedClient) => {
    if (key) {
      const prior = await ownedClient.query(
        `SELECT *
         FROM ${schema}.cash_central_transfers
         WHERE idempotency_key = $1
         LIMIT 1
         FOR UPDATE`,
        [key]
      );
      if (prior.rows.length) {
        const existing = prior.rows[0];
        const existingMovementResult = await ownedClient.query(
          `SELECT id, direction, payment_method, amount
           FROM ${schema}.cash_central_movements
           WHERE transfer_id = $1 AND status = 'posted'
           ORDER BY created_at ASC, id ASC`,
          [existing.id]
        );
        const existingSourceMovements = existingMovementResult.rows.filter(
          movement => movement.direction === 'out'
        );
        const existingMethods = existingSourceMovements.length
          ? existingSourceMovements.map(movement => ({
            paymentMethod: normalizePaymentMethod(movement.payment_method),
            amount: toMoney(movement.amount),
          })).sort((left, right) =>
            [...PAYMENT_METHODS].indexOf(left.paymentMethod) -
            [...PAYMENT_METHODS].indexOf(right.paymentMethod)
          )
          : [{
            paymentMethod: normalizePaymentMethod(existing.payment_method),
            amount: toMoney(existing.amount),
          }];
        const existingMethodsSignature = existingMethods.map(item =>
          `${item.paymentMethod}:${Math.round(item.amount * 100)}`
        ).join('|');
        const payload = {
          sourceBoxId,
          destinationBoxId,
          branchId: branchId == null ? null : Number(branchId),
          userId
        };
        const comparable = {
          sourceBoxId: existing.source_box_id,
          destinationBoxId: existing.destination_box_id,
          branchId: existing.source_branch_id || existing.destination_branch_id,
          userId: existing.user_id
        };
        for (const [field, value] of Object.entries(payload)) {
          if (canonical(comparable[field]) !== canonical(value)) {
            throw serviceError('La clave de idempotencia ya fue usada con otra transferencia', 409);
          }
        }
        if (existingMethodsSignature !== methodsSignature) {
          throw serviceError('La clave de idempotencia ya fue usada con otra transferencia', 409);
        }
        if (existing.status === 'completed') {
          const sourceMovementIds = existingMovementResult.rows
            .filter(movement => movement.direction === 'out')
            .map(movement => movement.id);
          const destinationMovementIds = existingMovementResult.rows
            .filter(movement => movement.direction === 'in')
            .map(movement => movement.id);
          const resolvedSourceMovementIds = sourceMovementIds.length
            ? sourceMovementIds
            : [existing.source_movement_id].filter(Boolean);
          const resolvedDestinationMovementIds = destinationMovementIds.length
            ? destinationMovementIds
            : [existing.destination_movement_id].filter(Boolean);
          return {
            transferId: existing.id,
            sourceMovementId: resolvedSourceMovementIds[0] || null,
            destinationMovementId: resolvedDestinationMovementIds[0] || null,
            sourceMovementIds: resolvedSourceMovementIds,
            destinationMovementIds: resolvedDestinationMovementIds,
            movementIds: [
              ...resolvedSourceMovementIds,
              ...resolvedDestinationMovementIds
            ],
            idempotent: true
          };
        }
        throw serviceError('La transferencia con esta clave aún no está completada', 409);
      }
    }

    const source = await getBoxById(ownedClient, schema, sourceBoxId);
    const destination = await getBoxById(ownedClient, schema, destinationBoxId);
    if (!source || source.is_active !== true ||
        !destination || destination.is_active !== true) {
      throw serviceError('Caja central origen o destino no existe/no está activa', 404);
    }

    const sourceBranchId = source.branch_id == null ? null : Number(source.branch_id);
    const destinationBranchId = destination.branch_id == null ? null : Number(destination.branch_id);
    if (branchId != null) {
      const contextBranch = Number(branchId);
      if ((sourceBranchId != null && sourceBranchId !== contextBranch) ||
          (destinationBranchId != null && destinationBranchId !== contextBranch)) {
        throw serviceError('La sucursal no coincide con las cajas de la transferencia', 400);
      }
    }

    for (const transferMethod of methods) {
      const available = await getBalance({
        schemaName,
        boxId: sourceBoxId,
        paymentMethod: transferMethod.paymentMethod,
        client: ownedClient,
      });
      if (available.balance + 1e-8 < transferMethod.amount) {
        throw serviceError(
          `Saldo insuficiente en la caja de origen para ${transferMethod.paymentMethod}; disponible: ${available.balance}`,
          409
        );
      }
    }

    const transfer = await ownedClient.query(
      `INSERT INTO ${schema}.cash_central_transfers (
         source_box_id, destination_box_id, source_branch_id, destination_branch_id,
         payment_method, amount, status, user_id, idempotency_key
       ) VALUES ($1,$2,$3,$4,$5,$6,'draft',$7,$8)
       RETURNING *`,
      [
        sourceBoxId, destinationBoxId, sourceBranchId, destinationBranchId,
        method, money, userId, key
      ]
    );
    const transferRow = transfer.rows[0];

    const sourceMovements = [];
    const destinationMovements = [];
    for (const transferMethod of methods) {
      const { paymentMethod: methodForLine, amount: amountForLine } = transferMethod;
      const sourceMovement = await registerMovementInternal(ownedClient, {
        schemaName,
        boxId: sourceBoxId,
        branchId: sourceBranchId,
        direction: 'out',
        paymentMethod: methodForLine,
        amount: amountForLine,
        movementType: 'transfer_out',
        sourceType: 'cash_central_transfer',
        sourceId: transferRow.id,
        transferId: transferRow.id,
        userId,
        idempotencyKey: key
          ? `tm:${crypto.createHash('sha256').update(`${key}:source:${methodForLine}`).digest('hex')}`
          : null
      });
      const destinationMovement = await registerMovementInternal(ownedClient, {
        schemaName,
        boxId: destinationBoxId,
        branchId: destinationBranchId,
        direction: 'in',
        paymentMethod: methodForLine,
        amount: amountForLine,
        movementType: 'transfer_in',
        sourceType: 'cash_central_transfer',
        sourceId: transferRow.id,
        transferId: transferRow.id,
        userId,
        idempotencyKey: key
          ? `tm:${crypto.createHash('sha256').update(`${key}:destination:${methodForLine}`).digest('hex')}`
          : null
      });
      sourceMovements.push(sourceMovement);
      destinationMovements.push(destinationMovement);
    }

    await ownedClient.query(
      `UPDATE ${schema}.cash_central_transfers
       SET status = 'completed',
           source_movement_id = $1,
           destination_movement_id = $2,
           completed_at = NOW()
       WHERE id = $3`,
      [
        sourceMovements[0].movementId,
        destinationMovements[0].movementId,
        transferRow.id
      ]
    );

    const sourceMovementIds = sourceMovements.map(movement => movement.movementId);
    const destinationMovementIds = destinationMovements.map(movement => movement.movementId);
    return {
      transferId: transferRow.id,
      sourceMovementId: sourceMovementIds[0],
      destinationMovementId: destinationMovementIds[0],
      sourceMovementIds,
      destinationMovementIds,
      movementIds: [...sourceMovementIds, ...destinationMovementIds],
      idempotent: false
    };
  };

  if (client) return operation(client);
  return runInTransactionWithRetry(operation);
}

export async function getBalance({
  schemaName,
  boxId,
  paymentMethod = null,
  from = null,
  to = null,
  client = null
}) {
  const schema = tenantSchema(schemaName);
  const { ownedClient, ownsTransaction } = await findOwnedClient(client);
  try {
    if (paymentMethod) {
      const method = normalizePaymentMethod(paymentMethod);
      const balance = await getMethodBalance(ownedClient, schema, boxId, method, from, to);
      return { boxId, paymentMethod: method, ...balance };
    }
    const box = await getBoxById(ownedClient, schema, boxId);
    if (!box) throw serviceError('Caja central no encontrada', 404);
    const openingBalance = Number(box.opening_balance || 0);
    const balances = {};
    let income = 0;
    let expense = 0;
    const movementTotals = await getMovementTotalsByMethod(
      ownedClient,
      schema,
      boxId,
      from,
      to
    );
    for (const method of ['cash', 'card', 'transfer', 'other']) {
      const opening = method === 'cash' ? openingBalance : 0;
      const methodIncome = movementTotals[method].income;
      const methodExpense = movementTotals[method].expense;
      const row = {
        opening,
        income: methodIncome,
        expense: methodExpense,
        balance: Math.round((opening + methodIncome - methodExpense) * 100) / 100
      };
      balances[method] = row;
      income += methodIncome;
      expense += methodExpense;
    }
    const total = Math.round((openingBalance + income - expense) * 100) / 100;
    return {
      boxId,
      openingBalance,
      byMethod: balances,
      balanceByMethod: balances,
      income,
      expense,
      total,
      totalBalance: total
    };
  } finally {
    if (ownsTransaction) ownedClient.release();
  }
}

export async function assertSufficientBranchBalance({
  schemaName,
  boxId,
  paymentMethod,
  amount,
  client
}) {
  const method = normalizePaymentMethod(paymentMethod);
  const balance = await getBalance({
    schemaName,
    boxId,
    paymentMethod: method,
    client
  });
  const required = toMoney(amount);
  if (balance.balance + 1e-8 < required) {
    const error = serviceError(
      `Saldo insuficiente en caja central de la sucursal para el método ${method}`,
      409
    );
    error.availableBalance = balance.balance;
    error.requiredAmount = required;
    throw error;
  }
  return balance;
}

export async function getMovements({
  schemaName,
  boxId = null,
  branchId = null,
  method = null,
  type = null,
  from = null,
  to = null,
  limit = 100,
  offset = 0,
  client = null
}) {
  const schema = tenantSchema(schemaName);
  const normalizedMethod = method ? normalizePaymentMethod(method) : null;
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const { ownedClient, ownsTransaction } = await findOwnedClient(client);
  try {
    let opening = 0;
    if (boxId) {
      const box = await getBoxById(ownedClient, schema, boxId);
      if (!box) throw serviceError('Caja central no encontrada', 404);
      opening = normalizedMethod == null || normalizedMethod === 'cash'
        ? Number(box.opening_balance || 0)
        : 0;
    }

    const prior = await ownedClient.query(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0)::numeric AS delta
       FROM ${schema}.cash_central_movements
       WHERE status = 'posted'
         AND id IN (
           SELECT id
           FROM ${schema}.cash_central_movements
           WHERE status = 'posted'
             AND ($1::uuid IS NULL OR box_id = $1)
             AND ($2::integer IS NULL OR branch_id = $2)
             AND ($3::text IS NULL OR payment_method = $3)
             AND ($4::text IS NULL OR movement_type = $4)
             AND ($5::timestamptz IS NULL OR created_at >= $5::timestamptz)
             AND ($6::timestamptz IS NULL OR created_at <= $6::timestamptz)
           ORDER BY created_at ASC, id ASC
           LIMIT $7
         )`,
      [boxId, branchId, normalizedMethod, type, from, to, safeOffset]
    );
    const priorDelta = Number(prior.rows[0]?.delta || 0);

    const result = await ownedClient.query(
      `SELECT movement.*,
              COALESCE(
                NULLIF(BTRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''),
                NULLIF(u.email, ''),
                NULLIF(BTRIM(CONCAT_WS(' ', u_public.first_name, u_public.last_name)), ''),
                NULLIF(u_public.email, '')
              ) AS user_name
       FROM ${schema}.cash_central_movements AS movement
       LEFT JOIN ${schema}.cash_register_closing AS closing
         ON closing.id::text = COALESCE(
           movement.closing_id::text,
           CASE
             WHEN movement.source_type = 'cash_register_closing' THEN movement.source_id
           END
         )
       LEFT JOIN ${schema}.users AS u
         ON u.id::text = COALESCE(
           CASE
             WHEN movement.source_type = 'cash_register_closing'
               THEN closing.closing_user_id::text
           END,
           movement.user_id::text,
           closing.closing_user_id::text,
           closing.closing_user_id_legacy
         )
       LEFT JOIN public.users AS u_public
         ON u_public.id::text = COALESCE(
           CASE
             WHEN movement.source_type = 'cash_register_closing'
               THEN closing.closing_user_id::text
           END,
           movement.user_id::text,
           closing.closing_user_id::text,
           closing.closing_user_id_legacy
         )
       WHERE movement.status = 'posted'
         AND ($1::uuid IS NULL OR movement.box_id = $1)
         AND ($2::integer IS NULL OR movement.branch_id = $2)
         AND ($3::text IS NULL OR movement.payment_method = $3)
         AND ($4::text IS NULL OR movement.movement_type = $4)
         AND ($5::timestamptz IS NULL OR movement.created_at >= $5::timestamptz)
         AND ($6::timestamptz IS NULL OR movement.created_at <= $6::timestamptz)
       ORDER BY movement.created_at ASC, movement.id ASC
       LIMIT $7 OFFSET $8`,
      [boxId, branchId, normalizedMethod, type, from, to, safeLimit, safeOffset]
    );

    let running = opening + priorDelta;
    const movements = result.rows.map(row => {
      running += row.direction === 'in' ? Number(row.amount) : -Number(row.amount);
      return { ...row, accumulated_balance: Math.round(running * 100) / 100 };
    });
    return { movements, limit: safeLimit, offset: safeOffset };
  } finally {
    if (ownsTransaction) ownedClient.release();
  }
}

function countedByMethodMap(countedByMethod) {
  if (
    countedByMethod == null ||
    typeof countedByMethod !== 'object' ||
    (!Array.isArray(countedByMethod) && Object.getPrototypeOf(countedByMethod) !== Object.prototype)
  ) {
    throw serviceError('countedByMethod debe ser un objeto o arreglo de conteos', 400);
  }
  const result = { cash: 0, card: 0, transfer: 0, other: 0 };
  const seenMethods = new Set();
  const addCount = (key, value) => {
    const method = normalizePaymentMethod(key);
    if (!PAYMENT_METHODS.has(method)) {
      throw serviceError(`Método de conteo no soportado: ${method}`, 400);
    }
    if (seenMethods.has(method)) {
      throw serviceError(`Método de conteo duplicado: ${method}`, 400);
    }
    result[method] = toCount(value, `El conteo de ${method}`);
    seenMethods.add(method);
  };

  if (Array.isArray(countedByMethod)) {
    for (const row of countedByMethod) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw serviceError('Cada fila de countedByMethod debe ser un objeto', 400);
      }
      addCount(
        row.paymentMethod ?? row.payment_method,
        row.countedAmount ?? row.counted_amount
      );
    }
    return result;
  }
  for (const [key, value] of Object.entries(countedByMethod || {})) {
    addCount(key, value);
  }
  return result;
}

export async function createReconciliation({
  schemaName,
  boxId,
  branchId = null,
  scopeType,
  periodFrom,
  periodTo,
  countedByMethod,
  userId = null,
  notes = null
}, client = null) {
  const schema = tenantSchema(schemaName);
  if (!['journey', 'daily', 'period', 'closing'].includes(scopeType)) {
    throw serviceError('Tipo de conciliación no soportado', 400);
  }
  if (!periodFrom || !periodTo || new Date(periodFrom) > new Date(periodTo)) {
    throw serviceError('Período de conciliación inválido', 400);
  }
  const counted = countedByMethodMap(countedByMethod);

  const operation = async (ownedClient) => {
    const box = await getBoxById(ownedClient, schema, boxId);
    if (!box || box.is_active !== true) {
      throw serviceError('Caja central no existe o no está activa', 404);
    }
    if (box.scope_type === 'business' && branchId != null) {
      throw serviceError('La conciliación BUSINESS no debe tener sucursal', 400);
    }
    if (box.scope_type === 'branch' &&
        (branchId == null || Number(branchId) !== Number(box.branch_id))) {
      throw serviceError('La sucursal no coincide con la caja central', 400);
    }

    const openingByMethod = await getReconciliationOpeningByMethod(
      ownedClient,
      schema,
      box
    );
    const movementTotals = await getMovementTotalsByMethod(
      ownedClient,
      schema,
      boxId,
      periodFrom,
      periodTo
    );

    const insert = await ownedClient.query(
      `INSERT INTO ${schema}.cash_central_reconciliations (
         box_id, branch_id, scope_type, period_from, period_to,
         opening_balance, expected_balance, counted_balance, difference,
         status, notes
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10)
       RETURNING *`,
      [
        boxId,
        branchId == null ? null : Number(branchId),
        scopeType,
        periodFrom,
        periodTo,
        0,
        0,
        0,
        0,
        notes
      ]
    );
    const reconciliation = insert.rows[0];
    let openingTotal = 0;
    let expectedTotal = 0;
    let countedTotal = 0;

    for (const method of ['cash', 'card', 'transfer', 'other']) {
      const openingAmount = openingByMethod[method];
      const { income, expense } = movementTotals[method];
      const expectedAmount = Math.round((openingAmount + income - expense) * 100) / 100;
      const countedAmount = counted[method] == null ? 0 : counted[method];
      const difference = Math.round((countedAmount - expectedAmount) * 100) / 100;
      await ownedClient.query(
        `INSERT INTO ${schema}.cash_central_reconciliation_methods (
           reconciliation_id, payment_method, opening_amount,
           expected_amount, counted_amount, difference
         ) VALUES ($1,$2,$3,$4,$5,$6)`,
        [reconciliation.id, method, openingAmount, expectedAmount, countedAmount, difference]
      );
      openingTotal += openingAmount;
      expectedTotal += expectedAmount;
      countedTotal += countedAmount;
    }
    openingTotal = Math.round(openingTotal * 100) / 100;
    expectedTotal = Math.round(expectedTotal * 100) / 100;
    countedTotal = Math.round(countedTotal * 100) / 100;
    const difference = Math.round((countedTotal - expectedTotal) * 100) / 100;
    await ownedClient.query(
      `UPDATE ${schema}.cash_central_reconciliations
       SET opening_balance = $1,
           expected_balance = $2,
           counted_balance = $3,
           difference = $4
       WHERE id = $5
       RETURNING *`,
      [openingTotal, expectedTotal, countedTotal, difference, reconciliation.id]
    );
    return {
      reconciliationId: reconciliation.id,
      openingBalance: openingTotal,
      expectedBalance: expectedTotal,
      countedBalance: countedTotal,
      difference,
      status: 'draft'
    };
  };

  if (client) return operation(client);
  return runInTransactionWithRetry(operation);
}

async function getClosedReconciliationActivity(
  ownedClient,
  schema,
  { branchId, periodFrom, periodTo }
) {
  const result = await ownedClient.query(
    `SELECT
       (
         SELECT COUNT(*)::integer
         FROM ${schema}.cash_register_closing c
         WHERE ($1::integer IS NULL OR c.branch_id = $1)
           AND c.closing_date BETWEEN
             ($2::timestamptz AT TIME ZONE 'America/Guayaquil')::date
             AND ($3::timestamptz AT TIME ZONE 'America/Guayaquil')::date
           AND (
             c.central_posted_at IS NOT NULL
             OR c.central_post_status = 'posted'
           )
       ) AS consolidated_closings,
       (
         SELECT COUNT(*)::integer
         FROM ${schema}.cash_register_journals j
         WHERE ($1::integer IS NULL OR j.branch_id = $1)
           AND j.journey_date BETWEEN
             ($2::timestamptz AT TIME ZONE 'America/Guayaquil')::date
             AND ($3::timestamptz AT TIME ZONE 'America/Guayaquil')::date
           AND j.status = 'completed'
       ) AS completed_journeys`,
    [branchId == null ? null : Number(branchId), periodFrom, periodTo]
  );
  const row = result.rows[0] || {};
  const consolidatedClosings = Number(row.consolidated_closings) || 0;
  const completedJourneys = Number(row.completed_journeys) || 0;
  return {
    consolidatedClosings,
    completedJourneys,
    total: consolidatedClosings + completedJourneys,
  };
}

export async function updateReconciliation({
  schemaName,
  reconciliationId,
  periodFrom,
  periodTo,
  countedByMethod,
  notes = null,
  reason,
  userId,
  userLabel = null,
  confirmClosedImpact = false,
}, client = null) {
  const schema = tenantSchema(schemaName);
  if (!periodFrom || !periodTo || new Date(periodFrom) > new Date(periodTo)) {
    throw serviceError('Período de conciliación inválido', 400);
  }
  const counted = countedByMethodMap(countedByMethod);
  const normalizedNotes = typeof notes === 'string' && notes.trim()
    ? notes.trim()
    : null;
  const normalizedReason = typeof reason === 'string' ? reason.trim() : '';
  if (normalizedReason.length < 3 || normalizedReason.length > 500) {
    throw serviceError('Indique un motivo de edición de 3 a 500 caracteres', 400);
  }
  if (!userId) throw serviceError('Usuario autenticado requerido', 401);

  const operation = async (ownedClient) => {
    const currentResult = await ownedClient.query(
      `SELECT *
       FROM ${schema}.cash_central_reconciliations
       WHERE id = $1
       FOR UPDATE`,
      [reconciliationId]
    );
    if (!currentResult.rows.length) {
      throw serviceError('Conciliación no encontrada', 404);
    }
    const current = currentResult.rows[0];
    if (!['draft', 'confirmed'].includes(current.status)) {
      throw serviceError('La conciliación no se puede editar en su estado actual', 409);
    }
    const currentMethodsResult = await ownedClient.query(
      `SELECT payment_method, opening_amount, expected_amount,
              counted_amount, difference
       FROM ${schema}.cash_central_reconciliation_methods
       WHERE reconciliation_id = $1
       ORDER BY payment_method
       FOR UPDATE`,
      [reconciliationId]
    );
    const currentMethods = currentMethodsResult.rows;
    const currentCounted = Object.fromEntries(currentMethods.map(method => [
      normalizePaymentMethod(method.payment_method),
      Number(method.counted_amount) || 0,
    ]));
    const canonicalDate = value => {
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
    };
    const sameInputs = canonicalDate(current.period_from) === canonicalDate(periodFrom) &&
      canonicalDate(current.period_to) === canonicalDate(periodTo) &&
      (current.notes || null) === normalizedNotes &&
      ['cash', 'card', 'transfer', 'other']
        .every(method => (currentCounted[method] || 0) === counted[method]);
    if (sameInputs) {
      throw serviceError('No hay cambios para guardar', 400);
    }

    const previousPeriodActivity = await getClosedReconciliationActivity(
      ownedClient,
      schema,
      {
        branchId: current.branch_id,
        periodFrom: current.period_from,
        periodTo: current.period_to,
      }
    );
    const proposedPeriodActivity = await getClosedReconciliationActivity(
      ownedClient,
      schema,
      {
        branchId: current.branch_id,
        periodFrom,
        periodTo,
      }
    );
    const closedActivity = {
      previousPeriod: previousPeriodActivity,
      proposedPeriod: proposedPeriodActivity,
      total: Math.max(previousPeriodActivity.total, proposedPeriodActivity.total),
    };
    if (closedActivity.total > 0 && confirmClosedImpact !== true) {
      throw serviceError(
        `El período anterior tiene ${previousPeriodActivity.consolidatedClosings} cierre(s) consolidado(s) y ${previousPeriodActivity.completedJourneys} jornada(s) completada(s); el nuevo período tiene ${proposedPeriodActivity.consolidatedClosings} cierre(s) y ${proposedPeriodActivity.completedJourneys} jornada(s). Confirme antes de aplicar el ajuste.`,
        409,
        'RECONCILIATION_CLOSED_ACTIVITY',
        closedActivity
      );
    }

    const box = await getBoxById(ownedClient, schema, current.box_id);
    if (!box) throw serviceError('Caja central de la conciliación no encontrada', 404);
    const openingByMethod = await getReconciliationOpeningByMethod(
      ownedClient,
      schema,
      box,
      {
        excludeReconciliationId: reconciliationId,
        beforePeriodFrom: periodFrom,
      }
    );
    const movementTotals = await getMovementTotalsByMethod(
      ownedClient,
      schema,
      current.box_id,
      periodFrom,
      periodTo
    );

    const nextMethods = [];
    for (const method of ['cash', 'card', 'transfer', 'other']) {
      const openingAmount = openingByMethod[method];
      const { income, expense } = movementTotals[method];
      const expectedAmount = Math.round((openingAmount + income - expense) * 100) / 100;
      const countedAmount = counted[method];
      const difference = Math.round((countedAmount - expectedAmount) * 100) / 100;
      nextMethods.push({
        paymentMethod: method,
        openingAmount,
        expectedAmount,
        countedAmount,
        difference,
      });
      await ownedClient.query(
        `INSERT INTO ${schema}.cash_central_reconciliation_methods (
           reconciliation_id, payment_method, opening_amount,
           expected_amount, counted_amount, difference
         ) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (reconciliation_id, payment_method)
         DO UPDATE SET opening_amount = EXCLUDED.opening_amount,
                       expected_amount = EXCLUDED.expected_amount,
                       counted_amount = EXCLUDED.counted_amount,
                       difference = EXCLUDED.difference`,
        [
          reconciliationId,
          method,
          openingAmount,
          expectedAmount,
          countedAmount,
          difference,
        ]
      );
    }
    const openingBalance = Math.round(
      nextMethods.reduce((sum, method) => sum + method.openingAmount, 0) * 100
    ) / 100;
    const expectedBalance = Math.round(
      nextMethods.reduce((sum, method) => sum + method.expectedAmount, 0) * 100
    ) / 100;
    const countedBalance = Math.round(
      nextMethods.reduce((sum, method) => sum + method.countedAmount, 0) * 100
    ) / 100;
    const difference = Math.round((countedBalance - expectedBalance) * 100) / 100;
    const nextStatus = current.status === 'draft' ? 'draft' : 'adjusted';
    const previousValues = {
      status: current.status,
      periodFrom: current.period_from,
      periodTo: current.period_to,
      openingBalance: Number(current.opening_balance),
      expectedBalance: Number(current.expected_balance),
      countedBalance: Number(current.counted_balance),
      difference: Number(current.difference),
      notes: current.notes,
      methods: currentMethods.map(method => ({
        paymentMethod: normalizePaymentMethod(method.payment_method),
        openingAmount: Number(method.opening_amount),
        expectedAmount: Number(method.expected_amount),
        countedAmount: Number(method.counted_amount),
        difference: Number(method.difference),
      })),
    };
    const newValues = {
      status: nextStatus,
      periodFrom,
      periodTo,
      openingBalance,
      expectedBalance,
      countedBalance,
      difference,
      notes: normalizedNotes,
      methods: nextMethods,
    };

    await ownedClient.query(
      `UPDATE ${schema}.cash_central_reconciliations
       SET period_from = $1,
           period_to = $2,
           opening_balance = $3,
           expected_balance = $4,
           counted_balance = $5,
           difference = $6,
           status = $7,
           notes = $8
       WHERE id = $9`,
      [
        periodFrom,
        periodTo,
        openingBalance,
        expectedBalance,
        countedBalance,
        difference,
        nextStatus,
        normalizedNotes,
        reconciliationId,
      ]
    );
    const audit = await ownedClient.query(
      `INSERT INTO ${schema}.cash_central_reconciliation_adjustments (
         reconciliation_id, changed_by, changed_by_label, reason,
         previous_values, new_values, closed_activity
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb)
       RETURNING id, changed_at`,
      [
        reconciliationId,
        userId,
        userLabel || String(userId),
        normalizedReason,
        JSON.stringify(previousValues),
        JSON.stringify(newValues),
        JSON.stringify(closedActivity),
      ]
    );
    return {
      reconciliationId,
      adjustmentId: audit.rows[0]?.id || null,
      status: nextStatus,
      openingBalance,
      expectedBalance,
      countedBalance,
      difference,
      closedActivity,
    };
  };
  if (client) return operation(client);
  return runInTransactionWithRetry(operation);
}

export async function confirmReconciliation({
  schemaName,
  reconciliationId,
  userId
}, client = null) {
  const schema = tenantSchema(schemaName);
  const operation = async (ownedClient) => {
    const current = await ownedClient.query(
      `SELECT *
       FROM ${schema}.cash_central_reconciliations
       WHERE id = $1
       FOR UPDATE`,
      [reconciliationId]
    );
    if (!current.rows.length) {
      throw serviceError('Conciliación no encontrada', 404);
    }
    if (current.rows[0].status === 'confirmed') {
      return {
        reconciliationId,
        status: 'confirmed',
        confirmedAt: current.rows[0].confirmed_at,
        confirmedBy: current.rows[0].confirmed_by,
        idempotent: true
      };
    }
    if (current.rows[0].status !== 'draft') {
      throw serviceError('La conciliación no puede confirmarse en su estado actual', 409);
    }
    const updated = await ownedClient.query(
      `UPDATE ${schema}.cash_central_reconciliations
       SET status = 'confirmed',
           confirmed_at = NOW(),
           confirmed_by = $1
       WHERE id = $2
       RETURNING *`,
      [userId || null, reconciliationId]
    );
    return {
      reconciliationId,
      status: 'confirmed',
      confirmedAt: updated.rows[0].confirmed_at,
      confirmedBy: updated.rows[0].confirmed_by,
      idempotent: false
    };
  };
  if (client) return operation(client);
  return runInTransactionWithRetry(operation);
}

export async function getBranchReconciliation({
  schemaName,
  branchId,
  from,
  to,
  client = null
}) {
  const box = await resolveBox({
    schemaName,
    scope: 'branch',
    branchId,
    client
  });
  const balance = await getReconciliationPeriodBalance({
    schemaName,
    box,
    from,
    to,
    client
  });
  return {
    scopeType: 'branch',
    branchId: Number(branchId),
    box,
    balance,
    fifoUtility: null
  };
}

export async function getBusinessReconciliation({
  schemaName,
  from,
  to,
  client = null
}) {
  const box = await resolveBox({
    schemaName,
    scope: 'business',
    client
  });
  const balance = await getReconciliationPeriodBalance({
    schemaName,
    box,
    from,
    to,
    client
  });
  return {
    scopeType: 'business',
    branchId: null,
    box,
    balance,
    fifoUtility: null
  };
}

export async function getBusinessConsolidated({
  schemaName,
  from,
  to,
  branchId = null,
  method = null,
  client = null,
  getProfitTotals = getPeriodProfitTotals,
}) {
  const schema = tenantSchema(schemaName);
  if (!from || !to) {
    throw serviceError('Las fechas desde y hasta son requeridas', 400);
  }
  if (from > to) {
    throw serviceError('La fecha desde no puede ser posterior a la fecha hasta', 400);
  }
  const selectedMethod = method == null || method === ''
    ? null
    : normalizePaymentMethod(method);
  const { ownedClient, ownsTransaction } = await findOwnedClient(client);

  try {
    const { rows: boxes } = await ownedClient.query(
      `SELECT b.id, b.scope_type, b.branch_id, b.code, b.name,
              b.opening_balance, br.name AS branch_name
       FROM ${schema}.cash_central_boxes b
       LEFT JOIN ${schema}.branches br ON br.id = b.branch_id
       WHERE b.is_active = TRUE
         AND ($1::integer IS NULL
           OR b.scope_type = 'business'
           OR b.branch_id = $1)
       ORDER BY CASE WHEN b.scope_type = 'business' THEN 0 ELSE 1 END,
                b.branch_id, b.code`,
      [branchId]
    );
    const boxIds = boxes.map(box => box.id);
    const movementRows = boxIds.length
      ? (await ownedClient.query(
        `SELECT box_id, payment_method,
                COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE 0 END), 0)::numeric AS income,
                COALESCE(SUM(CASE WHEN direction = 'out' THEN amount ELSE 0 END), 0)::numeric AS expense,
                COALESCE(SUM(CASE
                  WHEN direction = 'in'
                    AND movement_type NOT IN ('transfer_in', 'transfer_out')
                  THEN amount ELSE 0 END), 0)::numeric AS operating_in,
                COALESCE(SUM(CASE
                  WHEN direction = 'out'
                    AND movement_type NOT IN ('transfer_in', 'transfer_out')
                  THEN amount ELSE 0 END), 0)::numeric AS operating_out,
                COALESCE(SUM(CASE
                  WHEN direction = 'in' AND movement_type = 'transfer_in'
                  THEN amount ELSE 0 END), 0)::numeric AS internal_transfer_in,
                COALESCE(SUM(CASE
                  WHEN direction = 'out' AND movement_type = 'transfer_out'
                  THEN amount ELSE 0 END), 0)::numeric AS internal_transfer_out
         FROM ${schema}.cash_central_movements
         WHERE box_id = ANY($1::uuid[])
           AND status = 'posted'
           AND (created_at AT TIME ZONE 'America/Guayaquil')::date
             BETWEEN $2::date AND $3::date
         GROUP BY box_id, payment_method`,
        [boxIds, from, to]
      )).rows
      : [];
    const openingRows = boxIds.length
      ? (await ownedClient.query(
        `WITH latest AS (
           SELECT DISTINCT ON (r.box_id) r.id, r.box_id
           FROM ${schema}.cash_central_reconciliations r
           WHERE r.box_id = ANY($1::uuid[])
             AND r.status = 'confirmed'
             AND (r.period_to AT TIME ZONE 'America/Guayaquil')::date < $2::date
           ORDER BY r.box_id, r.period_to DESC,
                    r.confirmed_at DESC NULLS LAST, r.created_at DESC
         )
         SELECT latest.box_id, m.payment_method, m.counted_amount
         FROM latest
         JOIN ${schema}.cash_central_reconciliation_methods m
           ON m.reconciliation_id = latest.id`,
        [boxIds, from]
      )).rows
      : [];
    const reconciliationRows = boxIds.length
      ? (await ownedClient.query(
        `WITH latest AS (
           SELECT DISTINCT ON (r.box_id) r.*
           FROM ${schema}.cash_central_reconciliations r
           WHERE r.box_id = ANY($1::uuid[])
             AND (r.period_from AT TIME ZONE 'America/Guayaquil')::date = $2::date
             AND (r.period_to AT TIME ZONE 'America/Guayaquil')::date = $3::date
           ORDER BY r.box_id, r.created_at DESC, r.id DESC
         )
         SELECT r.id, r.box_id, r.status, r.period_from, r.period_to,
                r.expected_balance, r.counted_balance, r.difference,
                COALESCE(
                  json_agg(json_build_object(
                    'payment_method', m.payment_method,
                    'counted_amount', m.counted_amount,
                    'difference', m.difference
                  )) FILTER (WHERE m.id IS NOT NULL),
                  '[]'::json
                ) AS methods
         FROM latest r
         LEFT JOIN ${schema}.cash_central_reconciliation_methods m
           ON m.reconciliation_id = r.id
         GROUP BY r.id, r.box_id, r.status, r.period_from, r.period_to,
                  r.expected_balance, r.counted_balance, r.difference`,
        [boxIds, from, to]
      )).rows
      : [];

    const openingsByBox = new Map();
    for (const row of openingRows) {
      if (!openingsByBox.has(row.box_id)) {
        openingsByBox.set(row.box_id, { cash: 0, card: 0, transfer: 0, other: 0 });
      }
      openingsByBox.get(row.box_id)[normalizePaymentMethod(row.payment_method)] =
        Number(row.counted_amount) || 0;
    }
    const movementByBox = new Map();
    for (const row of movementRows) {
      if (!movementByBox.has(row.box_id)) {
        movementByBox.set(row.box_id, {});
      }
      const paymentMethod = normalizePaymentMethod(row.payment_method);
      movementByBox.get(row.box_id)[paymentMethod] = {
        income: Number(row.income) || 0,
        expense: Number(row.expense) || 0,
        operatingIn: Number(row.operating_in) || 0,
        operatingOut: Number(row.operating_out) || 0,
        internalTransferIn: Number(row.internal_transfer_in) || 0,
        internalTransferOut: Number(row.internal_transfer_out) || 0,
      };
    }
    const reconciliationByBox = new Map(
      reconciliationRows.map(row => [row.box_id, row])
    );
    const methodsToInclude = selectedMethod
      ? [selectedMethod]
      : ['cash', 'card', 'transfer', 'other'];
    const consolidatedBoxes = boxes.map(box => {
      const openingByMethod = openingsByBox.get(box.id) || {
        cash: Number(box.opening_balance) || 0,
        card: 0,
        transfer: 0,
        other: 0,
      };
      const movements = movementByBox.get(box.id) || {};
      const reconciliation = reconciliationByBox.get(box.id) || null;
      const reconciledMethods = new Map(
        (reconciliation?.methods || []).map(item => [
          normalizePaymentMethod(item.payment_method),
          item,
        ])
      );
      const byMethod = methodsToInclude.map(paymentMethod => {
        const opening = Number(openingByMethod[paymentMethod]) || 0;
        const movement = movements[paymentMethod] || {};
        const income = Number(movement.income) || 0;
        const expense = Number(movement.expense) || 0;
        const operatingIn = Number(movement.operatingIn) || 0;
        const operatingOut = Number(movement.operatingOut) || 0;
        const internalTransferIn = Number(movement.internalTransferIn) || 0;
        const internalTransferOut = Number(movement.internalTransferOut) || 0;
        const expected = Math.round((opening + income - expense) * 100) / 100;
        const reconciledMethod = reconciledMethods.get(paymentMethod);
        const isConfirmed = reconciliation?.status === 'confirmed';
        return {
          paymentMethod,
          opening,
          income,
          expense,
          grossIn: income,
          grossOut: expense,
          operatingIn,
          operatingOut,
          internalTransferIn,
          internalTransferOut,
          internalTransferNet: Math.round(
            (internalTransferIn - internalTransferOut) * 100
          ) / 100,
          expected,
          counted: isConfirmed
            ? Number(reconciledMethod?.counted_amount) || 0
            : null,
          difference: isConfirmed
            ? Number(reconciledMethod?.difference) || 0
            : null,
        };
      });
      return {
        boxId: box.id,
        scopeType: box.scope_type,
        branchId: box.branch_id == null ? null : Number(box.branch_id),
        branchName: box.branch_name || null,
        code: box.code,
        name: box.name,
        opening_balance: Number(box.opening_balance) || 0,
        reconciliation: reconciliation
          ? {
            id: reconciliation.id,
            status: reconciliation.status,
            periodFrom: reconciliation.period_from,
            periodTo: reconciliation.period_to,
          }
          : null,
        methods: byMethod,
      };
    });

    const everyBoxConfirmed = consolidatedBoxes.length > 0 &&
      consolidatedBoxes.every(box => box.reconciliation?.status === 'confirmed');
    const totalsByMethod = Object.fromEntries(methodsToInclude.map(paymentMethod => {
      const rows = consolidatedBoxes
        .map(box => box.methods.find(item => item.paymentMethod === paymentMethod))
        .filter(Boolean);
      return [paymentMethod, {
        opening: Math.round(rows.reduce((sum, row) => sum + row.opening, 0) * 100) / 100,
        income: Math.round(rows.reduce((sum, row) => sum + row.income, 0) * 100) / 100,
        expense: Math.round(rows.reduce((sum, row) => sum + row.expense, 0) * 100) / 100,
        grossIn: Math.round(rows.reduce((sum, row) => sum + row.grossIn, 0) * 100) / 100,
        grossOut: Math.round(rows.reduce((sum, row) => sum + row.grossOut, 0) * 100) / 100,
        operatingIn: Math.round(rows.reduce((sum, row) => sum + row.operatingIn, 0) * 100) / 100,
        operatingOut: Math.round(rows.reduce((sum, row) => sum + row.operatingOut, 0) * 100) / 100,
        internalTransferIn: Math.round(rows.reduce((sum, row) => sum + row.internalTransferIn, 0) * 100) / 100,
        internalTransferOut: Math.round(rows.reduce((sum, row) => sum + row.internalTransferOut, 0) * 100) / 100,
        internalTransferNet: Math.round(rows.reduce((sum, row) => sum + row.internalTransferNet, 0) * 100) / 100,
        expected: Math.round(rows.reduce((sum, row) => sum + row.expected, 0) * 100) / 100,
        counted: everyBoxConfirmed
          ? Math.round(rows.reduce((sum, row) => sum + (row.counted || 0), 0) * 100) / 100
          : null,
        difference: everyBoxConfirmed
          ? Math.round(rows.reduce((sum, row) => sum + (row.difference || 0), 0) * 100) / 100
          : null,
      }];
    }));
    const total = Object.values(totalsByMethod).reduce((result, values) => ({
      opening: Math.round((result.opening + values.opening) * 100) / 100,
      income: Math.round((result.income + values.income) * 100) / 100,
      expense: Math.round((result.expense + values.expense) * 100) / 100,
      grossIn: Math.round((result.grossIn + values.grossIn) * 100) / 100,
      grossOut: Math.round((result.grossOut + values.grossOut) * 100) / 100,
      operatingIn: Math.round((result.operatingIn + values.operatingIn) * 100) / 100,
      operatingOut: Math.round((result.operatingOut + values.operatingOut) * 100) / 100,
      internalTransferIn: Math.round((result.internalTransferIn + values.internalTransferIn) * 100) / 100,
      internalTransferOut: Math.round((result.internalTransferOut + values.internalTransferOut) * 100) / 100,
      internalTransferNet: Math.round((result.internalTransferNet + values.internalTransferNet) * 100) / 100,
      expected: Math.round((result.expected + values.expected) * 100) / 100,
      counted: everyBoxConfirmed
        ? Math.round((result.counted + values.counted) * 100) / 100
        : null,
      difference: everyBoxConfirmed
        ? Math.round((result.difference + values.difference) * 100) / 100
        : null,
    }), {
      opening: 0,
      income: 0,
      expense: 0,
      grossIn: 0,
      grossOut: 0,
      operatingIn: 0,
      operatingOut: 0,
      internalTransferIn: 0,
      internalTransferOut: 0,
      internalTransferNet: 0,
      expected: 0,
      counted: everyBoxConfirmed ? 0 : null,
      difference: everyBoxConfirmed ? 0 : null,
    });
    const dbQuery = ownedClient.query.bind(ownedClient);
    const fifoUtility = await getProfitTotals({
      schemaName,
      from,
      to,
      branchId,
      dbQuery,
    });

    return {
      scopeType: 'business',
      from,
      to,
      filters: { branchId, method: selectedMethod },
      boxes: consolidatedBoxes,
      totals: { byMethod: totalsByMethod, total },
      transferRule: 'Las transferencias internas se compensan; no cambian el total empresa cuando ambos lados están incluidos. Con filtro de sucursal uno de los lados puede quedar fuera del alcance.',
      fifoUtility,
    };
  } finally {
    if (ownsTransaction) ownedClient.release();
  }
}

export async function voidMovement({
  schemaName,
  movementId,
  userId = null,
  notes = null
}, client = null) {
  const schema = tenantSchema(schemaName);
  const operation = async (ownedClient) => {
    const current = await ownedClient.query(
      `SELECT *
       FROM ${schema}.cash_central_movements
       WHERE id = $1
       FOR UPDATE`,
      [movementId]
    );
    if (!current.rows.length) {
      throw serviceError('Movimiento no encontrado', 404);
    }
    const movement = current.rows[0];
    if (movement.transfer_id) {
      throw serviceError(
        'No se puede anular un movimiento de transferencia sin anular el par completo',
        409
      );
    }
    if (movement.status === 'voided') {
      return {
        movementId,
        status: 'voided',
        idempotent: true
      };
    }
    if (movement.status !== 'posted') {
      throw serviceError('El movimiento no puede marcarse como voided', 409);
    }
    await ownedClient.query(
      `UPDATE ${schema}.cash_central_movements
       SET status = 'voided',
           voided_at = NOW(),
           voided_by = $1,
           notes = CASE
             WHEN $2::text IS NULL THEN notes
             ELSE CONCAT(COALESCE(notes, ''), CASE WHEN notes IS NULL THEN '' ELSE chr(10) END, $2)
           END
       WHERE id = $3`,
      [userId || null, notes, movementId]
    );
    return {
      movementId,
      status: 'voided',
      idempotent: false
    };
  };
  if (client) return operation(client);
  return runInTransactionWithRetry(operation);
}
