import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const connectionString = process.env.INVENTORY_TEST_DATABASE_URL;
let parsedUrl;
try {
  parsedUrl = connectionString ? new URL(connectionString) : null;
} catch {
  parsedUrl = null;
}
const databaseName = parsedUrl?.pathname.replace(/^\//, '') || '';
const isSafeIsolatedDatabase = Boolean(
  parsedUrl &&
  ['localhost', '127.0.0.1', '::1'].includes(parsedUrl.hostname) &&
  /^inventory_test_[a-z0-9_]+$/i.test(databaseName)
);

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quoteIdentifier = value => `"${String(value).replace(/"/g, '""')}"`;

test('inbox isolates tenant and user reads, supports pagination, expiry and global announcements', {
  skip: isSafeIsolatedDatabase
    ? false
    : 'Set INVENTORY_TEST_DATABASE_URL to a loopback-only database named inventory_test_*',
}, async t => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = connectionString;
  const { Pool } = pg;
  const fixturePool = new Pool({ connectionString });
  let backendPool;
  const suffix = randomUUID().replace(/-/g, '');
  const businessA = randomUUID();
  const businessB = randomUUID();
  const userA1 = randomUUID();
  const userA2 = randomUUID();
  const userB = randomUUID();
  const schemaA = `tenant_inbox_${suffix.slice(0, 24)}`;
  const schemaB = `tenant_inbox_other_${suffix.slice(0, 20)}`;
  const announcementKey = `inbox-test:${suffix}`;

  try {
    const fixture = await fixturePool.connect();
    try {
      await fixture.query(`
        CREATE TABLE IF NOT EXISTS public.businesses (
          id UUID PRIMARY KEY,
          slug TEXT UNIQUE,
          name TEXT NOT NULL,
          schema_name TEXT UNIQUE NOT NULL,
          is_active BOOLEAN NOT NULL DEFAULT TRUE
        );
        CREATE TABLE IF NOT EXISTS public.subscriptions (
          id UUID PRIMARY KEY,
          business_id UUID
        );
        CREATE TABLE IF NOT EXISTS public.subscription_line_items (
          id UUID PRIMARY KEY,
          subscription_id UUID,
          module_id UUID
        );
        CREATE TABLE IF NOT EXISTS public.modules (
          id UUID PRIMARY KEY,
          code TEXT
        )
      `);

      const { rows: businessColumns } = await fixture.query(
        `SELECT column_name
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'businesses'`
      );
      const businessColumnNames = new Set(businessColumns.map(row => row.column_name));
      let businessTypeId = null;
      if (businessColumnNames.has('business_type_id')) {
        const { rows: types } = await fixture.query(
          'SELECT id FROM public.business_types ORDER BY id LIMIT 1'
        );
        if (!types.length) {
          t.skip('The isolated database needs at least one public.business_types row');
          return;
        }
        businessTypeId = types[0].id;
      }

      const announcementsSql = await readFile(
        path.join(projectRoot, 'src/db/migrations/control-plane/00035-system-announcements.sql'),
        'utf8'
      );
      await fixture.query(announcementsSql);
      await fixture.query(`CREATE SCHEMA ${quoteIdentifier(schemaA)}`);
      await fixture.query(`CREATE SCHEMA ${quoteIdentifier(schemaB)}`);
      for (const [schema, users] of [[schemaA, [userA1, userA2]], [schemaB, [userB]]]) {
        await fixture.query(`
          CREATE TABLE ${quoteIdentifier(schema)}.users (
            id UUID PRIMARY KEY,
            is_active BOOLEAN NOT NULL DEFAULT TRUE
          );
          CREATE TABLE ${quoteIdentifier(schema)}.roles (
            id UUID PRIMARY KEY,
            name TEXT NOT NULL
          )
        `);
        for (const userId of users) {
          await fixture.query(
            `INSERT INTO ${quoteIdentifier(schema)}.users (id) VALUES ($1)`,
            [userId]
          );
        }
      }

      const migration = await readFile(
        path.join(projectRoot, 'src/db/migrations/tenant/core/00025-notification-inbox.sql'),
        'utf8'
      );
      for (const schema of [schemaA, schemaB]) {
        await fixture.query(migration.replaceAll('{SCHEMA}', schema));
      }

      const insertBusiness = async (id, name, schema, suffixText) => {
        const hasBusinessType = businessColumnNames.has('business_type_id');
        const columns = hasBusinessType
          ? 'id, slug, name, schema_name, business_type_id, is_active'
          : 'id, slug, name, schema_name, is_active';
        const placeholders = hasBusinessType
          ? '$1, $2, $3, $4, $5, $6'
          : '$1, $2, $3, $4, $5';
        const values = hasBusinessType
          ? [id, `inbox-${suffixText}`, name, schema, businessTypeId, true]
          : [id, `inbox-${suffixText}`, name, schema, true];
        await fixture.query(
          `INSERT INTO public.businesses (${columns}) VALUES (${placeholders})`,
          values
        );
      };
      await insertBusiness(businessA, 'Inbox test A', schemaA, `${suffix}-a`);
      await insertBusiness(businessB, 'Inbox test B', schemaB, `${suffix}-b`);
    } finally {
      fixture.release();
    }

    ({ default: backendPool } = await import('../src/config/database.js'));
    const {
      createInboxNotification,
      getInboxDetail,
      listInbox,
      markAllInboxRead,
      markInboxRead,
      publishSystemAnnouncement,
    } = await import('../src/services/inboxService.js');

    const createExample = async (businessId, schemaName, title, idempotencyKey) => {
      const result = await createInboxNotification({
        businessId,
        schemaName,
        notification: {
          type: 'CUSTOM',
          category: 'OPERATIONAL',
          severity: 'INFO',
          audience: { type: 'TENANT' },
          title,
          message: `${title} message`,
          idempotencyKey,
        },
      });
      return result;
    };

    const aFirst = await createExample(businessA, schemaA, 'Tenant A first', `${suffix}:a:first`);
    const aSecond = await createExample(businessA, schemaA, 'Tenant A second', `${suffix}:a:second`);
    await createExample(businessB, schemaB, 'Tenant B only', `${suffix}:b:first`);

    const listA = await listInbox({
      schemaName: schemaA, businessId: businessA, userId: userA1, limit: 20,
    });
    const listB = await listInbox({
      schemaName: schemaB, businessId: businessB, userId: userB, limit: 20,
    });
    assert.deepEqual(listA.data.map(item => item.title).sort(), ['Tenant A first', 'Tenant A second']);
    assert.deepEqual(listB.data.map(item => item.title), ['Tenant B only']);
    assert.equal(listA.data.some(item => item.title === 'Tenant B only'), false);

    await markInboxRead({
      schemaName: schemaA, businessId: businessA, userId: userA1,
      source: 'tenant', id: aFirst.id,
    });
    const userA2BeforeReadAll = await listInbox({
      schemaName: schemaA, businessId: businessA, userId: userA2, isRead: false, limit: 20,
    });
    assert.equal(userA2BeforeReadAll.data.length, 2);

    const firstPage = await listInbox({
      schemaName: schemaA, businessId: businessA, userId: userA2, limit: 1,
    });
    const secondPage = await listInbox({
      schemaName: schemaA, businessId: businessA, userId: userA2,
      limit: 1, cursor: firstPage.nextCursor,
    });
    assert.ok(firstPage.nextCursor);
    assert.notEqual(firstPage.data[0].id, secondPage.data[0].id);

    await markAllInboxRead({ schemaName: schemaA, businessId: businessA, userId: userA1 });
    const userA1AfterReadAll = await listInbox({
      schemaName: schemaA, businessId: businessA, userId: userA1, isRead: false, limit: 20,
    });
    const userA2AfterReadAll = await listInbox({
      schemaName: schemaA, businessId: businessA, userId: userA2, isRead: false, limit: 20,
    });
    assert.equal(userA1AfterReadAll.unreadCount, 0);
    assert.equal(userA2AfterReadAll.unreadCount, 2);

    const expiryClient = await fixturePool.connect();
    try {
      await expiryClient.query(
        `UPDATE ${quoteIdentifier(schemaA)}.notifications
         SET created_at = NOW() - INTERVAL '2 days',
             expires_at = NOW() - INTERVAL '1 day'
         WHERE id = $1`,
        [aSecond.id]
      );
    } finally {
      expiryClient.release();
    }
    const afterExpiry = await listInbox({
      schemaName: schemaA, businessId: businessA, userId: userA2, limit: 20,
    });
    assert.equal(afterExpiry.data.some(item => item.id === aSecond.id), false);

    const announcement = await publishSystemAnnouncement({
      title: 'Tenant A announcement',
      message: 'Visible to only one test tenant',
      audience: { scope: 'selected', businessIds: [businessA] },
      idempotencyKey: announcementKey,
    });
    const systemA = await getInboxDetail({
      schemaName: schemaA, businessId: businessA, userId: userA1,
      source: 'system', id: announcement.id,
    });
    assert.equal(systemA.title, 'Tenant A announcement');
    await assert.rejects(
      getInboxDetail({
        schemaName: schemaB, businessId: businessB, userId: userB,
        source: 'system', id: announcement.id,
      }),
      error => error.status === 404
    );
    await markInboxRead({
      schemaName: schemaA, businessId: businessA, userId: userA1,
      source: 'system', id: announcement.id,
    });
    const userA2System = await getInboxDetail({
      schemaName: schemaA, businessId: businessA, userId: userA2,
      source: 'system', id: announcement.id,
    });
    assert.equal(userA2System.isRead, false);
  } finally {
    if (backendPool) await backendPool.end();
    const cleanup = await fixturePool.connect();
    try {
      await cleanup.query('BEGIN');
      await cleanup.query('DELETE FROM public.businesses WHERE id = ANY($1::UUID[])', [
        [businessA, businessB],
      ]);
      await cleanup.query('DELETE FROM public.system_announcements WHERE idempotency_key = $1', [
        announcementKey,
      ]);
      await cleanup.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaA)} CASCADE`);
      await cleanup.query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaB)} CASCADE`);
      await cleanup.query('COMMIT');
    } catch (error) {
      await cleanup.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      cleanup.release();
      await fixturePool.end();
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    }
  }
});
