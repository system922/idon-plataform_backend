import assert from 'node:assert/strict';
import test from 'node:test';
import { createCashContextMiddleware } from '../src/middleware/cashContext.js';
import {
  assertCashSessionMayOpen,
  consolidateJourney,
  isRosterComplete
} from '../src/services/cashJournalService.js';

function mockResponse() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
}

test('cash middleware resolves missing branch and point context from the users open session', async () => {
  const middleware = createCashContextMiddleware({
    dbQuery: async (_sql, params) => {
      assert.deepEqual(params, ['u1']);
      return {
        rows: [{
          id: 'session-1',
          branch_id: 1,
          emission_point_id: 8
        }]
      };
    }
  });
  const req = { user: { userId: 'u1' }, schemaName: 'tenant_test' };
  const res = mockResponse();
  let nextCalled = false;
  await middleware(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(req.cashSessionId, 'session-1');
  assert.equal(req.user.branchId, 1);
  assert.equal(req.user.emissionPointId, 8);
});

test('cash middleware uses the users open session instead of stale branch/point context', async () => {
  const middleware = createCashContextMiddleware({
    dbQuery: async (_sql, params) => {
      assert.deepEqual(params, ['u1']);
      return {
        rows: [{
          id: 'session-1',
          branch_id: 1,
          emission_point_id: 8
        }]
      };
    }
  });
  const req = {
    user: { branchId: 9, emissionPointId: 3, userId: 'u1' },
    schemaName: 'tenant_test'
  };
  const res = mockResponse();
  let nextCalled = false;
  await middleware(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.equal(req.cashSessionId, 'session-1');
  assert.equal(req.user.branchId, 1);
  assert.equal(req.user.emissionPointId, 8);
});

test('cash middleware rejects when no open session exists', async () => {
  const middleware = createCashContextMiddleware({
    dbQuery: async () => ({ rows: [] })
  });
  const req = {
    user: { userId: 'u1' },
    schemaName: 'tenant_test'
  };
  const res = mockResponse();
  await middleware(req, res, () => {});
  assert.equal(res.statusCode, 409);
  assert.equal(
    res.body.message,
    'No hay caja abierta. Debes aperturar caja antes de vender.'
  );
});

test('roster consolidation waits for every enabled participant', () => {
  assert.equal(isRosterComplete([
    { status: 'closed' },
    { status: 'pending' }
  ]), false);
  assert.equal(isRosterComplete([
    { status: 'closed' },
    { status: 'excluded' }
  ]), true);
});

test('opening another cash session is rejected after journey consolidation', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      assert.match(sql, /cash_register_journals/);
      return { rows: [{ status: 'completed' }] };
    }
  };

  await assert.rejects(
    assertCashSessionMayOpen(client, {
      schemaName: 'tenant_test',
      journeyId: 'journey-1',
      branchId: 1,
      emissionPointId: 8
    }),
    error => error.status === 409 && /jornada ya se cerró/.test(error.message)
  );
});

test('opening is rejected when a cash session is already open for the point', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('cash_register_journals')) {
        return { rows: [{ status: 'pending' }] };
      }
      if (sql.includes('cash_register_journal_participants')) {
        return { rows: [{ status: 'pending' }] };
      }
      if (sql.includes('cash_register_sessions')) {
        return { rows: [{ id: 'session-1' }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };

  await assert.rejects(
    assertCashSessionMayOpen(client, {
      schemaName: 'tenant_test',
      journeyId: 'journey-1',
      branchId: 1,
      emissionPointId: 8
    }),
    error => error.status === 409 && /Ya existe una caja abierta/.test(error.message)
  );
});

test('opening is rejected after the point participant is closed', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('cash_register_journals')) {
        return { rows: [{ status: 'pending' }] };
      }
      if (sql.includes('cash_register_journal_participants')) {
        return { rows: [{ status: 'closed' }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };

  await assert.rejects(
    assertCashSessionMayOpen(client, {
      schemaName: 'tenant_test',
      journeyId: 'journey-1',
      branchId: 1,
      emissionPointId: 8
    }),
    error => error.status === 409 && /ya se cerró en esta jornada/.test(error.message)
  );
});

test('running journal consolidation is not started twice', async () => {
  const client = {
    async query(sql) {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (sql.includes('FROM "') && sql.includes('cash_register_journals')) {
        return {
          rows: [{
            id: 'journal-1',
            status: 'running',
            snapshot: null,
            idempotency_key: 'cash-journey:1:2026-12-16'
          }]
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }
  };

  await assert.rejects(
    consolidateJourney(client, {
      schemaName: 'tenant_test',
      journey: { id: 'journal-1' },
      branchId: 1,
      journeyDate: '2026-12-16'
    }),
    error => error.status === 409
  );
});
