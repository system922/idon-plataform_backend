import { randomUUID } from 'node:crypto';
import { query } from '../config/database.js';
import {
  appendSalesScopeConditions,
} from '../utils/salesReadScope.js';

export const PRINT_CLAIM_TTL_MS = 5 * 60 * 1000;
export const MAX_PRINT_RETRIES = 3;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function assertUuid(value, label) {
  const normalized = String(value || '').trim();
  if (!UUID_PATTERN.test(normalized)) {
    const error = new Error(`${label} inválido`);
    error.statusCode = 400;
    throw error;
  }
  return normalized;
}

function assertScope(scope) {
  if (!scope?.allowed) {
    const error = new Error('Contexto de impresión inválido');
    error.statusCode = 403;
    throw error;
  }
}

function scopeConditions(scope, tableAlias, params) {
  const conditions = [];
  appendSalesScopeConditions(scope, tableAlias, conditions, params);
  return conditions;
}

async function assertAuthorizedConsumer({
  schema,
  consumerId,
  userId,
  scope,
  dbQuery,
}) {
  const normalizedConsumerId = assertUuid(consumerId, 'Consumidor');
  const normalizedUserId = assertUuid(userId, 'Usuario');
  if (!scope.allowed) {
    const error = new Error('Contexto de impresión inválido');
    error.statusCode = 403;
    throw error;
  }
  const result = await dbQuery(`
    SELECT id
      FROM "${schema}".print_consumers
     WHERE id = $1
       AND user_id = $2
       AND branch_id = $3
       AND $4 = ANY(emission_point_ids)
       AND active = TRUE
       AND revoked_at IS NULL
     LIMIT 1
  `, [normalizedConsumerId, normalizedUserId, scope.branchId, scope.emissionPointId]);
  if (!result.rows.length) {
    const error = new Error('Estación de impresión no registrada o no autorizada');
    error.statusCode = 403;
    throw error;
  }
  return normalizedConsumerId;
}

export function buildClaimTokens(orderIds) {
  const normalizedIds = Array.isArray(orderIds)
    ? orderIds.map(orderId => assertUuid(orderId, 'Orden'))
    : [];
  if (normalizedIds.length === 0) {
    const error = new Error('Se requiere al menos una orden');
    error.statusCode = 400;
    throw error;
  }
  return normalizedIds.map(orderId => ({
    orderId,
    claimToken: randomUUID(),
  }));
}

