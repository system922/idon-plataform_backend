// src/db/migrate.js
import { readdir, readFile, access } from 'fs/promises';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import pool, { getClient, query } from '../config/database.js';
import logger from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tenantSchemaPattern = /^tenant_[A-Za-z0-9_]{1,56}$/;
const moduleNamePattern = /^[A-Za-z0-9_-]+$/;
const migrationFilePattern = /^\d{5}-[A-Za-z0-9_-]+\.sql$/;

function assertTenantSchemaName(schemaName) {
  if (typeof schemaName !== 'string' || !tenantSchemaPattern.test(schemaName)) {
    throw new Error('A valid tenant schema name is required');
  }
}

export function replaceTenantSchema(sql, schemaName) {
  assertTenantSchemaName(schemaName);
  const processedSql = sql.replace(/{SCHEMA}/g, schemaName);
  if (processedSql.includes('{SCHEMA}')) {
    throw new Error('Unresolved tenant schema placeholder');
  }
  return processedSql;
}

export const sortMigrationFiles = (files) => [...files].sort((a, b) => {
  const aVersion = /^(\d+)-/.exec(a)?.[1];
  const bVersion = /^(\d+)-/.exec(b)?.[1];
  if (!aVersion || !bVersion) return a.localeCompare(b);
  return Number(aVersion) - Number(bVersion) || a.localeCompare(b);
});

// Helper para verificar existencia de directorio
const exists = async (p) => {
  try { await access(p); return true; }
  catch { return false; }
};

// ============================================================
// OBTENER MÓDULOS ACTIVOS DEL TENANT
// ============================================================
const getActiveModules = async (schemaName) => {
  const result = await query(`
    SELECT m.code
    FROM public.business_modules bm
    JOIN public.modules m ON bm.module_id = m.id
    JOIN public.businesses b ON bm.business_id = b.id
    WHERE b.schema_name = $1 AND bm.is_active = true
  `, [schemaName]);

  const modules = result.rows.map(row => row.code);
  logger.info(`Módulos activos para ${schemaName}: ${modules.join(', ')}`);
  return modules;
};

// ============================================================
// MIGRAR TENANT - SOLO MÓDULOS ACTIVOS
// ============================================================
export const migrateTenant = async (schemaName) => {
  assertTenantSchemaName(schemaName);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    
    // Crear schema si no existe
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
    
    // Obtener módulos activos del tenant
    const activeModules = await getActiveModules(schemaName);
    
    // Siempre migrar core primero
    const modulesToMigrate = ['core', ...activeModules.filter(m => m !== 'core')];
    
    for (const moduleName of modulesToMigrate) {
      await migrateTenantModule(client, schemaName, moduleName);
    }
    
    await client.query('COMMIT');
    logger.info(`Tenant schema ${schemaName} migrated successfully with modules: ${modulesToMigrate.join(', ')}`);
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`❌ Tenant migration for ${schemaName} failed:`, error);
    throw error;
  } finally {
    client.release();
  }
};

