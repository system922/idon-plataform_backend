import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createNeonBackupService,
  normalizeNeonError,
  scheduleSupportForPlan,
} from './neonBackupService.js';

const config = {
  apiKey: 'test-neon-key',
  projectId: 'rough-dream-84402529',
  branchId: 'br-steep-snow-bde2aul4',
  baseUrl: 'https://console.neon.tech/api/v2',
  configured: true,
  missing: [],
};

function createQueryStub() {
  const statements = [];
  return {
    statements,
    queryFn: async (sql, params) => {
      statements.push({ sql, params });
      if (sql.includes('RETURNING id')) return { rows: [{ id: 'run-id' }] };
      return { rows: [] };
    },
  };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
  };
}

test('maps Neon auth, permission, missing-resource, and rate-limit errors clearly', () => {
  assert.equal(normalizeNeonError(401).message, 'Neon rechazó las credenciales de API. Verifica NEON_API_KEY.');
  assert.equal(normalizeNeonError(403).statusCode, 403);
  assert.equal(normalizeNeonError(404).statusCode, 404);
  assert.equal(normalizeNeonError(429).statusCode, 429);
});

test('redacts API credentials from Neon error messages', async () => {
  const service = createNeonBackupService({
    config,
    queryFn: createQueryStub().queryFn,
    fetchImpl: async () => jsonResponse(400, {
      message: 'Rejected test-neon-key; Authorization: Bearer another-secret',
    }),
  });

  await assert.rejects(service.listSnapshots(), error => {
    assert.equal(error.statusCode, 400);
    assert.doesNotMatch(error.message, /test-neon-key|another-secret/);
    return true;
  });
});

test('detects Free and paid schedule eligibility from the Neon subscription type', () => {
  assert.equal(scheduleSupportForPlan('free_v3'), false);
  assert.equal(scheduleSupportForPlan('scale_v3'), true);
  assert.equal(scheduleSupportForPlan('agent_v3'), null);
});

test('creates a snapshot only on the configured branch and records the run', async () => {
  const db = createQueryStub();
  let capturedUrl;
  let capturedOptions;
  const service = createNeonBackupService({
    config,
    queryFn: db.queryFn,
    now: () => new Date('2026-12-22T19:00:00.000Z'),
    fetchImpl: async (url, options) => {
      capturedUrl = new URL(url);
      capturedOptions = options;
      return jsonResponse(200, {
        snapshot: {
          id: 'snap-blue-sky-12345678',
          name: 'nightly-dev',
          source_branch_id: config.branchId,
          created_at: '2026-12-22T19:00:00.000Z',
          manual: true,
          full_size: 4096,
        },
      });
    },
  });

  const snapshot = await service.createSnapshot({ name: 'nightly-dev', userId: 'admin-id' });

  assert.equal(capturedUrl.pathname, `/api/v2/projects/${config.projectId}/branches/${config.branchId}/snapshot`);
  assert.equal(capturedUrl.searchParams.get('name'), 'nightly-dev');
  assert.equal(capturedOptions.method, 'POST');
  assert.equal(capturedOptions.headers.Authorization, 'Bearer test-neon-key');
  assert.equal(snapshot.id, 'snap-blue-sky-12345678');
  assert.equal(snapshot.size_bytes, 4096);
  assert.equal(db.statements.length, 2);
  assert.match(db.statements[0].sql, /INSERT INTO public\.backup_runs/);
  assert.match(db.statements[1].sql, /status = 'completed'/);
});

test('restores a listed snapshot into a new branch without finalizing or swapping', async () => {
  const db = createQueryStub();
  const requests = [];
  const service = createNeonBackupService({
    config,
    queryFn: db.queryFn,
    fetchImpl: async (url, options) => {
      const requestUrl = new URL(url);
      requests.push({ requestUrl, options });
      if (options.method === 'POST') {
        return jsonResponse(200, {
          branch: {
            id: 'br-restored-12345678',
            name: 'recovery-preview',
            parent_id: config.branchId,
            current_state: 'init',
          },
        });
      }
      return jsonResponse(200, {
        snapshots: [{
          id: 'snap-blue-sky-12345678',
          source_branch_id: config.branchId,
        }],
      });
    },
  });

  const restored = await service.restoreToBranch({
    snapshotId: 'snap-blue-sky-12345678',
    name: 'recovery-preview',
    userId: 'admin-id',
  });

  assert.equal(requests.length, 2);
  assert.match(requests[1].requestUrl.pathname, /\/snapshots\/snap-blue-sky-12345678\/restore$/);
  assert.deepEqual(JSON.parse(requests[1].options.body), {
    name: 'recovery-preview',
    finalize_restore: false,
  });
  assert.equal(restored.branch.id, 'br-restored-12345678');
  assert.equal(db.statements[0].params[4], 'restore');
});

test('refuses to restore a snapshot from any branch other than the configured branch', async () => {
  const db = createQueryStub();
  let postCalled = false;
  const service = createNeonBackupService({
    config,
    queryFn: db.queryFn,
    fetchImpl: async (url, options) => {
      if (options.method === 'POST') postCalled = true;
      return jsonResponse(200, {
        snapshots: [{
          id: 'snap-other-branch-123',
          source_branch_id: 'br-not-allowed-123',
        }],
      });
    },
  });

  await assert.rejects(
    service.restoreToBranch({ snapshotId: 'snap-other-branch-123', userId: 'admin-id' }),
    error => error.statusCode === 404
  );
  assert.equal(postCalled, false);
  assert.match(db.statements.at(-1).sql, /status = 'failed'/);
});
