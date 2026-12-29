import { applyMovement } from './inventoryStockService.js';
import {
  consumeFifoLots,
  persistInventoryMovementFifoAllocations
} from './fifoService.js';
import { quoteTenantSchema } from '../utils/tenantSchema.js';
import {
  normalizePaymentMethod,
  resolveBox,
  registerIncome
} from './cashCentralService.js';

function journalError(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function isRosterComplete(participants) {
  return Array.isArray(participants) &&
    participants.length > 0 &&
    participants.every(participant =>
      participant.status === 'closed' || participant.status === 'excluded'
    );
}

export async function getOrCreateJourney(client, {
  schemaName,
  branchId,
  journeyDate,
  emissionPointId = null,
  userId = null
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw journalError('Invalid tenant schema', 400);

  await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
    [schemaName, `${branchId}:${journeyDate}`]
  );

  let result = await client.query(
    `SELECT *
     FROM ${schema}.cash_register_journals
     WHERE branch_id = $1 AND journey_date = $2
     FOR UPDATE`,
    [branchId, journeyDate]
  );

  let journey = result.rows[0] || null;
  if (!journey) {
    const rosterResult = await client.query(
      `SELECT ep.id
       FROM ${schema}.emission_points ep
       JOIN ${schema}.branches b ON b.id = ep.branch_id
       WHERE ep.branch_id = $1
         AND ep.active = TRUE
         AND b.active = TRUE
       ORDER BY ep.id`,
      [branchId]
    );
    const roster = rosterResult.rows.map(row => Number(row.id));
    if (roster.length === 0) {
      throw journalError('La sucursal no tiene cajas habilitadas', 409);
    }

    result = await client.query(
      `INSERT INTO ${schema}.cash_register_journals
         (branch_id, journey_date, status, roster, snapshot)
       VALUES ($1, $2, 'pending', $3::jsonb, $4::jsonb)
       RETURNING *`,
      [
        branchId,
        journeyDate,
        JSON.stringify(roster),
        JSON.stringify({
          frozen_at: new Date().toISOString(),
          opened_by: userId,
          emission_point_id: emissionPointId
        })
      ]
    );
    journey = result.rows[0];
  }

  const frozenRoster = Array.isArray(journey.roster)
    ? journey.roster.map(Number)
    : [];
  for (const pointId of frozenRoster) {
    await client.query(
      `INSERT INTO ${schema}.cash_register_journal_participants
         (journal_id, emission_point_id, opened_by, status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (journal_id, emission_point_id) DO NOTHING`,
      [journey.id, pointId, userId]
    );
  }
  await client.query(
    `UPDATE ${schema}.cash_register_journals
     SET updated_at = NOW()
     WHERE id = $1`,
    [journey.id]
  );
  return journey;
}

export async function assertCashSessionMayOpen(client, {
  schemaName,
  journeyId,
  branchId,
  emissionPointId
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw journalError('Invalid tenant schema', 400);

  await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
    [schemaName, `cash-point:${branchId}:${emissionPointId}`]
  );

  const journeyResult = await client.query(
    `SELECT status
     FROM ${schema}.cash_register_journals
     WHERE id = $1
     FOR UPDATE`,
    [journeyId]
  );
  const journey = journeyResult.rows[0];
  if (!journey) throw journalError('Jornada no encontrada', 404);
  if (journey.status === 'running') {
    throw journalError('La consolidación de jornada está en curso');
  }

  const participantResult = await client.query(
    `SELECT status
     FROM ${schema}.cash_register_journal_participants
     WHERE journal_id = $1 AND emission_point_id = $2
     FOR UPDATE`,
    [journeyId, emissionPointId]
  );
  const participant = participantResult.rows[0];
  if (!participant) {
    throw journalError('El punto de emisión no pertenece al roster de esta jornada');
  }

  const openSession = await client.query(
    `SELECT id
     FROM ${schema}.cash_register_sessions
     WHERE branch_id = $1
       AND emission_point_id = $2
       AND status = 'open'
     LIMIT 1
     FOR UPDATE`,
    [branchId, emissionPointId]
  );
  if (openSession.rows.length) {
    throw journalError('Ya existe una caja abierta en este punto de emisión');
  }
}

export async function bindSessionToParticipant(client, {
  schemaName,
  journeyId,
  emissionPointId,
  sessionId,
  openedBy
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw journalError('Invalid tenant schema', 400);
  const result = await client.query(
    `UPDATE ${schema}.cash_register_journal_participants
     SET session_id = $1,
         opened_by = $2,
         status = 'pending',
         updated_at = NOW()
     WHERE journal_id = $3
       AND emission_point_id = $4
     RETURNING session_id, emission_point_id, opened_by, status`,
    [sessionId, openedBy, journeyId, emissionPointId]
  );
  return result.rows[0] || null;
}

export async function markParticipantClosed(client, {
  schemaName,
  journeyId,
  emissionPointId,
  sessionId,
  closingId,
  snapshot
}) {
  const schema = quoteTenantSchema(schemaName);
  await client.query(
    `UPDATE ${schema}.cash_register_journal_participants
     SET status = 'closed',
         closing_id = $1,
         session_id = $2,
         closing_snapshot = $3::jsonb,
         completed_at = NOW(),
         updated_at = NOW()
     WHERE journal_id = $4 AND emission_point_id = $5`,
    [closingId, sessionId, JSON.stringify(snapshot), journeyId, emissionPointId]
  );
  const pendingPoints = await client.query(
    `SELECT jp.emission_point_id
     FROM ${schema}.cash_register_journal_participants jp
     WHERE jp.journal_id = $1
       AND jp.status = 'pending'`,
    [journeyId]
  );
  for (const point of pendingPoints.rows) {
    const openSession = await client.query(
      `SELECT id
       FROM ${schema}.cash_register_sessions
       WHERE journey_id = $1
         AND emission_point_id = $2
         AND status = 'open'
       LIMIT 1`,
      [journeyId, point.emission_point_id]
    );
    if (!openSession.rows.length) {
      await client.query(
        `UPDATE ${schema}.cash_register_journal_participants
         SET status = 'excluded',
             closing_snapshot = $1::jsonb,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE journal_id = $2
           AND emission_point_id = $3
           AND status = 'pending'`,
        [JSON.stringify({ excluded_reason: 'no_open_session_for_point' }), journeyId, point.emission_point_id]
      );
    }
  }
  const result = await client.query(
    `SELECT status
     FROM ${schema}.cash_register_journal_participants
     WHERE journal_id = $1`,
    [journeyId]
  );
  return isRosterComplete(result.rows);
}

export async function postJourneyClosingsToCentral(client, {
  schemaName,
  journeyId,
  branchId
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw journalError('Invalid tenant schema', 400);

  const closingsResult = await client.query(
    `SELECT c.id, c.journey_id, c.branch_id,
            c.cash_counted, c.card_counted, c.transfer_counted,
            COALESCE(c.session_id, jp.session_id) AS session_id
     FROM ${schema}.cash_register_closing c
     LEFT JOIN ${schema}.cash_register_journal_participants jp
       ON jp.closing_id = c.id
     WHERE c.journey_id = $1
       AND c.branch_id = $2
     ORDER BY c.created_at ASC, c.id ASC`,
    [journeyId, branchId]
  );

  if (!closingsResult.rows.length) {
    return {
      status: 'no_closing',
      boxId: null,
      movementIds: {},
      postedCount: 0,
      failedCount: 0
    };
  }

  let box;
  try {
    box = await resolveBox({
      schemaName,
      scope: 'branch',
      branchId,
      client
    });
  } catch (error) {
    if (error.status === 404) {
      await client.query(
        `UPDATE ${schema}.cash_register_closing
         SET cash_central_box_id = NULL,
             central_posted_at = NULL,
             central_post_status = 'missing_box',
             central_consolidation_movement_ids = '{}'::jsonb
         WHERE journey_id = $1 AND branch_id = $2`,
        [journeyId, branchId]
      );
      return {
        status: 'missing_box',
        boxId: null,
        movementIds: {},
        postedCount: 0,
        failedCount: 0
      };
    }
    throw error;
  }

  const movementIds = {};
  let postedCount = 0;
  let failedCount = 0;
  const closingMethodColumns = [
    ['cash', 'cash_counted'],
    ['card', 'card_counted'],
    ['transfer', 'transfer_counted']
  ];

  for (const closing of closingsResult.rows) {
    const closingMovementIds = {};
    let closingPostedCount = 0;

    for (const [method, column] of closingMethodColumns) {
      const amount = Number(closing[column] || 0);
      if (!Number.isFinite(amount) || amount <= 0) continue;

      const normalizedMethod = normalizePaymentMethod(method);
      try {
        const result = await registerIncome({
          schemaName,
          boxId: box.id,
          branchId,
          paymentMethod: normalizedMethod,
          amount,
          movementType: 'journey_close',
          sourceType: 'cash_register_closing',
          sourceId: String(closing.id),
          closingId: closing.id,
          journeyId,
          sessionId: closing.session_id || null,
          userId: null,
          idempotencyKey: `journey_close:${closing.id}:${normalizedMethod}`
        }, client);
        closingMovementIds[normalizedMethod] = result.movementId;
        movementIds[normalizedMethod] = result.movementId;
        closingPostedCount += 1;
        postedCount += 1;
        if (closing.session_id) {
          await client.query(
            `UPDATE ${schema}.receivable_payments
             SET cash_central_box_id = $1,
                 central_movement_id = $2,
                 branch_id = $3
             WHERE session_id = $4
               AND CASE
                 WHEN LOWER(COALESCE(payment_method, '')) IN ('cash', 'efectivo', '') THEN 'cash'
                 WHEN LOWER(payment_method) IN (
                   'card', 'tarjeta', 'credit', 'debit', 'credito', 'crédito',
                   'debito', 'débito', 'tarjeta de credito', 'tarjeta de crédito',
                   'tarjeta de debito', 'tarjeta de débito'
                 ) THEN 'card'
                 WHEN LOWER(payment_method) IN (
                   'transfer', 'transferencia', 'banco', 'banca',
                   'transferencia bancaria', 'transferencia electronica',
                   'transferencia electrónica'
                 ) THEN 'transfer'
                 ELSE 'other'
               END = $5`,
            [box.id, result.movementId, branchId, closing.session_id, normalizedMethod]
          );
        }
      } catch (error) {
        console.error('[CashJournal] No se pudo publicar el cierre en caja central', {
          closingId: closing.id,
          error
        });
        failedCount += 1;
      }
    }

    let centralStatus = 'failed';
    if (closingPostedCount > 0 &&
        Object.keys(closingMovementIds).length === closingMethodColumns.filter(
          ([, column]) => Number(closing[column] || 0) > 0
        ).length) {
      centralStatus = 'posted';
    } else if (closingPostedCount > 0) {
      centralStatus = 'partial';
    }

    await client.query(
      `UPDATE ${schema}.cash_register_closing
       SET cash_central_box_id = $1,
           central_posted_at = CASE WHEN $2::boolean THEN NOW() ELSE central_posted_at END,
           central_post_status = $3,
           central_consolidation_movement_ids = $4::jsonb
       WHERE id = $5`,
      [
        box.id,
        closingPostedCount > 0,
        centralStatus,
        JSON.stringify(closingMovementIds),
        closing.id
      ]
    );
  }

  return {
    status: failedCount > 0 ? 'partial' : 'posted',
    boxId: box.id,
    movementIds,
    postedCount,
    failedCount
  };
}

export async function consolidateCashSession(client, {
  schemaName,
  sessionId,
  branchId,
  journeyDate
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw journalError('Invalid tenant schema', 400);

  const sessionResult = await client.query(
    `SELECT id, journey_id, branch_id, emission_point_id, opened_at, closed_at
     FROM ${schema}.cash_register_sessions
     WHERE id = $1
       AND branch_id = $2
       AND status = 'closed'
     FOR SHARE`,
    [sessionId, branchId]
  );
  const session = sessionResult.rows[0];
  if (!session) throw journalError('La sesión cerrada no está disponible para procesar inventario', 404);

  const warehouseResult = await client.query(
    `SELECT id, type
     FROM ${schema}.warehouses
     WHERE branch_id = $1
       AND type IN ('SUCURSAL', 'ADICIONAL')
       AND active = TRUE
     ORDER BY id
     FOR SHARE`,
    [branchId]
  );
  const branchWarehouses = warehouseResult.rows.filter(row =>
    String(row.type).toUpperCase() === 'SUCURSAL'
  );
  const additionalWarehouses = warehouseResult.rows.filter(row =>
    String(row.type).toUpperCase() === 'ADICIONAL'
  );
  if (branchWarehouses.length > 1 ||
      (branchWarehouses.length === 0 && additionalWarehouses.length !== 1)) {
    throw journalError(
      'La consolidación requiere exactamente una bodega SUCURSAL activa o una única bodega ADICIONAL activa',
      409
    );
  }
  const warehouseId = Number(branchWarehouses[0]?.id ?? additionalWarehouses[0]?.id);

  const [receivablesTable, relationColumns] = await Promise.all([
    client.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'accounts_receivable'
       ) AS exists`,
      [schemaName]
    ),
    client.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.columns
         WHERE table_schema = $1
           AND table_name = 'pos_orders'
           AND column_name = 'session_id'
       ) AS has_session`,
      [schemaName]
    )
  ]);
  const creditCondition = receivablesTable.rows[0]?.exists
    ? `OR (
         o.status = 'draft'
         AND EXISTS (
           SELECT 1 FROM ${schema}.accounts_receivable ar
           WHERE ar.order_number = o.order_number
         )
       )`
    : '';
  const hasSessionRelation = relationColumns.rows[0]?.has_session === true;
  const orderSessionCondition = hasSessionRelation
    ? `(o.session_id = $2 OR (
         o.session_id IS NULL
         AND o.emission_point_id = $3
         AND o.created_at >= $4
         AND o.created_at <= COALESCE($5::timestamptz, NOW())
       ))`
    : `(o.emission_point_id = $2
        AND o.created_at >= $3
        AND o.created_at <= COALESCE($4::timestamptz, NOW()))`;
  const orderParams = hasSessionRelation
    ? [
      branchId,
      sessionId,
      session.emission_point_id,
      session.opened_at,
      session.closed_at
    ]
    : [
      branchId,
      session.emission_point_id,
      session.opened_at,
      session.closed_at
    ];
  const orders = await client.query(
    `SELECT o.id, oi.product_id, SUM(oi.quantity)::numeric AS quantity
     FROM ${schema}.pos_orders o
     JOIN ${schema}.pos_order_items oi ON oi.order_id = o.id
     WHERE o.branch_id = $1
       AND ${orderSessionCondition}
       AND o.inventory_processed_at IS NULL
       AND (o.status = 'paid' ${creditCondition})
       AND oi.product_id IS NOT NULL
       AND (
         o.notes IS DISTINCT FROM 'Water POS'
         OR oi.notes IS DISTINCT FROM 'sold'
       )
     GROUP BY o.id, oi.product_id`,
    orderParams
  );

  const movements = [];
  for (const row of orders.rows) {
    const quantity = Number(row.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw journalError(`Cantidad inválida para producto ${row.product_id}`, 409);
    }
    const fifoResult = await consumeFifoLots({
      client,
      schema: schemaName,
      productId: row.product_id,
      warehouseId,
      quantity
    });
    const movement = await applyMovement(client, {
      schemaName,
      productId: row.product_id,
      warehouseId,
      branchId,
      type: 'sale',
      quantity,
      referenceType: 'pos_order',
      referenceId: row.id,
      notes: `Venta de sesión de caja ${sessionId} (${journeyDate})`,
      unitCost: fifoResult.averageCost
    });
    await persistInventoryMovementFifoAllocations({
      client,
      schema: schemaName,
      movement: movement.movement,
      usedLots: fifoResult.usedLots
    });
    movements.push(movement.movement);
  }

  const orderIds = [...new Set(orders.rows.map(row => row.id))];
  if (orderIds.length > 0) {
    const marked = await client.query(
      `UPDATE ${schema}.pos_orders
       SET inventory_processed_at = NOW()
       WHERE id = ANY($1::uuid[])
         AND inventory_processed_at IS NULL
       RETURNING id`,
      [orderIds]
    );
    if (marked.rowCount !== orderIds.length) {
      throw journalError('No se pudieron marcar todas las órdenes de la sesión', 409);
    }
  }

  let centralPost = null;
  try {
    centralPost = await postJourneyClosingsToCentral(client, {
      schemaName,
      journeyId: session.journey_id,
      branchId
    });
  } catch (error) {
    centralPost = {
      status: 'failed',
      boxId: null,
      movementIds: {},
      postedCount: 0,
      failedCount: 1,
      error: error.message
    };
  }

  return {
    idempotent: orderIds.length === 0,
    snapshot: {
      warehouse_id: warehouseId,
      session_id: sessionId,
      movements_created: movements.length,
      order_count: orderIds.length
    },
    centralPost
  };
}

export async function consolidateJourney(client, {
  schemaName,
  journey,
  branchId,
  journeyDate,
  retry = false
}) {
  const schema = quoteTenantSchema(schemaName);
  if (!schema) throw journalError('Invalid tenant schema', 400);

  await client.query(
    'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
    [schemaName, `${branchId}:${journeyDate}`]
  );

  const current = await client.query(
    `SELECT *
     FROM ${schema}.cash_register_journals
     WHERE id = $1
     FOR UPDATE`,
    [journey.id]
  );
  const journal = current.rows[0];
  if (!journal) throw journalError('Jornada no encontrada', 404);

  if (journal.status === 'completed') {
    let centralPost = null;
    try {
      centralPost = await postJourneyClosingsToCentral(client, {
        schemaName,
        journeyId: journal.id,
        branchId
      });
    } catch (error) {
      centralPost = {
        status: 'failed',
        boxId: null,
        movementIds: {},
        postedCount: 0,
        failedCount: 1,
        error: error.message
      };
    }
    return {
      idempotent: true,
      journal,
      snapshot: journal.snapshot,
      centralPost
    };
  }
  if (journal.status === 'running') {
    throw journalError('La consolidación de jornada está en curso');
  }
  if (journal.status === 'failed' && !retry) {
    throw journalError('La consolidación falló y requiere reintento controlado', 409);
  }

  const idempotencyKey = journal.idempotency_key ||
    `cash-journey:${branchId}:${journeyDate}`;

  await client.query(
    `UPDATE ${schema}.cash_register_journals
     SET status = 'running',
         idempotency_key = $1,
         failed_at = NULL,
         error_message = NULL,
         updated_at = NOW()
     WHERE id = $2`,
    [idempotencyKey, journal.id]
  );

    const warehouseResult = await client.query(
      `SELECT id, type
       FROM ${schema}.warehouses
       WHERE branch_id = $1
         AND type IN ('SUCURSAL', 'ADICIONAL')
         AND active = TRUE
       ORDER BY id
       FOR SHARE`,
      [branchId]
    );
    const branchWarehouses = warehouseResult.rows.filter(row =>
      String(row.type).toUpperCase() === 'SUCURSAL'
    );
    const additionalWarehouses = warehouseResult.rows.filter(row =>
      String(row.type).toUpperCase() === 'ADICIONAL'
    );
    if (branchWarehouses.length > 1 ||
        (branchWarehouses.length === 0 && additionalWarehouses.length !== 1)) {
      throw journalError(
        'La consolidación requiere exactamente una bodega SUCURSAL activa o una única bodega ADICIONAL activa',
        409
      );
    }
    const warehouseId = Number(
      branchWarehouses[0]?.id ?? additionalWarehouses[0]?.id
    );

    const receivablesTable = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'accounts_receivable'
       ) AS exists`,
      [schemaName]
    );
    const creditCondition = receivablesTable.rows[0].exists
      ? `OR (
           o.status = 'draft'
           AND EXISTS (
             SELECT 1 FROM ${schema}.accounts_receivable ar
             WHERE ar.order_number = o.order_number
           )
         )`
      : '';

    const relationColumns = await client.query(
      `SELECT
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'session_id'
         ) AS has_session,
         EXISTS (
           SELECT 1 FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'pos_orders' AND column_name = 'journey_id'
         ) AS has_journey`,
      [schemaName]
    );
    const hasDirectRelation =
      relationColumns.rows[0]?.has_session === true &&
      relationColumns.rows[0]?.has_journey === true;
    let orders;
    if (hasDirectRelation) {
      orders = await client.query(
        `SELECT o.id, oi.product_id, SUM(oi.quantity)::numeric AS quantity
         FROM ${schema}.pos_orders o
         JOIN ${schema}.pos_order_items oi ON oi.order_id = o.id
         WHERE o.branch_id = $1
           AND o.journey_id = $2
           AND o.inventory_processed_at IS NULL
           AND (o.status = 'paid' ${creditCondition})
           AND oi.product_id IS NOT NULL
           AND (
             o.notes IS DISTINCT FROM 'Water POS'
             OR oi.notes IS DISTINCT FROM 'sold'
           )
         GROUP BY o.id, oi.product_id`,
        [branchId, journal.id]
      );
    } else {
      orders = await client.query(
        `SELECT o.id, oi.product_id, SUM(oi.quantity)::numeric AS quantity
         FROM ${schema}.pos_orders o
         JOIN ${schema}.pos_order_items oi ON oi.order_id = o.id
         JOIN ${schema}.cash_register_sessions crs
            ON (
                 crs.journey_id = $1
                 OR (
                   crs.journey_id IS NULL
                   AND crs.branch_id = $2
                   AND DATE(crs.opened_at AT TIME ZONE 'America/Guayaquil') = $3::date
                 )
               )
           AND crs.branch_id = o.branch_id
           AND crs.emission_point_id = o.emission_point_id
           AND o.created_at >= crs.opened_at
           AND o.created_at <= COALESCE(crs.closed_at, NOW())
         WHERE o.branch_id = $2
           AND o.inventory_processed_at IS NULL
           AND (o.status = 'paid' ${creditCondition})
           AND oi.product_id IS NOT NULL
           AND (
             o.notes IS DISTINCT FROM 'Water POS'
             OR oi.notes IS DISTINCT FROM 'sold'
           )
         GROUP BY o.id, oi.product_id`,
        [journal.id, branchId, journeyDate]
      );
    }

    const movements = [];
    for (const row of orders.rows) {
      const quantity = Number(row.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw journalError(`Cantidad inválida para producto ${row.product_id}`, 409);
      }
      const fifoResult = await consumeFifoLots({
        client,
        schema: schemaName,
        productId: row.product_id,
        warehouseId,
        quantity
      });
      const movement = await applyMovement(client, {
        schemaName,
        productId: row.product_id,
        warehouseId,
        branchId,
        type: 'sale',
        quantity,
        referenceType: 'pos_order',
        referenceId: row.id,
        notes: `Venta consolidada de jornada ${journeyDate}`,
        unitCost: fifoResult.averageCost
      });
      await persistInventoryMovementFifoAllocations({
        client,
        schema: schemaName,
        movement: movement.movement,
        usedLots: fifoResult.usedLots
      });
      movements.push(movement.movement);
    }

    const orderIds = [...new Set(orders.rows.map(row => row.id))];
    if (orderIds.length > 0) {
      const marked = await client.query(
        `UPDATE ${schema}.pos_orders
         SET inventory_processed_at = NOW()
         WHERE id = ANY($1::uuid[])
           AND inventory_processed_at IS NULL
         RETURNING id`,
        [orderIds]
      );
      if (marked.rowCount !== orderIds.length) {
        throw journalError('No se pudieron marcar todas las órdenes consolidadas', 409);
      }
    }

    let centralPost = null;
    try {
      centralPost = await postJourneyClosingsToCentral(client, {
        schemaName,
        journeyId: journal.id,
        branchId
      });
    } catch (error) {
      centralPost = {
        status: 'failed',
        boxId: null,
        movementIds: {},
        postedCount: 0,
        failedCount: 1,
        error: error.message
      };
    }

    const snapshot = {
      idempotency_key: idempotencyKey,
      warehouse_id: warehouseId,
      movements_created: movements.length,
      order_count: orderIds.length,
      central_post: centralPost,
      completed_at: new Date().toISOString()
    };
    await client.query(
      `UPDATE ${schema}.cash_register_journals
       SET status = 'completed',
           snapshot = $1::jsonb,
           completed_at = NOW(),
           failed_at = NULL,
           error_message = NULL,
           updated_at = NOW()
       WHERE id = $2`,
      [JSON.stringify(snapshot), journal.id]
    );
    return {
      idempotent: false,
      journal: { ...journal, status: 'completed' },
      snapshot,
      centralPost
    };
}
