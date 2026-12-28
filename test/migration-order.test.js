import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync } from 'node:fs';
import { sortMigrationFiles } from '../src/db/migrate.js';

test('migration files are ordered by numeric version', () => {
  assert.deepEqual(
    sortMigrationFiles([
      '00010-business-owners.sql',
      '0002-admin-users.sql',
      '00041-inbox-module.sql',
      '0001-roles.sql',
      '0009-business-users.sql',
    ]),
    [
      '0001-roles.sql',
      '0002-admin-users.sql',
      '0009-business-users.sql',
      '00010-business-owners.sql',
      '00041-inbox-module.sql',
    ]
  );
});

test('cash register journal tables are created before context migrations use them', () => {
  const migrationName = '00015-cash-register-journals-and-participants.sql';
  const migrationDir = new URL('../src/db/migrations/tenant/core/', import.meta.url);
  const files = readdirSync(migrationDir).filter(file => file.endsWith('.sql'));
  const sortedFiles = sortMigrationFiles(files);
  const migration = readFileSync(new URL(
    `../src/db/migrations/tenant/core/${migrationName}`,
    import.meta.url
  ), 'utf8');

  assert.ok(
    sortedFiles.indexOf(migrationName) < sortedFiles.indexOf('00022-cash-register-closing-context.sql')
  );
  assert.match(migration, /CREATE TABLE IF NOT EXISTS "{SCHEMA}"\.cash_register_journals/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS "{SCHEMA}"\.cash_register_journal_participants/);
});