export async function claimOrders({
  schema,
  orderIds,
  consumerId,
  userId,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  const normalizedConsumerId = await assertAuthorizedConsumer({
    schema,
    consumerId,
    userId,
    scope,
    dbQuery,
  });
  const claims = buildClaimTokens(orderIds);
  const params = [
    claims.map(claim => claim.orderId),
    claims.map(claim => claim.claimToken),
    normalizedConsumerId,
  ];
  const conditions = scopeConditions(scope, 'o', params);

  const result = await dbQuery(`
    WITH requested AS (
      SELECT id, claim_token
        FROM unnest($1::uuid[], $2::uuid[]) AS requested(id, claim_token)
    ), eligible AS (
      SELECT o.id, r.claim_token
        FROM "${schema}".pos_orders o
        JOIN requested r ON r.id = o.id
       WHERE o.print_status IN ('pending', 'retry_pending')
          AND o.order_type IN ('dine_in', 'take_away', 'delivery')
         ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
       FOR UPDATE OF o
    ), attempt_numbers AS (
      SELECT requested.id,
             COALESCE(MAX(a.attempt_number), 0) + 1 AS attempt_number
        FROM eligible requested
        LEFT JOIN "${schema}".print_attempts a ON a.order_id = requested.id
       GROUP BY requested.id
    ), new_attempt AS (
      INSERT INTO "${schema}".print_attempts (
        order_id, consumer_id, claim_token, state, attempt_number,
        claimed_at, expires_at
      )
      SELECT requested.id,
             $3,
             requested.claim_token,
             'claimed',
             attempt_numbers.attempt_number,
             NOW(),
             NOW() + INTERVAL '5 minutes'
        FROM eligible requested
        JOIN attempt_numbers ON attempt_numbers.id = requested.id
      RETURNING id, order_id, claim_token
    ), claimed AS (
      UPDATE "${schema}".pos_orders o
         SET print_status = 'claimed',
             print_consumer_id = $3,
             print_claim_token = new_attempt.claim_token,
             print_claimed_at = NOW(),
             print_claim_expires_at = NOW() + INTERVAL '5 minutes',
             print_attempt_id = new_attempt.id,
             print_printing_at = NULL,
             print_failed_at = NULL,
             print_last_error = NULL
        FROM new_attempt
       WHERE o.id = new_attempt.order_id
         AND o.print_status IN ('pending', 'retry_pending')
         AND o.order_type IN ('dine_in', 'take_away', 'delivery')
         ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
      RETURNING o.id, o.print_claim_token, o.print_claim_expires_at
    )
    SELECT id, print_claim_token, print_claim_expires_at
      FROM claimed
  `, params);

  return result.rows.map(row => ({
    orderId: row.id,
    claimToken: row.print_claim_token,
    claimExpiresAt: row.print_claim_expires_at,
  }));
}

export async function markOrderPrinting({
  schema,
  orderId,
  consumerId,
  userId,
  claimToken,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  const normalizedConsumerId = await assertAuthorizedConsumer({
    schema,
    consumerId,
    userId,
    scope,
    dbQuery,
  });
  const params = [
    assertUuid(orderId, 'Orden'),
    normalizedConsumerId,
    assertUuid(claimToken, 'Token'),
  ];
  const conditions = scopeConditions(scope, 'o', params);
  const result = await dbQuery(`
    WITH attempt_update AS (
      UPDATE "${schema}".print_attempts a
         SET state = 'printing',
             printing_started_at = NOW(),
             expires_at = NOW() + INTERVAL '5 minutes',
             updated_at = NOW()
       WHERE a.id = (
         SELECT o.print_attempt_id
           FROM "${schema}".pos_orders o
          WHERE o.id = $1
            AND o.print_consumer_id = $2
            AND o.print_claim_token = $3
            AND o.print_status = 'claimed'
            AND o.print_claim_expires_at > NOW()
            ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
       )
      RETURNING a.id
    )
    UPDATE "${schema}".pos_orders o
       SET print_status = 'printing',
           print_printing_at = NOW(),
           print_claim_expires_at = NOW() + INTERVAL '5 minutes'
      FROM attempt_update a
     WHERE o.print_attempt_id = a.id
       ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
    RETURNING o.id
  `, params);
  return result.rows;
}

export async function confirmOrderPrinted({
  schema,
  orderId,
  consumerId,
  userId,
  claimToken,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  const normalizedConsumerId = await assertAuthorizedConsumer({
    schema,
    consumerId,
    userId,
    scope,
    dbQuery,
  });
  const params = [
    assertUuid(orderId, 'Orden'),
    normalizedConsumerId,
    assertUuid(claimToken, 'Token'),
  ];
  const conditions = scopeConditions(scope, 'o', params);
  const result = await dbQuery(`
    WITH attempt_update AS (
      UPDATE "${schema}".print_attempts a
         SET state = 'printed',
             confirmed_at = COALESCE(a.confirmed_at, NOW()),
             updated_at = NOW()
       WHERE a.id = (
         SELECT o.print_attempt_id
           FROM "${schema}".pos_orders o
          WHERE o.id = $1
            AND o.print_consumer_id = $2
            AND o.print_claim_token = $3
            AND (
              (o.print_status = 'printing' AND o.print_claim_expires_at > NOW())
              OR o.print_status = 'printed'
            )
            ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
       )
      RETURNING a.id
    )
    UPDATE "${schema}".pos_orders o
       SET print_status = 'printed',
           printed = TRUE,
           printed_at = COALESCE(printed_at, CURRENT_TIMESTAMP),
           print_claim_expires_at = NULL,
           print_failed_at = NULL,
           print_last_error = NULL
      FROM attempt_update a
     WHERE o.print_attempt_id = a.id
       ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
    RETURNING o.id
  `, params);
  return result.rows;
}

export async function failOrderPrinting({
  schema,
  orderId,
  consumerId,
  userId,
  claimToken,
  errorMessage,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  const normalizedConsumerId = await assertAuthorizedConsumer({
    schema,
    consumerId,
    userId,
    scope,
    dbQuery,
  });
  const params = [
    assertUuid(orderId, 'Orden'),
    normalizedConsumerId,
    assertUuid(claimToken, 'Token'),
    String(errorMessage || 'Fallo de impresión').slice(0, 1000),
    MAX_PRINT_RETRIES,
  ];
  const conditions = scopeConditions(scope, 'o', params);
  const result = await dbQuery(`
    WITH attempt_update AS (
      UPDATE "${schema}".print_attempts a
         SET state = CASE
               WHEN (SELECT o.print_retry_count FROM "${schema}".pos_orders o WHERE o.print_attempt_id = a.id) + 1 >= $5
                 THEN 'failed'
               ELSE 'retry_pending'
             END,
             failed_at = NOW(),
             error_message = $4,
             updated_at = NOW()
       WHERE a.id = (
         SELECT o.print_attempt_id
           FROM "${schema}".pos_orders o
          WHERE o.id = $1
            AND o.print_consumer_id = $2
            AND o.print_claim_token = $3
            AND o.print_status IN ('claimed', 'printing')
            AND o.print_claim_expires_at > NOW()
            ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
       )
      RETURNING a.id
    )
    UPDATE "${schema}".pos_orders o
       SET print_retry_count = o.print_retry_count + 1,
           print_failed_at = NOW(),
           print_last_error = $4,
           print_status = CASE
             WHEN o.print_retry_count + 1 >= $5 THEN 'failed'
             ELSE 'retry_pending'
           END,
           print_claim_expires_at = NULL
      FROM attempt_update a
     WHERE o.print_attempt_id = a.id
       ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
    RETURNING o.id, o.print_status, o.print_retry_count
  `, params);
  return result.rows;
}

export async function recoverExpiredClaims({
  schema,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  const params = [];
  const conditions = scopeConditions(scope, 'o', params);
  const scopeSql = conditions.length ? `AND ${conditions.join(' AND ')}` : '';

  const claimed = await dbQuery(`
    WITH expired AS (
      SELECT o.id, o.print_attempt_id
        FROM "${schema}".pos_orders o
       WHERE o.print_status = 'claimed'
         AND o.print_claim_expires_at <= NOW()
         ${scopeSql}
    ), attempt_update AS (
      UPDATE "${schema}".print_attempts a
         SET state = 'retry_pending', updated_at = NOW()
       FROM expired e
       WHERE a.id = e.print_attempt_id
      RETURNING a.id
    )
    UPDATE "${schema}".pos_orders o
       SET print_status = 'retry_pending',
           print_consumer_id = NULL,
           print_claim_token = NULL,
           print_claimed_at = NULL,
           print_claim_expires_at = NULL,
           print_failed_at = NULL,
           print_last_error = NULL
      FROM expired e
     WHERE o.id = e.id
    RETURNING o.id
  `, params);

  const printing = await dbQuery(`
    WITH expired AS (
      SELECT o.id, o.print_attempt_id
        FROM "${schema}".pos_orders o
       WHERE o.print_status = 'printing'
         AND o.print_claim_expires_at <= NOW()
         ${scopeSql}
    ), attempt_update AS (
      UPDATE "${schema}".print_attempts a
         SET state = 'ambiguous', updated_at = NOW()
       FROM expired e
       WHERE a.id = e.print_attempt_id
      RETURNING a.id
    )
    UPDATE "${schema}".pos_orders o
       SET print_status = 'ambiguous',
           print_claim_expires_at = NULL,
           print_failed_at = NOW(),
           print_last_error = 'Claim expired while printing'
      FROM expired e
     WHERE o.id = e.id
    RETURNING o.id
  `, params);

  return {
    recoveredClaimedIds: claimed.rows.map(row => row.id),
    ambiguousIds: printing.rows.map(row => row.id),
  };
}

export async function listUnprintedOrders({
  schema,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  await recoverExpiredClaims({ schema, scope, dbQuery });

  const params = [];
  const conditions = scopeConditions(scope, 'o', params);
  const result = await dbQuery(`
    SELECT
      o.id, o.order_number, o.order_number AS numero_pedido,
      o.order_type, o.status, o.mesa_numero, o.notes AS notas,
      o.created_at,
      COALESCE(
        json_agg(
          json_build_object(
            'id', i.id,
            'product_id', i.product_id,
            'product_name', COALESCE(i.product_name, p.name),
            'quantity', i.quantity,
            'notes', i.notes,
            'paid', COALESCE(i.paid, false)
          ) ORDER BY i.created_at
        ) FILTER (WHERE i.id IS NOT NULL),
        '[]'::json
      ) AS items
    FROM "${schema}".pos_orders o
    LEFT JOIN "${schema}".pos_order_items i ON i.order_id = o.id
    LEFT JOIN "${schema}".products p ON i.product_id = p.id
    WHERE o.print_status IN ('pending', 'retry_pending')
      AND o.order_type IN ('dine_in', 'take_away', 'delivery')
      AND o.status NOT IN ('cancelled')
      AND o.created_at > NOW() - INTERVAL '2 hours'
      ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
    GROUP BY o.id
    ORDER BY o.created_at ASC
    LIMIT 20
  `, params);

  return result.rows;
}

export async function listAmbiguousOrders({
  schema,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  const params = [];
  const conditions = scopeConditions(scope, 'o', params);
  const result = await dbQuery(`
    SELECT
      o.id, o.order_number, o.order_number AS numero_pedido,
      o.status, o.print_status, o.print_failed_at,
      o.print_last_error, o.print_attempt_id,
      o.created_at
      FROM "${schema}".pos_orders o
     WHERE o.print_status = 'ambiguous'
       ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
     ORDER BY o.created_at ASC
  `, params);
  return result.rows;
}

export async function resolveAmbiguousOrder({
  schema,
  orderId,
  attemptId,
  resolvedByUserId,
  decision,
  reason,
  scope,
  dbQuery = query,
}) {
  assertScope(scope);
  const normalizedOrderId = assertUuid(orderId, 'Orden');
  const normalizedAttemptId = assertUuid(attemptId, 'Intento');
  const normalizedResolvedBy = assertUuid(resolvedByUserId, 'Usuario');
  if (!['confirmed_printed', 'authorized_reprint'].includes(decision)) {
    const error = new Error('Decisión de resolución inválida');
    error.statusCode = 400;
    throw error;
  }
  const normalizedReason = String(reason || '').trim().slice(0, 2000);
  if (!normalizedReason) {
    const error = new Error('Motivo de resolución requerido');
    error.statusCode = 400;
    throw error;
  }

  const params = [
    normalizedOrderId,
    normalizedAttemptId,
    normalizedResolvedBy,
    decision,
    normalizedReason,
  ];
  const conditions = scopeConditions(scope, 'o', params);

  if (decision === 'confirmed_printed') {
    const result = await dbQuery(`
      WITH valid AS (
        SELECT o.id, a.id AS attempt_id
          FROM "${schema}".pos_orders o
          JOIN "${schema}".print_attempts a
            ON a.id = $2
           AND a.order_id = o.id
           AND a.state = 'ambiguous'
         WHERE o.id = $1
           AND o.print_status = 'ambiguous'
           ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
      ), attempt_update AS (
        UPDATE "${schema}".print_attempts a
           SET state = 'printed',
               confirmed_at = NOW(),
               updated_at = NOW()
          FROM valid v
         WHERE a.id = v.attempt_id
        RETURNING a.id
      ), order_update AS (
        UPDATE "${schema}".pos_orders o
           SET print_status = 'printed',
               printed = TRUE,
               printed_at = COALESCE(printed_at, CURRENT_TIMESTAMP),
               print_failed_at = NULL,
               print_last_error = NULL
          FROM valid v
         WHERE o.id = v.id
        RETURNING o.id
      )
      INSERT INTO "${schema}".print_resolutions (
        order_id, original_attempt_id, resolved_by_user_id,
        decision, reason
      )
      SELECT id, $2, $3, $4, $5
        FROM valid
      RETURNING id
    `, params);
    return result.rows;
  }

  const result = await dbQuery(`
    WITH valid AS (
      SELECT o.id, a.id AS attempt_id,
             COALESCE(MAX(prev.attempt_number), 0) + 1 AS attempt_number
        FROM "${schema}".pos_orders o
        JOIN "${schema}".print_attempts a
          ON a.id = $2
         AND a.order_id = o.id
         AND a.state = 'ambiguous'
        LEFT JOIN "${schema}".print_attempts prev ON prev.order_id = o.id
       WHERE o.id = $1
         AND o.print_status = 'ambiguous'
         ${conditions.length ? `AND ${conditions.join(' AND ')}` : ''}
       GROUP BY o.id, a.id
    ), new_attempt AS (
      INSERT INTO "${schema}".print_attempts (
        order_id, consumer_id, claim_token, state, attempt_number
      )
      SELECT v.id,
             (SELECT consumer_id FROM "${schema}".print_attempts WHERE id = v.attempt_id),
             gen_random_uuid(),
             'retry_pending',
             v.attempt_number
        FROM valid v
      RETURNING id
    ), order_update AS (
      UPDATE "${schema}".pos_orders o
         SET print_status = 'retry_pending',
             printed = FALSE,
             print_attempt_id = new_attempt.id,
             print_claim_token = NULL,
             print_consumer_id = NULL,
             print_claim_expires_at = NULL,
             print_failed_at = NULL,
             print_last_error = NULL
        FROM new_attempt
       WHERE o.id = $1
      RETURNING o.id
    )
    INSERT INTO "${schema}".print_resolutions (
      order_id, original_attempt_id, resolved_by_user_id,
      decision, reason, new_attempt_id
    )
    SELECT $1, $2, $3, $4, $5, id
      FROM new_attempt
    RETURNING id
  `, params);
  return result.rows;
}
