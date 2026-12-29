import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClient, query } from '../config/database.js';
import { migrateTenantModule, replaceTenantSchema } from '../db/migrate.js';
import logger from '../utils/logger.js';

const businessIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tenantSchemaPattern = /^tenant_[A-Za-z0-9_]{1,56}$/;
const seedDocumentTypes = ['01', '04', '05', '06', '07'];
const seedMigrationVersions = [
  'core_00001-add-pos-order-inventory-processed-at',
  'core_00002-create-receivable-payments',
  'einvoicing_00001-add-p12-base64',
];
const serviceDirectory = path.dirname(fileURLToPath(import.meta.url));
const coreTenantMigrationsDirectory = path.resolve(
  serviceDirectory,
  '../db/migrations/tenant/core'
);
const coreMigrationRequirements = new Map([
  ['00001-add-pos-order-inventory-processed-at.sql', ['pos']],
  ['00002-create-receivable-payments.sql', ['accounting', 'pos', 'activos_retornables']],
  ['00003-configurable-bxgy-discounts.sql', ['pos']],
  ['00005-warehouse-inventory-operations.sql', ['inventory', 'purchases', 'activos_retornables']],
  ['00006-water-distribution-daily-routes.sql', ['activos_retornables']],
  ['00007-water-route-loaned-containers.sql', ['activos_retornables']],
  ['00008-water-refill-container-totals.sql', ['activos_retornables']],
  ['00009-water-route-liquid-returns.sql', ['activos_retornables']],
  ['00010-cash-register-sessions.sql', ['pos', 'activos_retornables']],
  ['00011-water-distributor-bonuses.sql', ['activos_retornables']],
  ['00013-fractional-recipe-costs.sql', ['inventory', 'purchases', 'kitchen']],
  ['00014-water-route-delivery-editing.sql', ['activos_retornables']],
  ['00016-link-order-payments-to-cash-sessions.sql', ['pos', 'activos_retornables']],
  ['00017-expenses-branch-id.sql', ['accounting', 'pos', 'activos_retornables']],
  ['00018-accounts-payable-branch-id.sql', ['accounting']],
  ['00018-employee-branch-assignments.sql', ['employees']],
  ['00019-employee-schedule-branch-id.sql', ['employees']],
  ['00020-safe-order-printing.sql', ['pos']],
  ['00021-corrective-safe-order-printing.sql', ['pos']],
  ['00022-cash-register-closing-context.sql', ['pos']],
  ['00023-cash-register-opening-context.sql', ['pos']],
  ['00024-cash-drawer-session-movements.sql', ['pos', 'activos_retornables']],
  ['00029-physical-raw-material-inventories.sql', ['inventory']],
  ['00044-inventory-cost-precision-5.sql', ['inventory', 'purchases', 'activos_retornables']],
  ['00045-supplier-receiving-cost-precision-5.sql', ['suppliers', 'purchases', 'activos_retornables']],
]);
const getProvisionerModules = activeModules => {
  const modules = new Set(activeModules);
  let changed = true;

  while (changed) {
    changed = false;
    const add = module => {
      if (!modules.has(module)) {
        modules.add(module);
        changed = true;
      }
    };

    if (modules.has('purchases')) {
      add('suppliers');
      add('inventory');
    }
    if (
      ['kitchen', 'tables', 'delivery', 'einvoicing', 'orders', 'retail']
        .some(module => modules.has(module))
    ) {
      add('pos');
    }
    if (modules.has('accounting')) add('einvoicing');
  }

  return modules;
};

export class MigrationError extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.name = 'MigrationError';
    this.statusCode = statusCode;
  }
}

const assertBusinessId = businessId => {
  if (typeof businessId !== 'string' || !businessIdPattern.test(businessId)) {
    throw new MigrationError('Identificador de negocio inválido', 400);
  }
};

const assertTenantSchema = schemaName => {
  if (typeof schemaName !== 'string' || !tenantSchemaPattern.test(schemaName)) {
    throw new MigrationError('El negocio no tiene un esquema tenant válido', 400);
  }
};

const quoteIdentifier = identifier =>
  `"${String(identifier).replace(/"/g, '""')}"`;

