import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getWaterCommercialStatus,
  lockOpenWaterCashSession,
  shouldMarkWaterSaleInventoryProcessed
} from './waterSaleContext.js';

test('Water POS locks and returns the current user open cash session context', async () => {
  let queryCall;
  const client = {
    async query(sql, params) {
      queryCall = { sql, params };
      return {
        rows: [{
          id: 'session-1',
          journey_id: 'journey-1',
          branch_id: 2,
          emission_point_id: 2
        }]
      };
    }
  };

  const cashContext = await lockOpenWaterCashSession(client, {
    schema: '"tenant_test"',
    userId: 'user-1'
  });

  assert.deepEqual(cashContext, {
    cashSessionId: 'session-1',
    journeyId: 'journey-1',
    branchId: 2,
    emissionPointId: 2
  });
  assert.deepEqual(queryCall.params, ['user-1']);
  assert.match(queryCall.sql, /crs\.opened_by = \$1/);
  assert.match(queryCall.sql, /crs\.status = 'open'/);
  assert.match(queryCall.sql, /FOR UPDATE OF crs/);
});

test('Water POS rejects a missing open cash session with 409', async () => {
  await assert.rejects(
    lockOpenWaterCashSession({ query: async () => ({ rows: [] }) }, {
      schema: '"tenant_test"',
      userId: 'user-1'
    }),
    error => error.statusCode === 409 && /Debe abrir caja antes de vender/.test(error.message)
  );
});

test('Water POS rejects an open cash session without an active journey', async () => {
  await assert.rejects(
    lockOpenWaterCashSession({
      query: async () => ({
        rows: [{
          id: 'session-1',
          journey_id: null,
          branch_id: 2,
          emission_point_id: 2
        }]
      })
    }, {
      schema: '"tenant_test"',
      userId: 'user-1'
    }),
    error => error.statusCode === 409 && /no tiene una jornada activa/.test(error.message)
  );
});

test('Water commercial status matches sale service payment semantics', () => {
  assert.equal(getWaterCommercialStatus('normal', [{ amount: 10 }]), 'paid');
  assert.equal(getWaterCommercialStatus('credit', [{ amount: 10 }]), 'paid');
  assert.equal(getWaterCommercialStatus('credit', []), 'draft');
});

test('createSale marks inventory processed only for shared POS sales without a route', () => {
  assert.equal(shouldMarkWaterSaleInventoryProcessed('shared_pos', null), true);
  assert.equal(shouldMarkWaterSaleInventoryProcessed('shared_pos', 'route-1'), false);
  assert.equal(shouldMarkWaterSaleInventoryProcessed('standalone', null), false);
});
