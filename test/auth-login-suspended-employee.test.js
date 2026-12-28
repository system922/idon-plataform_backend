import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import bcrypt from 'bcrypt';
import pool from '../src/config/database.js';

process.env.RESEND_API_KEY ||= 'test-key-not-used';
const { login } = await import('../src/services/authService.js');

const originalPoolQuery = pool.query;

test('employee login is rejected with a suspension code and no session token', async t => {
  const password = 'valid-password';
  const passwordHash = await bcrypt.hash(password, 4);
  const statements = [];
  pool.query = async (sql, params) => {
    statements.push({ sql, params });

    if (sql.includes('FROM public.admin_users')) return { rows: [] };
    if (sql.includes('FROM public.users u')) return { rows: [] };
    if (sql.includes('FROM public.businesses b')) {
      return {
        rows: [{
          id: 'business-suspended',
          slug: 'suspended-business',
          name: 'Suspended Business',
          schema_name: 'tenant_suspended',
          is_active: false,
          is_verified: true,
          subscription_status: 'suspended',
          suspended_at: new Date(),
          membership_is_active: true,
        }],
      };
    }
    if (sql.includes('FROM "tenant_suspended".users')) {
      return {
        rows: [{
          id: 'employee-1',
          email: 'employee@example.test',
          password_hash: passwordHash,
          first_name: 'Test',
          last_name: 'Employee',
          is_active: true,
          role_id: 3,
        }],
      };
    }
    if (sql.includes('user_branch_assignments')) {
      return { rows: [{ id: 8 }] };
    }
    if (sql.includes('FROM "tenant_suspended".roles')) return { rows: [] };
    if (sql.startsWith('INSERT INTO public.refresh_tokens')) {
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unexpected mocked query: ${sql}`);
  };
  t.after(() => {
    pool.query = originalPoolQuery;
  });

  await assert.rejects(
    login('employee@example.test', password),
    error => error.code === 'BUSINESS_SUSPENDED' &&
      error.statusCode === 403 &&
      error.message.includes('se encuentra suspendido')
  );
  assert.ok(statements.some(({ sql }) =>
    sql.includes('b.is_active = FALSE') && sql.includes('b.is_verified = TRUE')
  ));
  assert.ok(!statements.some(({ sql }) => sql.includes('FROM public.billing_history')));
  assert.ok(!statements.some(({ sql }) => sql.startsWith('INSERT INTO public.refresh_tokens')));
});

test('schema employee refresh context includes selected branch and business', () => {
  const source = fs.readFileSync(
    new URL('../src/services/authService.js', import.meta.url),
    'utf8'
  );
  assert.match(
    source,
    /generateRefreshToken\(\s*schemaUser\.id,\s*'schema',\s*biz\.schema_name,\s*branchId,\s*null,\s*biz\.id\s*\)/
  );
});

test('employee login is rejected with no-branch code when branch assignments are removed', async t => {
  const password = 'valid-password';
  const passwordHash = await bcrypt.hash(password, 4);
  const statements = [];
  pool.query = async (sql, params) => {
    statements.push({ sql, params });

    if (sql.includes('FROM public.admin_users')) return { rows: [] };
    if (sql.includes('FROM public.users u')) return { rows: [] };
    if (sql.includes('FROM public.businesses b')) {
      return {
        rows: [{
          id: 'business-active',
          slug: 'active-business',
          name: 'Active Business',
          schema_name: 'tenant_active',
          is_active: true,
          is_verified: true,
          subscription_status: 'active',
          suspended_at: null,
          membership_is_active: true,
        }],
      };
    }
    if (sql.includes('FROM "tenant_active".users')) {
      return {
        rows: [{
          id: 'employee-2',
          email: 'employee-no-branch@example.test',
          password_hash: passwordHash,
          first_name: 'Test',
          last_name: 'Employee',
          is_active: true,
          role_id: 3,
        }],
      };
    }
    if (sql.includes('user_branch_assignments')) return { rows: [] };
    if (sql.includes('FROM "tenant_active".roles')) return { rows: [] };
    if (sql.startsWith('INSERT INTO public.refresh_tokens')) {
      return { rows: [], rowCount: 1 };
    }

    throw new Error(`Unexpected mocked query: ${sql}`);
  };
  t.after(() => {
    pool.query = originalPoolQuery;
  });

  await assert.rejects(
    login('employee-no-branch@example.test', password),
    error => error.code === 'NO_BRANCH_ASSIGNED' &&
      error.statusCode === 403 &&
      error.message.includes('Sin sucursal asignada')
  );
  assert.ok(!statements.some(({ sql }) => sql.includes('FROM public.billing_history')));
  assert.ok(!statements.some(({ sql }) => sql.startsWith('INSERT INTO public.refresh_tokens')));
});