const ensureMigrationInfrastructure = async () => {
  const { rows } = await query(
    `SELECT
       to_regclass('public.migration_runs') IS NOT NULL AS migration_runs_present,
       to_regclass('public.audit_logs') IS NOT NULL AS audit_logs_present`
  );
  if (!rows[0]?.migration_runs_present || !rows[0]?.audit_logs_present) {
    throw new MigrationError(
      'Falta instalar src/db/functions/migration_runs.sql en el control-plane',
      503
    );
  }
};

const loadBusinessContext = async (db, businessId) => {
  assertBusinessId(businessId);
  const { rows: businessRows } = await db.query(
    `SELECT id, name, slug, schema_name
     FROM public.businesses
     WHERE id = $1`,
    [businessId]
  );
  if (!businessRows.length) {
    throw new MigrationError('Negocio no encontrado', 404);
  }

  const business = businessRows[0];
  assertTenantSchema(business.schema_name);

  const { rows: moduleRows } = await db.query(
    `SELECT m.code
     FROM public.business_modules bm
     JOIN public.modules m ON m.id = bm.module_id
     WHERE bm.business_id = $1 AND bm.is_active = TRUE
     ORDER BY m.code`,
    [businessId]
  );
  const modules = moduleRows.map(row => row.code);
  if (!modules.length) {
    throw new MigrationError('El negocio no tiene módulos activos', 409);
  }

  const { rows: featureRows } = await db.query(
    `SELECT f.code, f.name
     FROM public.business_features bf
     JOIN public.features f ON f.id = bf.feature_id
     WHERE bf.business_id = $1 AND bf.is_active = TRUE
     ORDER BY f.code`,
    [businessId]
  );

  const { rows: requestRows } = await db.query(
    `SELECT user_id
     FROM public.business_registration_requests
     WHERE provisioned_business_id = $1 AND status = 'approved'
     ORDER BY requested_at DESC NULLS LAST
     LIMIT 1`,
    [businessId]
  );
  let creatorUserId = requestRows[0]?.user_id;
  if (!creatorUserId) {
    const { rows: ownerRows } = await db.query(
      `SELECT user_id
       FROM public.business_users
       WHERE business_id = $1 AND is_owner = TRUE AND is_active = TRUE
       ORDER BY user_id
       LIMIT 1`,
      [businessId]
    );
    creatorUserId = ownerRows[0]?.user_id;
  }
  if (!creatorUserId) {
    throw new MigrationError('No se encontró un usuario propietario activo para el negocio', 409);
  }

  return {
    ...business,
    modules,
    features: featureRows,
    creatorUserId,
  };
};

const validateModuleSelection = (requestedModules, activeModules) => {
  if (requestedModules === undefined) return activeModules;
  if (
    !Array.isArray(requestedModules) ||
    requestedModules.some(module => typeof module !== 'string') ||
    new Set(requestedModules).size !== requestedModules.length
  ) {
    throw new MigrationError('La lista de módulos solicitada no es válida', 400);
  }

  const requested = [...requestedModules].sort();
  const active = [...activeModules].sort();
  if (requested.length !== active.length || requested.some((module, index) => module !== active[index])) {
    throw new MigrationError('La migración debe usar exactamente los módulos activos del negocio', 409);
  }
  return activeModules;
};

