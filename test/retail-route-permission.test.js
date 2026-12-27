import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('retail order creation requires POS retail feature create permission', () => {
  const source = fs.readFileSync(
    new URL('../src/routes/retail.js', import.meta.url),
    'utf8'
  );
  assert.match(
    source,
    /requireAnyFeatureAction\(\['pos\.retail', 'pos\.sales', 'pos\.general'\], 'create'\)/
  );
});

test('retail dashboard includes unprinted sales from the current cash session', () => {
  const source = fs.readFileSync(
    new URL('../src/routes/retail.js', import.meta.url),
    'utf8'
  );
  const statsRoute = source.slice(
    source.indexOf("router.get('/stats', async (req, res) =>")
  );

  assert.match(statsRoute, /getDashboardCashSession\(schema, userId, today\)/);
  assert.match(statsRoute, /po\.session_id/);
  assert.match(statsRoute, /cash_session_id = \$1/);
  assert.doesNotMatch(statsRoute, /printed\s*=\s*TRUE/);
});

test('business-wide retail dashboard applies branch, emission-point, and period filters', () => {
  const source = fs.readFileSync(
    new URL('../src/routes/retail.js', import.meta.url),
    'utf8'
  );
  const generalStatsRoute = source.slice(
    source.indexOf("router.get('/stats', async (req, res, next) =>"),
    source.indexOf("router.get('/stats', async (req, res) =>")
  );

  assert.match(generalStatsRoute, /hasBusinessWideSalesAccess\(req\.user\)/);
  assert.match(generalStatsRoute, /parseDashboardId\(req\.query\.branch_id/);
  assert.match(generalStatsRoute, /req\.query\.emission_point_id/);
  assert.match(generalStatsRoute, /req\.query\.date_from/);
  assert.match(generalStatsRoute, /req\.query\.date_to/);
  assert.match(generalStatsRoute, /loadBusinessWideRetailStats/);
  assert.match(generalStatsRoute, /puntos_emision: emissionPoints/);
});

test('print station registration derives branch from emission points', () => {
  const source = fs.readFileSync(
    new URL('../src/routes/ordenes.js', import.meta.url),
    'utf8'
  );
  assert.match(source, /SELECT ep\.id, ep\.branch_id/);
  assert.doesNotMatch(source, /const requestedBranchId = Number/);
  assert.match(source, /resolvedBranchIds\.length !== 1/);
  assert.match(source, /crs\.emission_point_id = ANY/);
});

test('new orders require an authorized cash session and persist its scope', () => {
  const source = fs.readFileSync(
    new URL('../src/routes/ordenes.js', import.meta.url),
    'utf8'
  );
  assert.match(
    source,
    /router\.post\('\/', authMiddleware,[\s\S]*?requireFeatureAction\('orders\.create', 'create'\),\s*cashContextMiddleware,/
  );
  assert.match(source, /req\.cashSession\.branch_id/);
  assert.match(source, /req\.cashSession\.emission_point_id/);
});
