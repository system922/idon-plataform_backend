import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const source = fs.readFileSync(
  new URL('../src/routes/inventoryRoutes.js', import.meta.url),
  'utf8'
);

test('inventory report read endpoints accept reports.inventory', () => {
  assert.match(
    source,
    /if \(req\.method === 'GET' \|\| req\.method === 'HEAD'\) \{\s*if \(req\.path === '\/physical'\) featureRefs\.push\('reports\.inventory'\);\s*action = 'read';/
  );
  assert.match(
    source,
    /if \(req\.method === 'GET' \|\| req\.method === 'HEAD'\) \{\s*featureRefs\.push\('reports\.inventory'\);\s*action = 'read';/
  );
});

test('reports.inventory does not grant inventory write actions', () => {
  assert.match(
    source,
    /featureRefs = \['inventory\.physical'\];\s*if \(req\.method === 'GET' \|\| req\.method === 'HEAD'\) \{\s*if \(req\.path === '\/physical'\) featureRefs\.push\('reports\.inventory'\);\s*action = 'read';\s*\} else if \(req\.method === 'POST'/
  );
  assert.match(
    source,
    /featureRefs = \['inventory\.adjustments'\];\s*if \(req\.method === 'GET' \|\| req\.method === 'HEAD'\) \{\s*featureRefs\.push\('reports\.inventory'\);\s*action = 'read';\s*\} else if \(req\.method === 'POST'/
  );
});