// ============================================================
// MIGRAR MÓDULO ESPECÍFICO DEL TENANT
// ============================================================
export const migrateTenantModule = async (client, schemaName, moduleName) => {
  assertTenantSchemaName(schemaName);
  if (!moduleNamePattern.test(moduleName)) throw new Error('Invalid tenant module name');
  const moduleDir = path.join(__dirname, 'migrations', 'tenant', moduleName);
  
  // Verificar si el directorio del módulo existe
  if (!(await exists(moduleDir))) {
    logger.warn(`Módulo ${moduleName} no tiene migraciones, saltando`);
    return;
  }
  
  try {
    const files = await readdir(moduleDir);
    const sortedFiles = sortMigrationFiles(files.filter(f => f.endsWith('.sql')));

    // Crear tabla de migraciones si no existe
    await client.query(`
      CREATE TABLE IF NOT EXISTS "${schemaName}".schema_migrations (
        id SERIAL PRIMARY KEY,
        version VARCHAR(50) NOT NULL UNIQUE,
        module VARCHAR(100) NOT NULL,
        description TEXT,
        applied_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      )
    `);

    // Obtener migraciones ya aplicadas
    const { rows: appliedRows } = await client.query(
      `SELECT version FROM "${schemaName}".schema_migrations WHERE module = $1`,
      [moduleName]
    );
    const applied = new Set(appliedRows.map(row => row.version));

    for (const file of sortedFiles) {
      const version = `${moduleName}_${file.replace('.sql', '')}`;
      if (applied.has(version)) {
        logger.debug(`Saltando migración ya aplicada: ${file}`);
        continue;
      }

      const filePath = path.join(moduleDir, file);
      const sql = await readFile(filePath, 'utf-8');
      const processedSql = replaceTenantSchema(sql, schemaName);
      
      logger.info(`Ejecutando migración: ${moduleName}/${file}`);
      
      await client.query('SAVEPOINT tenant_migration_file');
      try {
        await client.query(processedSql);
        await client.query(
          `INSERT INTO "${schemaName}".schema_migrations (version, module, description)
           VALUES ($1, $2, $3)
           ON CONFLICT (version) DO NOTHING`,
          [version, moduleName, file]
        );
        await client.query('RELEASE SAVEPOINT tenant_migration_file');
        logger.info(`Migración completada: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT tenant_migration_file');
        await client.query('RELEASE SAVEPOINT tenant_migration_file');
        throw err;
      }
    }
  } catch (error) {
    logger.error(`Error migrating module ${moduleName} for schema ${schemaName}:`, error);
    throw error;
  }
};

export function parseTenantMigrationArgs(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key.startsWith('--') || index + 1 >= args.length || args[index + 1].startsWith('--')) {
      throw new Error(`Invalid tenant migration argument: ${key}`);
    }
    const name = key.slice(2);
    if (!['schema', 'business-id', 'module', 'file', 'confirm-schema'].includes(name)) {
      throw new Error(`Unknown tenant migration argument: ${key}`);
    }
    if (parsed[name] !== undefined) throw new Error(`Duplicate tenant migration argument: ${key}`);
    parsed[name] = args[index + 1];
    index += 1;
  }

  const required = ['schema', 'business-id', 'module', 'file', 'confirm-schema'];
  for (const key of required) {
    if (!parsed[key]) throw new Error(`Missing required tenant migration argument: --${key}`);
  }
  assertTenantSchemaName(parsed.schema);
  if (parsed['confirm-schema'] !== parsed.schema) {
    throw new Error('--confirm-schema must exactly match --schema');
  }
  if (!moduleNamePattern.test(parsed.module)) throw new Error('Invalid tenant module name');
  if (!migrationFilePattern.test(parsed.file)) throw new Error('Invalid tenant migration file name');

  return parsed;
}

export async function migrateTenantFile({
  schemaName,
  businessId,
  moduleName,
  fileName,
  allowInactiveBusiness = false
}) {
  assertTenantSchemaName(schemaName);
  if (!moduleNamePattern.test(moduleName) || !migrationFilePattern.test(fileName)) {
    throw new Error('Invalid tenant migration target');
  }
  if (typeof allowInactiveBusiness !== 'boolean') {
    throw new Error('allowInactiveBusiness must be a boolean');
  }

  const moduleDir = path.join(__dirname, 'migrations', 'tenant', moduleName);
  const filePath = path.join(moduleDir, fileName);
  if (!(await exists(filePath))) throw new Error(`Tenant migration file not found: ${moduleName}/${fileName}`);

  const client = await getClient();
  try {
    await client.query('BEGIN');
    const { rows: businesses } = await client.query(
      `SELECT id
       FROM public.businesses
       WHERE id = $1
         AND schema_name = $2
         AND (is_active = TRUE OR $3::boolean)
       FOR SHARE`,
      [businessId, schemaName, allowInactiveBusiness]
    );
    if (businesses.length !== 1) {
      throw new Error('The active business does not authorize this tenant schema');
    }

    await client.query(`CREATE TABLE IF NOT EXISTS "${schemaName}".schema_migrations (
      id SERIAL PRIMARY KEY,
      version VARCHAR(50) NOT NULL UNIQUE,
      module VARCHAR(100) NOT NULL,
      description TEXT,
      applied_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    )`);

    const version = `${moduleName}_${fileName.replace(/\.sql$/, '')}`;
    if (moduleName === 'core' && fileName === '00005-warehouse-inventory-operations.sql') {
      const { rows: warehouseMigration } = await client.query(
        `SELECT version
         FROM "${schemaName}".schema_migrations
         WHERE version = 'core_00004-create-warehouses'`,
      );
      if (!warehouseMigration.length) {
        throw new Error('Apply core/00004-create-warehouses.sql before core/00005-warehouse-inventory-operations.sql');
      }
    }

    const { rows: applied } = await client.query(
      `SELECT version FROM "${schemaName}".schema_migrations WHERE version = $1`,
      [version]
    );
    if (applied.length > 0) {
      await client.query('COMMIT');
      logger.info(`Tenant migration already applied: ${schemaName}/${version}`);
      return { applied: false, version };
    }

    const sql = await readFile(filePath, 'utf-8');
    const processedSql = replaceTenantSchema(sql, schemaName);

    await client.query(processedSql);
    await client.query(
      `INSERT INTO "${schemaName}".schema_migrations (version, module, description)
       VALUES ($1, $2, $3)`,
      [version, moduleName, fileName]
    );
    await client.query('COMMIT');
    logger.info(`Tenant migration applied: ${schemaName}/${version}`);
    return { applied: true, version };
  } catch (error) {
    await client.query('ROLLBACK').catch(rollbackError => {
      logger.error(`Rollback failed for tenant migration ${schemaName}:`, rollbackError);
    });
    throw error;
  } finally {
    client.release();
  }
}

// ============================================================
// MIGRAR CONTROL PLANE
// ============================================================
export const migrateControlPlane = async () => {
  // ── Step 1: Run schema migrations (one transaction) ──────────────────────
  const migClient = await getClient();
  try {
    await migClient.query('BEGIN');

    const controlPlaneMigrationsDir = path.join(__dirname, 'migrations', 'control-plane');
    
    if (await exists(controlPlaneMigrationsDir)) {
      const files = await readdir(controlPlaneMigrationsDir);
      const sortedFiles = sortMigrationFiles(files.filter(f => f.endsWith('.sql')));

      for (const file of sortedFiles) {
        const filePath = path.join(controlPlaneMigrationsDir, file);
        const sql = await readFile(filePath, 'utf-8');
        logger.info(`📦 Running control-plane migration: ${file}`);
        await migClient.query(sql);
      }
    }

    await migClient.query('COMMIT');
    logger.info('Control-plane migrations completed');
  } catch (error) {
    await migClient.query('ROLLBACK');
    logger.error({ err: error }, 'Control-plane migration failed');
    throw error;
  } finally {
    migClient.release();
  }

  // ── Step 2: Register PL/pgSQL functions (separate transaction) ───────────
  const fnClient = await getClient();
  try {
    const functionsDir = path.join(__dirname, 'functions');
    if (await exists(functionsDir)) {
      const fnFiles = (await readdir(functionsDir)).filter(f => f.endsWith('.sql')).sort();
      for (const file of fnFiles) {
        const fnPath = path.join(functionsDir, file);
        const fnSql = await readFile(fnPath, 'utf-8');
        logger.info(`Registering DB function: ${file}`);
        await fnClient.query('BEGIN');
        await fnClient.query(fnSql);
        await fnClient.query('COMMIT');
      }
    }
    logger.info('Control-plane migrations completed successfully');
  } catch (error) {
    await fnClient.query('ROLLBACK').catch(() => {});
    logger.error({ err: error }, '❌ DB function registration failed');
    throw error;
  } finally {
    fnClient.release();
  }
};

// ============================================================
// ROLLBACK TENANT
// ============================================================
export const rollbackTenant = async (schemaName) => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
    await client.query('DELETE FROM public.businesses WHERE schema_name = $1', [schemaName]);
    await client.query('COMMIT');
    logger.info(`Tenant schema ${schemaName} rolled back successfully`);
  } catch (error) {
    await client.query('ROLLBACK');
    logger.error(`Tenant rollback for ${schemaName} failed:`, error);
    throw error;
  } finally {
    client.release();
  }
};

// ============================================================
// MIGRAR TODOS LOS TENANTS ACTIVOS
// ============================================================
const migrateActiveTenants = async ({ expectedCount, receivablesOnly = false } = {}) => {
  const tenants = await query(receivablesOnly ? `
    SELECT b.schema_name
    FROM public.businesses b
    WHERE b.is_active = true
      AND b.schema_name IS NOT NULL
      AND to_regclass(format('%I.%I', b.schema_name, 'accounts_receivable')) IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.business_modules bm
        JOIN public.modules m ON bm.module_id = m.id
        WHERE bm.business_id = b.id
          AND bm.is_active = true
          AND m.code = 'odontologia'
      )
    ORDER BY b.schema_name
  ` : `
    SELECT schema_name
    FROM public.businesses
    WHERE is_active = true AND schema_name IS NOT NULL
    ORDER BY schema_name
  `);

  if (expectedCount !== undefined && tenants.rows.length !== expectedCount) {
    throw new Error(
      `Se esperaban ${expectedCount} tenants en el alcance seleccionado, pero se encontraron ${tenants.rows.length}; no se aplicó ninguna migración`
    );
  }

  logger.info(`Tenants seleccionados para migrar: ${tenants.rows.map(tenant => tenant.schema_name).join(', ')}`);
  for (const tenant of tenants.rows) {
    await migrateTenant(tenant.schema_name);
  }

  logger.info(`Migraciones tenant completadas para ${tenants.rows.length} tenants`);
};

export const migrateInboxAllTenants = async () => {
  const { rows: tenants } = await query(`
    SELECT DISTINCT b.id::TEXT AS business_id, b.schema_name
    FROM public.businesses b
    JOIN public.business_modules bm
      ON bm.business_id = b.id AND bm.is_active = TRUE
    JOIN public.modules m
      ON m.id = bm.module_id AND m.code = 'inbox' AND m.is_active = TRUE
    WHERE b.schema_name ~ '^tenant_[A-Za-z0-9_]{1,56}$'
    ORDER BY b.schema_name
  `);
  logger.info(`Tenants seleccionados para la migración del inbox: ${tenants.length}`);
  for (const tenant of tenants) {
    await migrateTenantFile({
      schemaName: tenant.schema_name,
      businessId: tenant.business_id,
      moduleName: 'core',
      fileName: '00025-notification-inbox.sql',
      allowInactiveBusiness: true,
    });
  }
};

// ============================================================
// MAIN - EJECUTAR MIGRACIONES
// ============================================================
const run = async (mode = 'all') => {
  try {
    if (['tenant', 'all'].includes(mode) && process.env.ALLOW_BULK_TENANT_MIGRATION !== 'true') {
      throw new Error('Set ALLOW_BULK_TENANT_MIGRATION=true to authorize bulk tenant migrations');
    }

    if (mode === 'tenant') {
      await migrateActiveTenants({ expectedCount: 4, receivablesOnly: true });
    } else if (mode === 'tenant-target') {
      if (process.env.ALLOW_TENANT_MIGRATION !== 'true') {
        throw new Error('Set ALLOW_TENANT_MIGRATION=true to authorize a targeted tenant migration');
      }
      const target = parseTenantMigrationArgs(process.argv.slice(3));
      const result = await migrateTenantFile({
        schemaName: target.schema,
        businessId: target['business-id'],
        moduleName: target.module,
        fileName: target.file
      });
      logger.info(`Targeted tenant migration result: ${JSON.stringify(result)}`);
    } else if (mode === 'tenant-inbox') {
      if (process.env.ALLOW_INBOX_MIGRATION !== 'true') {
        throw new Error('Set ALLOW_INBOX_MIGRATION=true to authorize the inbox migration across all tenant schemas');
      }
      await migrateInboxAllTenants();
    } else if (mode === 'control-plane') {
      await migrateControlPlane();
    } else if (mode === 'all') {
      await migrateControlPlane();
      await migrateActiveTenants();
    } else {
      throw new Error(`Modo de migración desconocido: ${mode}. Usa tenant-target, tenant, control-plane o all.`);
    }

    logger.info(`Migraciones completadas (modo: ${mode})`);
    process.exit(0);
  } catch (error) {
    logger.error('Error en migraciones:', error);
    process.exit(1);
  }
};

// Ejecutar si se llama directamente
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run(process.argv[2] || 'all');
}