const getSchemaObjects = async (db, schemaName) => {
  const { rows: tables } = await db.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = $1 AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
    [schemaName]
  );
  const { rows: columns } = await db.query(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = $1
     ORDER BY table_name, ordinal_position`,
    [schemaName]
  );
  const { rows: indexes } = await db.query(
    `SELECT tablename, indexname
     FROM pg_catalog.pg_indexes
     WHERE schemaname = $1
     ORDER BY tablename, indexname`,
    [schemaName]
  );
  const { rows: constraints } = await db.query(
    `SELECT relation.relname AS table_name, constraint_row.conname AS constraint_name
     FROM pg_catalog.pg_constraint constraint_row
     JOIN pg_catalog.pg_class relation ON relation.oid = constraint_row.conrelid
     JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
     WHERE namespace.nspname = $1
     ORDER BY relation.relname, constraint_row.conname`,
    [schemaName]
  );

  return {
    tables: tables.map(row => row.table_name),
    columns: columns.map(row => `${row.table_name}.${row.column_name}`),
    indexes: indexes.map(row => `${row.tablename}.${row.indexname}`),
    constraints: constraints.map(row => `${row.table_name}.${row.constraint_name}`),
  };
};

const countRows = async (db, schemaName, tableName, predicate, parameters, tables) => {
  if (!tables.has(tableName)) return 0;
  const relation = `${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)}`;
  const { rows } = await db.query(
    `SELECT COUNT(*)::integer AS count FROM ${relation} WHERE ${predicate}`,
    parameters
  );
  return Number(rows[0]?.count || 0);
};

const getSeedSnapshot = async (db, business, tables) => {
  const seedRows = [
    {
      key: 'roles',
      expected: 4,
      actual: await countRows(
        db, business.schema_name, 'roles', 'name = ANY($1::text[])',
        [['owner', 'admin', 'manager', 'cashier']], tables
      ),
    },
    {
      key: 'branches:MATRIZ',
      expected: 1,
      actual: await countRows(
        db, business.schema_name, 'branches', 'code = $1', ['MATRIZ'], tables
      ),
    },
    {
      key: 'emission_points:001',
      expected: 1,
      actual: await countRows(
        db, business.schema_name, 'emission_points', 'code = $1', ['001'], tables
      ),
    },
    {
      key: 'warehouses:CENTRAL',
      expected: 1,
      actual: await countRows(
        db, business.schema_name, 'warehouses', 'type = $1', ['CENTRAL'], tables
      ),
    },
    {
      key: 'sri_sequences',
      expected: seedDocumentTypes.length,
      actual: await countRows(
        db, business.schema_name, 'sri_sequences',
        'document_type = ANY($1::text[])', [seedDocumentTypes], tables
      ),
    },
    {
      key: 'schema_migrations',
      expected: seedMigrationVersions.length,
      actual: await countRows(
        db, business.schema_name, 'schema_migrations',
        'version = ANY($1::text[])', [seedMigrationVersions], tables
      ),
    },
    {
      key: 'tenant_user',
      expected: 1,
      actual: await countRows(
        db, business.schema_name, 'users', 'id = $1', [business.creatorUserId], tables
      ),
    },
    {
      key: 'user_branch_assignment',
      expected: 1,
      actual: await countRows(
        db, business.schema_name, 'user_branch_assignments',
        'user_id = $1', [business.creatorUserId], tables
      ),
    },
  ];

  return seedRows;
};

const tenantSignatureSql = `
  SELECT md5(COALESCE(string_agg(definition, E'\\n' ORDER BY definition), '')) AS signature
  FROM (
    SELECT 'relation|' || relation.relname || '|' || relation.relkind::text AS definition
    FROM pg_catalog.pg_class relation
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = $1
      AND relation.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND relation.relname <> 'tenant_provisioning_manifest'
    UNION ALL
    SELECT 'column|' || table_name || '|' || column_name || '|' ||
           ordinal_position::TEXT || '|' || data_type || '|' ||
           udt_schema || '.' || udt_name || '|' || is_nullable || '|' ||
           COALESCE(column_default, '')
    FROM information_schema.columns
    WHERE table_schema = $1
      AND table_name <> 'tenant_provisioning_manifest'
    UNION ALL
    SELECT 'index|' || tablename || '|' || indexname || '|' || indexdef
    FROM pg_catalog.pg_indexes
    WHERE schemaname = $1
      AND tablename <> 'tenant_provisioning_manifest'
    UNION ALL
    SELECT 'constraint|' || relation.relname || '|' || constraint_row.conname || '|' ||
           pg_catalog.pg_get_constraintdef(constraint_row.oid, TRUE)
    FROM pg_catalog.pg_constraint constraint_row
    JOIN pg_catalog.pg_class relation ON relation.oid = constraint_row.conrelid
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = $1
      AND relation.relname <> 'tenant_provisioning_manifest'
    UNION ALL
    SELECT 'trigger|' || relation.relname || '|' || trigger_row.tgname || '|' ||
           pg_catalog.pg_get_triggerdef(trigger_row.oid, TRUE)
    FROM pg_catalog.pg_trigger trigger_row
    JOIN pg_catalog.pg_class relation ON relation.oid = trigger_row.tgrelid
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = $1
      AND NOT trigger_row.tgisinternal
    UNION ALL
    SELECT 'function|' || procedure.proname || '|' ||
           pg_catalog.pg_get_function_identity_arguments(procedure.oid) || '|' ||
           pg_catalog.pg_get_functiondef(procedure.oid)
    FROM pg_catalog.pg_proc procedure
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = procedure.pronamespace
    WHERE namespace.nspname = $1
    UNION ALL
    SELECT 'enum|' || type_row.typname || '|' ||
           string_agg(enum_row.enumlabel, ',' ORDER BY enum_row.enumsortorder)
    FROM pg_catalog.pg_type type_row
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = type_row.typnamespace
    JOIN pg_catalog.pg_enum enum_row ON enum_row.enumtypid = type_row.oid
    WHERE namespace.nspname = $1
    GROUP BY type_row.typname
    UNION ALL
    SELECT 'sequence|' || relation.relname || '|' || sequence_row.seqtypid::regtype::TEXT || '|' ||
           sequence_row.seqstart::TEXT || '|' || sequence_row.seqincrement::TEXT || '|' ||
           sequence_row.seqmin::TEXT || '|' || sequence_row.seqmax::TEXT || '|' ||
           sequence_row.seqcache::TEXT || '|' || sequence_row.seqcycle::TEXT
    FROM pg_catalog.pg_sequence sequence_row
    JOIN pg_catalog.pg_class relation ON relation.oid = sequence_row.seqrelid
    JOIN pg_catalog.pg_namespace namespace ON namespace.oid = relation.relnamespace
    WHERE namespace.nspname = $1
  ) schema_objects
