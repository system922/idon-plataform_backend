import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claimOrders,
  confirmOrderPrinted,
  failOrderPrinting,
  listUnprintedOrders,
  markOrderPrinting,
  recoverExpiredClaims,
} from '../src/services/orderPrintService.js';

const schema = 'tenant_prueba_final';
const scope = {
  allowed: true,
  branchId: 10,
  emissionPointId: 20,
};
const consumerId = '11111111-1111-4111-8111-111111111111';
const userId = '44444444-4444-4444-8444-444444444444';
const claimToken = '22222222-2222-4222-8222-222222222222';
const orderId = '33333333-3333-4333-8333-333333333333';

test('claiming changes print status without marking printed', async () => {
  let captured;
  const dbQuery = async (sql, params) => {
    captured = { sql, params };
    return {
      rows: [{
        id: orderId,
        print_claim_token: claimToken,
        print_claim_expires_at: new Date(),
      }],
    };
  };

  const claims = await claimOrders({
    schema,
    orderIds: [orderId],
    consumerId,
    userId,
    scope,
    dbQuery,
  });

  assert.equal(claims.length, 1);
  assert.match(captured.sql, /print_status = 'claimed'/);
  assert.match(captured.sql, /order_type IN \('dine_in', 'take_away', 'delivery'\)/);
  assert.doesNotMatch(captured.sql, /printed = TRUE/);
  assert.match(captured.sql, /print_status IN \('pending', 'retry_pending'\)/);
  assert.deepEqual(captured.params.slice(2), [consumerId, 10, 20]);
});

test('marking printing requires the consumer and claim token', async () => {
  let captured;
  const dbQuery = async (sql, params) => {
    captured = { sql, params };
    return { rows: [{ id: orderId }] };
  };

  await markOrderPrinting({
    schema,
    orderId,
    consumerId,
    userId,
    claimToken,
    scope,
    dbQuery,
  });

  assert.match(captured.sql, /print_status = 'printing'/);
  assert.match(captured.sql, /print_consumer_id = \$2/);
  assert.match(captured.sql, /print_claim_token = \$3/);
  assert.match(captured.sql, /print_claim_expires_at > NOW\(\)/);
  assert.deepEqual(captured.params.slice(3), [10, 20]);
});

test('confirmation is idempotent and sets printed only after valid confirmation', async () => {
  let captured;
  const dbQuery = async (sql, params) => {
    captured = { sql, params };
    return { rows: [{ id: orderId }] };
  };

  await confirmOrderPrinted({
    schema,
    orderId,
    consumerId,
    userId,
    claimToken,
    scope,
    dbQuery,
  });

  assert.match(captured.sql, /print_status = 'printed'/);
  assert.match(captured.sql, /printed = TRUE/);
  assert.match(captured.sql, /OR o\.print_status = 'printed'/);
  assert.match(captured.sql, /print_claim_expires_at > NOW\(\)/);
});

test('failure preserves recovery and applies retry limit', async () => {
  let captured;
  const dbQuery = async (sql, params) => {
    captured = { sql, params };
    return {
      rows: [{
        id: orderId,
        print_status: 'retry_pending',
        print_retry_count: 1,
      }],
    };
  };

  await failOrderPrinting({
    schema,
    orderId,
    consumerId,
    userId,
    claimToken,
    errorMessage: 'QZ failed',
    scope,
    dbQuery,
  });

  assert.match(captured.sql, /print_status = CASE/);
  assert.match(captured.sql, /WHEN o\.print_retry_count \+ 1 >= \$5 THEN 'failed'/);
  assert.match(captured.sql, /ELSE 'retry_pending'/);
  assert.doesNotMatch(captured.sql, /printed = TRUE/);
  assert.equal(captured.params[3], 'QZ failed');
  assert.equal(captured.params[4], 3);
});

test('expired claimed and printing states recover differently', async () => {
  const statements = [];
  const dbQuery = async (sql, params) => {
    statements.push({ sql, params });
    if (statements.length === 1) return { rows: [{ id: orderId }] };
    return { rows: [{ id: orderId }] };
  };

  const result = await recoverExpiredClaims({
    schema,
    scope,
    dbQuery,
  });

  assert.equal(result.recoveredClaimedIds[0], orderId);
  assert.equal(result.ambiguousIds[0], orderId);
  assert.match(statements[0].sql, /print_status = 'claimed'/);
  assert.match(statements[0].sql, /print_status = 'retry_pending'/);
  assert.match(statements[1].sql, /print_status = 'printing'/);
  assert.match(statements[1].sql, /print_status = 'ambiguous'/);
  assert.deepEqual(statements[0].params, [10, 20]);
  assert.deepEqual(statements[1].params, [10, 20]);
});

test('unprinted recovery excludes confirmed and ambiguous orders', async () => {
  const statements = [];
  const dbQuery = async (sql, params) => {
    statements.push({ sql, params });
    if (statements.length <= 2) return { rows: [] };
    return { rows: [] };
  };

  await listUnprintedOrders({
    schema,
    scope,
    dbQuery,
  });

  const listSql = statements[2].sql;
  assert.match(listSql, /print_status IN \('pending', 'retry_pending'\)/);
  assert.match(listSql, /order_type IN \('dine_in', 'take_away', 'delivery'\)/);
  assert.doesNotMatch(listSql, /print_status = 'printed'/);
  assert.doesNotMatch(listSql, /print_status = 'ambiguous'/);
  assert.deepEqual(statements[2].params, [10, 20]);
});
