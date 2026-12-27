import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pool from '../src/config/database.js';
import {
  claimOrders,
  confirmOrderPrinted,
  failOrderPrinting,
  listUnprintedOrders,
  markOrderPrinting,
  recoverExpiredClaims,
} from '../src/services/orderPrintService.js';

const schema = 'tenant_prueba_final';
const consumerId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const createdOrderIds = [];
let branchId;
let emissionPointId;

async function insertTestOrder() {
  const orderNumber = `PRINT-${randomUUID().slice(0, 8)}`;
  const result = await pool.query(`
    INSERT INTO "${schema}".pos_orders (
      order_number,
      order_type,
      status,
      branch_id,
      emission_point_id,
      printed,
      print_status
    )
    VALUES ($1, 'dine_in', 'pending', $2, $3, FALSE, 'pending')
    RETURNING id
  `, [orderNumber, branchId, emissionPointId]);
  createdOrderIds.push(result.rows[0].id);
  return result.rows[0].id;
}

function scope(branch = branchId, emission = emissionPointId) {
  return {
    allowed: true,
    branchId: branch,
    emissionPointId: emission,
  };
}

async function state(orderId) {
  const result = await pool.query(`
    SELECT printed, print_status, print_consumer_id,
           print_claim_token, print_retry_count
      FROM "${schema}".pos_orders
     WHERE id = $1
  `, [orderId]);
  return result.rows[0];
}

before(async () => {
  const safety = await pool.query(`
    SELECT current_database() AS database,
           (SELECT count(*)::int
              FROM pg_namespace
             WHERE nspname = $1) AS schema_count
  `, [schema]);
  assert.equal(safety.rows[0].database, 'neondb');
  assert.equal(safety.rows[0].schema_count, 1);

  const context = await pool.query(`
    SELECT b.id AS branch_id, ep.id AS emission_point_id
      FROM "${schema}".branches b
      JOIN "${schema}".emission_points ep
        ON ep.branch_id = b.id
     WHERE b.active = TRUE
       AND ep.active = TRUE
     ORDER BY b.id, ep.id
     LIMIT 1
  `);
  assert.equal(context.rows.length, 1);
  branchId = context.rows[0].branch_id;
  emissionPointId = context.rows[0].emission_point_id;

  await pool.query(`
    INSERT INTO "${schema}".print_consumers (
      id, user_id, name, branch_id, emission_point_ids, active
    )
    VALUES ($1, $2, 'Prueba automatizada', $3, ARRAY[$4]::integer[], TRUE)
    ON CONFLICT (id) DO UPDATE SET
      user_id = EXCLUDED.user_id,
      branch_id = EXCLUDED.branch_id,
      emission_point_ids = EXCLUDED.emission_point_ids,
      active = TRUE,
      revoked_at = NULL
  `, [consumerId, '44444444-4444-4444-8444-444444444444', branchId, emissionPointId]);
});

after(async () => {
  if (createdOrderIds.length) {
    await pool.query(`
      DELETE FROM "${schema}".print_resolutions
       WHERE order_id = ANY($1::uuid[])
    `, [createdOrderIds]);
    await pool.query(`
      DELETE FROM "${schema}".print_attempts
       WHERE order_id = ANY($1::uuid[])
    `, [createdOrderIds]);
    await pool.query(`
      UPDATE "${schema}".pos_orders
         SET print_attempt_id = NULL
       WHERE id = ANY($1::uuid[])
    `, [createdOrderIds]);
    await pool.query(`
      DELETE FROM "${schema}".pos_orders
       WHERE id = ANY($1::uuid[])
    `, [createdOrderIds]);
  }
  await pool.query(`
    DELETE FROM "${schema}".print_consumers
     WHERE id = $1
  `, [consumerId]);
  await pool.end();
});

const authorizedUserId = '44444444-4444-4444-8444-444444444444';