`;

const ensureTenantManifest = async (db, schemaName) => {
  assertTenantSchema(schemaName);
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(schemaName)}`);
  const tenantManifest = `${quoteIdentifier(schemaName)}.${quoteIdentifier('tenant_provisioning_manifest')}`;
  await db.query(`
    CREATE TABLE IF NOT EXISTS ${tenantManifest} (
      singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
      provisioner_version INTEGER NOT NULL,
      modules TEXT[] NOT NULL,
      schema_signature TEXT NOT NULL,
      tables_created INTEGER NOT NULL,
      structural_signature TEXT,
      table_count INTEGER,
      provisioned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(`
    ALTER TABLE ${tenantManifest}
      ADD COLUMN IF NOT EXISTS structural_signature TEXT,
      ADD COLUMN IF NOT EXISTS table_count INTEGER
  `);
};

const finalizeTenantManifest = async (db, business) => {
  await ensureTenantManifest(db, business.schema_name);
  const { rows: moduleRows } = await db.query(
    `SELECT modules
     FROM ${quoteIdentifier(business.schema_name)}.tenant_provisioning_manifest
     WHERE singleton = TRUE`
  );
  const manifestModules = moduleRows[0]?.modules || business.modules;
  const { rows: countRowsResult } = await db.query(
    `SELECT COUNT(*)::integer AS table_count
     FROM information_schema.tables
     WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
    [business.schema_name]
  );
  const tableCount = Number(countRowsResult[0]?.table_count || 0);
  const { rows: signatureRows } = await db.query(tenantSignatureSql, [business.schema_name]);
  const signature = signatureRows[0]?.signature;
  if (!signature) throw new Error('No se pudo calcular la firma estructural del esquema');

  const manifestRelation =
    `${quoteIdentifier(business.schema_name)}.${quoteIdentifier('tenant_provisioning_manifest')}`;
  const { rowCount } = await db.query(
    `UPDATE ${manifestRelation}
     SET provisioner_version = 3,
         modules = $1,
         schema_signature = $2,
         structural_signature = $2,
         tables_created = $3,
         table_count = $3,
         provisioned_at = COALESCE(provisioned_at, NOW())
     WHERE singleton = TRUE`,
    [manifestModules, signature, tableCount]
  );

  if (rowCount === 0) {
    await db.query(
      `INSERT INTO ${manifestRelation}
        (singleton, provisioner_version, modules, schema_signature,
         structural_signature, tables_created, table_count)
       VALUES (TRUE, 3, $1, $2, $2, $3, $3)
       ON CONFLICT (singleton) DO UPDATE SET
         provisioner_version = EXCLUDED.provisioner_version,
         modules = EXCLUDED.modules,
         schema_signature = EXCLUDED.schema_signature,
         structural_signature = EXCLUDED.structural_signature,
         tables_created = EXCLUDED.tables_created,
         table_count = EXCLUDED.table_count,
         provisioned_at = NOW()`,
      [manifestModules, signature, tableCount]
    );
  }

  return { tableCount, signature, modules: manifestModules };
};

