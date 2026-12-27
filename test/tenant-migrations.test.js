import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTenantMigrationArgs, replaceTenantSchema } from '../src/db/migrate.js';

const validArgs = [
  '--schema', 'tenant_demo',
  '--business-id', 'business-uuid',
  '--module', 'core',
  '--file', '00005-warehouse-inventory.sql',
  '--confirm-schema', 'tenant_demo'
];

test('targeted migration requires exact tenant confirmation and a bounded schema name', () => {
  assert.deepEqual(parseTenantMigrationArgs(validArgs), {
    schema: 'tenant_demo',
    'business-id': 'business-uuid',
    module: 'core',
    file: '00005-warehouse-inventory.sql',
    'confirm-schema': 'tenant_demo'
  });

  test('tenant placeholder substitution also replaces references inside PL/pgSQL bodies', () => {
    const sql = `CREATE FUNCTION "{SCHEMA}".example() RETURNS text AS $body$
      BEGIN
        RETURN '{SCHEMA}';
      END;
    $body$ LANGUAGE plpgsql;`;

    const processed = replaceTenantSchema(sql, 'tenant_demo');
    assert.equal(processed.includes('{SCHEMA}'), false);
    assert.match(processed, /CREATE FUNCTION "tenant_demo"\.example/);
    assert.match(processed, /RETURN 'tenant_demo'/);
  });

  assert.throws(
    () => parseTenantMigrationArgs(validArgs.map((value, index) =>
      index === validArgs.length - 1 ? 'tenant_other' : value
    )),
    /must exactly match/
  );
  assert.throws(
    () => parseTenantMigrationArgs(validArgs.map((value, index) =>
      index === 1 ? `tenant_${'a'.repeat(57)}` : value
    )),
    /valid tenant schema/
  );
});