test('claim, printing and confirmation preserve the safe cycle', async () => {
  const orderId = await insertTestOrder();
  const claims = await claimOrders({
    schema,
    orderIds: [orderId],
    consumerId,
    userId: authorizedUserId,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  assert.equal(claims.length, 1);

  let orderState = await state(orderId);
  assert.equal(orderState.printed, false);
  assert.equal(orderState.print_status, 'claimed');

  await markOrderPrinting({
    schema,
    orderId,
    consumerId,
    userId: authorizedUserId,
    claimToken: claims[0].claimToken,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });

  const confirmed = await confirmOrderPrinted({
    schema,
    orderId,
    consumerId,
    userId: authorizedUserId,
    claimToken: claims[0].claimToken,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  assert.equal(confirmed.length, 1);

  orderState = await state(orderId);
  assert.equal(orderState.printed, true);
  assert.equal(orderState.print_status, 'printed');

  const repeated = await confirmOrderPrinted({
    schema,
    orderId,
    consumerId,
    userId: authorizedUserId,
    claimToken: claims[0].claimToken,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  assert.equal(repeated.length, 1);
});

test('duplicate claim does not create two active claims', async () => {
  const orderId = await insertTestOrder();
  const first = await claimOrders({
    schema,
    orderIds: [orderId],
    consumerId,
    userId: authorizedUserId,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  let secondError;
  try {
    await claimOrders({
      schema,
      orderIds: [orderId],
      consumerId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      userId: authorizedUserId,
      scope: scope(),
      dbQuery: pool.query.bind(pool),
    });
  } catch (error) {
    secondError = error;
  }

  assert.equal(first.length, 1);
  assert.equal(secondError?.statusCode, 403);
});

test('failure allows retry and stops after three attempts', async () => {
  const orderId = await insertTestOrder();
  let claim = await claimOrders({
    schema,
    orderIds: [orderId],
    consumerId,
    userId: authorizedUserId,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await markOrderPrinting({
      schema,
      orderId,
      consumerId,
      userId: authorizedUserId,
      claimToken: claim[0].claimToken,
      scope: scope(),
      dbQuery: pool.query.bind(pool),
    });
    const failed = await failOrderPrinting({
      schema,
      orderId,
      consumerId,
      userId: authorizedUserId,
      claimToken: claim[0].claimToken,
      errorMessage: `test failure ${attempt}`,
      scope: scope(),
      dbQuery: pool.query.bind(pool),
    });
    assert.equal(failed.length, 1);

    if (attempt < 3) {
      claim = await claimOrders({
        schema,
        orderIds: [orderId],
        consumerId,
        userId: authorizedUserId,
        scope: scope(),
        dbQuery: pool.query.bind(pool),
      });
      assert.equal(claim.length, 1);
    }
  }

  const orderState = await state(orderId);
  assert.equal(orderState.printed, false);
  assert.equal(orderState.print_status, 'failed');
  assert.equal(orderState.print_retry_count, 3);
});

test('expired claimed and printing states recover safely', async () => {
  const claimedOrderId = await insertTestOrder();
  const claimed = await claimOrders({
    schema,
    orderIds: [claimedOrderId],
    consumerId,
    userId: authorizedUserId,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  await pool.query(`
    UPDATE "${schema}".pos_orders
       SET print_claim_expires_at = NOW() - INTERVAL '1 minute'
     WHERE id = $1
  `, [claimedOrderId]);

  const printingOrderId = await insertTestOrder();
  const printing = await claimOrders({
    schema,
    orderIds: [printingOrderId],
    consumerId,
    userId: authorizedUserId,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  await markOrderPrinting({
    schema,
    orderId: printingOrderId,
    consumerId,
    userId: authorizedUserId,
    claimToken: printing[0].claimToken,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  await pool.query(`
    UPDATE "${schema}".pos_orders
       SET print_claim_expires_at = NOW() - INTERVAL '1 minute'
     WHERE id = $1
  `, [printingOrderId]);

  const recovered = await recoverExpiredClaims({
    schema,
    scope: scope(),
    dbQuery: pool.query.bind(pool),
  });
  assert.ok(recovered.recoveredClaimedIds.includes(claimedOrderId));
  assert.ok(recovered.ambiguousIds.includes(printingOrderId));

  const claimedState = await state(claimedOrderId);
  const printingState = await state(printingOrderId);
  assert.equal(claimedState.print_status, 'retry_pending');
  assert.equal(printingState.print_status, 'ambiguous');
});

test('scope prevents claims outside the current emission point', async () => {
  const orderId = await insertTestOrder();
  const wrongScope = scope(branchId, emissionPointId + 1000);
  let scopeError;
  try {
    await claimOrders({
      schema,
      orderIds: [orderId],
      consumerId,
      userId: authorizedUserId,
      scope: wrongScope,
      dbQuery: pool.query.bind(pool),
    });
  } catch (error) {
    scopeError = error;
  }
  assert.equal(scopeError?.statusCode, 403);
});