const runCoreTenantMigrations = async (client, business) => {
  const schema = quoteIdentifier(business.schema_name);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${schema}.schema_migrations (
      id SERIAL PRIMARY KEY,
      version VARCHAR(50) NOT NULL UNIQUE,
      module VARCHAR(100) NOT NULL,
      description TEXT,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  const { rows: appliedRows } = await client.query(
    `SELECT version FROM ${schema}.schema_migrations WHERE module = 'core'`
  );
  const applied = new Set(appliedRows.map(row => row.version));
  const activeModules = getProvisionerModules(business.modules);
  const files = (await readdir(coreTenantMigrationsDirectory))
    .filter(file => file.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const requiredModules = coreMigrationRequirements.get(file);
    if (requiredModules && !requiredModules.some(module => activeModules.has(module))) {
      logger.info({ file, schemaName: business.schema_name }, 'Skipping core migration for inactive module');
      continue;
    }

    const version = `core_${file.replace('.sql', '')}`;
    if (applied.has(version)) {
      logger.debug(`Saltando migración ya aplicada: ${file}`);
      continue;
    }

    const sql = replaceTenantSchema(
      await readFile(path.join(coreTenantMigrationsDirectory, file), 'utf8'),
      business.schema_name
    );
    await client.query('SAVEPOINT tenant_migration_file');
    try {
      await client.query(sql);
      await client.query(
        `INSERT INTO ${schema}.schema_migrations (version, module, description)
         VALUES ($1, 'core', $2)
         ON CONFLICT (version) DO NOTHING`,
        [version, file]
      );
      await client.query('RELEASE SAVEPOINT tenant_migration_file');
      logger.info(`Migración completada: ${file}`);
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT tenant_migration_file');
      await client.query('RELEASE SAVEPOINT tenant_migration_file');
      throw error;
    }
  }
};

const runTenantMigrations = async (client, business) => {
  await runCoreTenantMigrations(client, business);
  for (const moduleName of new Set(business.modules)) {
    if (moduleName !== 'core') {
      await migrateTenantModule(client, business.schema_name, moduleName);
    }
  }
};

const callStructureProvisioner = async (client, business) => {
  await client.query("SET LOCAL idon.migration_reconcile = 'on'");
  const { rows } = await client.query(
    `SELECT success, message
     FROM public.provision_business_tenant_structure($1, $2, $3)`,
    [business.id, business.schema_name, business.modules]
  );
  if (!rows[0]?.success) {
    throw new Error(rows[0]?.message || 'El provisionador no pudo reconciliar la estructura');
  }
  return rows[0];
};

const callSeedProvisioner = async (client, business) => {
  const { rows } = await client.query(
    `SELECT success, message
     FROM public.provision_business_tenant_seed($1, $2, $3)`,
    [business.id, business.schema_name, business.creatorUserId]
  );
  if (!rows[0]?.success) {
    throw new Error(rows[0]?.message || 'El provisionador no pudo crear los datos base');
  }
  return rows[0];
};

const withTransaction = async (client, operation) => {
  await client.query('BEGIN');
  try {
    const result = await operation();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
};

const difference = (after, before) => {
  const beforeSet = new Set(before);
  return after.filter(item => !beforeSet.has(item));
};

const simulateMigration = async business => {
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [business.id]);

    const beforeObjects = await getSchemaObjects(client, business.schema_name);
    const beforeSeeds = await getSeedSnapshot(
      client, business, new Set(beforeObjects.tables)
    );
    const manifestPresent = beforeObjects.tables.includes('tenant_provisioning_manifest');

    await ensureTenantManifest(client, business.schema_name);
    await callStructureProvisioner(client, business);
    await runTenantMigrations(client, business);
    await callSeedProvisioner(client, business);
    const manifest = await finalizeTenantManifest(client, business);

    const afterObjects = await getSchemaObjects(client, business.schema_name);
    const afterSeeds = await getSeedSnapshot(
      client, business, new Set(afterObjects.tables)
    );
    const seedMap = new Map(afterSeeds.map(seed => [seed.key, seed]));
    const missingSeedRows = beforeSeeds.flatMap(seed => {
      const after = seedMap.get(seed.key);
      const missingBefore = Math.max(0, seed.expected - seed.actual);
      const added = Math.max(0, (after?.actual || 0) - seed.actual);
      return missingBefore > 0
        ? [{
            key: seed.key,
            missingBefore,
            added,
            remaining: Math.max(0, seed.expected - (after?.actual || 0)),
          }]
        : [];
    });

    const plan = {
      business: {
        id: business.id,
        name: business.name,
        slug: business.slug,
        schemaName: business.schema_name,
      },
      modules: business.modules,
      features: business.features,
      manifestPresent,
      missingTables: difference(afterObjects.tables, beforeObjects.tables),
      missingColumns: difference(afterObjects.columns, beforeObjects.columns),
      missingConstraints: difference(afterObjects.constraints, beforeObjects.constraints),
      missingIndexes: difference(afterObjects.indexes, beforeObjects.indexes),
      missingSeedRows,
      tableCountBefore: beforeObjects.tables.length,
      tableCountAfter: afterObjects.tables.length,
      manifest: {
        tableCount: manifest.tableCount,
        provisionerVersion: 3,
        modules: manifest.modules,
        structuralSignature: manifest.signature,
      },
      warnings: [
        'La reconciliación es aditiva: conserva tablas y datos preexistentes, incluidos los de módulos no activos.',
        'Los índices se crean con CREATE INDEX IF NOT EXISTS dentro de fases transaccionales.',
      ],
    };

    await client.query('ROLLBACK');
    return plan;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

const validatePlanModules = (requestedModules, business) =>
  validateModuleSelection(requestedModules, business.modules);

export const analyzeBusiness = async (businessId, requestedModules) => {
  const business = await loadBusinessContext({ query }, businessId);
  validatePlanModules(requestedModules, business);
  return simulateMigration(business);
};

export const planMigration = async (businessId, requestedModules) => {
  await ensureMigrationInfrastructure();
  const analysis = await analyzeBusiness(businessId, requestedModules);
  return {
    ...analysis,
    phases: [
      { id: 'analyzing', label: 'Analizando estado actual' },
      { id: 'manifest', label: 'Creando manifiesto' },
      { id: 'structure', label: 'Creando estructura y tablas de módulos' },
      { id: 'tenant_migrations', label: 'Aplicando migraciones tenant' },
      { id: 'seed', label: 'Creando datos base' },
      { id: 'validation', label: 'Validando' },
      { id: 'completed', label: 'Completado' },
    ],
    sqlPlan: [
      'CREATE TABLE/ALTER TABLE aditivo para el manifiesto tenant.',
      'SELECT public.provision_business_tenant_structure($business_id, $schema_name, $modules).',
      'Aplicar migraciones versionadas de src/db/migrations/tenant.',
      'SELECT public.provision_business_tenant_seed($business_id, $schema_name, $creator_user_id).',
      'Actualizar y validar la firma estructural y el conteo del manifiesto.',
    ],
  };
};

const writeAuditLog = async (actorId, action, business, runId, details = {}) => {
  await query(
    `INSERT INTO public.audit_logs
      (actor_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, 'business_tenant_migration', $3, $4::jsonb)`,
    [actorId, action, business.id, JSON.stringify({
      runId,
      schemaName: business.schema_name,
      ...details,
    })]
  );
};

const updateRun = async (runId, update) => {
  await query(
    `UPDATE public.migration_runs
     SET status = COALESCE($1, status),
         summary = COALESCE($2::jsonb, summary),
         errors = COALESCE($3::jsonb, errors),
         warnings = COALESCE($4::jsonb, warnings),
         completed_at = COALESCE($5, completed_at),
         duration_ms = COALESCE($6, duration_ms)
     WHERE id = $7`,
    [
      update.status || null,
      update.summary ? JSON.stringify(update.summary) : null,
      update.errors ? JSON.stringify(update.errors) : null,
      update.warnings ? JSON.stringify(update.warnings) : null,
      update.completedAt || null,
      update.durationMs ?? null,
      runId,
    ]
  );
};

const saveProgress = async (runId, progress, summary) => {
  const nextSummary = { ...summary, progress };
  await updateRun(runId, { summary: nextSummary });
  return nextSummary;
};

export const executeMigration = async (
  businessId,
  requestedModules,
  { actorId, dryRun = false, force = false } = {}
) => {
  await ensureMigrationInfrastructure();
  const business = await loadBusinessContext({ query }, businessId);
  validatePlanModules(requestedModules, business);

  if (dryRun) return planMigration(businessId, business.modules);
  if (typeof actorId !== 'string' || !businessIdPattern.test(actorId)) {
    throw new MigrationError('No se pudo identificar al administrador ejecutor', 401);
  }

  const lockClient = await getClient();
  let lockAcquired = false;
  let runId;
  let startedAt;
  let completedPhases = 0;
  let summary = {
    phase: 'analyzing',
    progress: {
      phase: 'analyzing',
      message: 'Analizando el estado del tenant',
      events: [],
    },
  };
  const warnings = [
    'La reconciliación es aditiva; no elimina tablas, columnas, constraints, índices ni datos.',
    'Las tablas preexistentes de módulos no activos se conservan.',
  ];

  try {
    await lockClient.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [business.id]);
    lockAcquired = true;
    const { rows } = await query(
      `INSERT INTO public.migration_runs
        (business_id, schema_name, status, modules, summary, warnings, executed_by)
       VALUES ($1, $2, 'running', $3, $4::jsonb, $5::jsonb, $6)
       RETURNING id, started_at`,
      [
        business.id,
        business.schema_name,
        business.modules,
        JSON.stringify(summary),
        JSON.stringify(warnings),
        actorId,
      ]
    );
    runId = rows[0].id;
    startedAt = new Date(rows[0].started_at).getTime();
    await writeAuditLog(actorId, 'tenant_migration_started', business, runId, {
      modules: business.modules,
      force: Boolean(force),
    });

    const executePhase = async (phase, message, operation) => {
      const events = [
        ...(summary.progress?.events || []),
        { phase, message, at: new Date().toISOString() },
      ];
      summary = await saveProgress(
        runId,
        { phase, message, events },
        { ...summary, phase }
      );
      await withTransaction(lockClient, async () => operation(lockClient));
      completedPhases += 1;
    };

    const before = await getSchemaObjects(lockClient, business.schema_name);
    summary = await saveProgress(
      runId,
      {
        phase: 'manifest',
        message: 'Preparando el manifiesto del tenant',
        events: [
          ...summary.progress.events,
          { phase: 'analyzing', message: 'Estado del tenant analizado', at: new Date().toISOString() },
          { phase: 'manifest', message: 'Preparando el manifiesto del tenant', at: new Date().toISOString() },
        ],
      },
      { ...summary, phase: 'manifest', tableCountBefore: before.tables.length }
    );

    await executePhase('manifest', 'Creando/actualizando la estructura del manifiesto', client =>
      ensureTenantManifest(client, business.schema_name)
    );
    await executePhase('structure', 'Reconciliando tablas y objetos del provisionador', client =>
      callStructureProvisioner(client, business)
    );
    await executePhase('tenant_migrations', 'Aplicando migraciones versionadas del tenant', client =>
      runTenantMigrations(client, business)
    );
    await executePhase('seed', 'Insertando datos base que no existan', async client => {
      await callSeedProvisioner(client, business);
    });

    let validation;
    await executePhase('validation', 'Calculando firma y validando manifiesto', async client => {
      const manifest = await finalizeTenantManifest(client, business);
      const objects = await getSchemaObjects(client, business.schema_name);
      const seeds = await getSeedSnapshot(client, business, new Set(objects.tables));
      const missingSeeds = seeds
        .filter(seed => seed.actual < seed.expected)
        .map(seed => ({
          key: seed.key,
          expected: seed.expected,
          actual: seed.actual,
          missing: seed.expected - seed.actual,
        }));
      if (missingSeeds.length) {
        throw new Error(`Faltan datos base requeridos: ${missingSeeds.map(row => row.key).join(', ')}`);
      }
      if (!objects.tables.includes('schema_migrations')) {
        throw new Error('No se creó schema_migrations en el esquema tenant');
      }
      validation = {
        tableCount: objects.tables.length,
        modules: business.modules,
        manifest,
        seedRows: seeds,
      };
    });

    const finishedAt = Date.now();
    const finalEvents = [
      ...summary.progress.events,
      { phase: 'completed', message: 'Migración completada', at: new Date().toISOString() },
    ];
    summary = {
      ...summary,
      ...validation,
      phase: 'completed',
      progress: { phase: 'completed', message: 'Migración completada', events: finalEvents },
      completedPhases,
    };
    await updateRun(runId, {
      status: 'completed',
      summary,
      warnings,
      completedAt: new Date(finishedAt).toISOString(),
      durationMs: finishedAt - startedAt,
    });
    await writeAuditLog(actorId, 'tenant_migration_completed', business, runId, {
      tableCount: validation.tableCount,
      modules: business.modules,
    });

    return { runId, status: 'completed', summary, warnings };
  } catch (error) {
    if (runId) {
      const finishedAt = Date.now();
      const status = completedPhases === 0 ? 'rolled_back' : 'failed';
      const progress = {
        ...(summary.progress || {}),
        phase: 'failed',
        message: error.message,
        events: [
          ...(summary.progress?.events || []),
          { phase: 'failed', message: error.message, at: new Date().toISOString() },
        ],
      };
      summary = { ...summary, phase: 'failed', progress };
      await updateRun(runId, {
        status,
        summary,
        errors: [{ message: error.message }],
        warnings,
        completedAt: new Date(finishedAt).toISOString(),
        durationMs: startedAt ? finishedAt - startedAt : null,
      });
      await writeAuditLog(actorId, 'tenant_migration_failed', business, runId, {
        error: error.message,
        completedPhases,
      });
    }
    logger.error({ error, businessId, runId }, '[MIGRATION] Error reconciliando tenant');
    throw error;
  } finally {
    if (lockAcquired) {
      await lockClient.query(
        'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
        [business.id]
      ).catch(error => {
        logger.error({ error, businessId }, '[MIGRATION] No se pudo liberar el advisory lock');
      });
    }
    lockClient.release();
  }
};

export const getMigrationStatus = async businessId => {
  await ensureMigrationInfrastructure();
  const business = await loadBusinessContext({ query }, businessId);
  const objects = await getSchemaObjects({ query }, business.schema_name);
  const tableCount = objects.tables.length;
  const manifestPresent = objects.tables.includes('tenant_provisioning_manifest');
  let manifest = null;
  let manifestValid = false;

  if (manifestPresent) {
    const { rows } = await query(
      `SELECT to_jsonb(manifest) AS data
       FROM ${quoteIdentifier(business.schema_name)}.tenant_provisioning_manifest manifest
       WHERE singleton = TRUE`
    );
    manifest = rows[0]?.data || null;
    if (manifest) {
      const signature = (await query(tenantSignatureSql, [business.schema_name])).rows[0]?.signature;
      const storedSignature = manifest.structural_signature || manifest.schema_signature;
      manifestValid = Boolean(
        signature &&
        storedSignature === signature &&
        Number(manifest.table_count ?? manifest.tables_created) === tableCount &&
        business.modules.every(module => (manifest.modules || []).includes(module))
      );
    }
  }

  const { rows: runRows } = await query(
    `SELECT id, status, modules, started_at, completed_at, duration_ms,
            summary, errors, warnings
     FROM public.migration_runs
     WHERE business_id = $1
     ORDER BY started_at DESC
     LIMIT 1`,
    [businessId]
  );
  const latestRun = runRows[0] || null;
  const status = latestRun?.status ||
    (manifestValid ? 'completed' : manifestPresent ? 'failed' : 'pending');

  return {
    businessId,
    businessName: business.name,
    schemaName: business.schema_name,
    status,
    manifestPresent,
    manifestValid,
    tableCount,
    missingTables: manifestPresent ? [] : ['tenant_provisioning_manifest'],
    modules: business.modules,
    latestRun,
  };
};
