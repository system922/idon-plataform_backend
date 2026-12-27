import assert from 'node:assert/strict';
import test from 'node:test';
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
