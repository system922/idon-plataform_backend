# Plan para crear `tenant_provisioning_manifest`

## Valores de destino

- Schema: `tenant_system_design`.
- `provisioner_version`: **3**, de la implementacion actual.
- `modules`: `ARRAY['accounting','core','crm','einvoicing','inventory','pos','reports']::TEXT[]` (orden ascendente, como `v_expected_modules`).
- `tables_created`: proyeccion **72**, contando las 44 tablas actuales, las 27 tablas funcionales ausentes y el propio manifiesto. Confirmar con el conteo real al cerrar la reconciliacion.
- `schema_signature`: **no disponible como valor final** hasta que la estructura objetivo se haya reconciliado y validado.

La firma de solo lectura del schema actual es `82ba8e08504a42b35a2de74a2f52e679` sobre 849 entradas de catalogo. Es una linea base del estado actual, no es la firma correcta para el schema reconciliado.

## DDL de referencia (no ejecutado)

Esta definicion replica la tabla del provisionador:

```sql
CREATE TABLE tenant_system_design.tenant_provisioning_manifest (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  provisioner_version INTEGER NOT NULL,
  modules TEXT[] NOT NULL,
  schema_signature TEXT NOT NULL,
  tables_created INTEGER NOT NULL,
  provisioned_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

## Calculo de firma

Despues de aplicar y validar la estructura objetivo, calcular la firma con el mismo algoritmo de `v_signature_sql` en `provision_business_tenant.sql`. La firma excluye los objetos del manifiesto, pero incluye relaciones, columnas, indices, constraints, triggers, funciones, enums y definiciones de secuencias. Este es el patron SQL de solo lectura:

```sql
WITH schema_objects AS (
  SELECT 'relation|' || c.relname || '|' || c.relkind::text AS definition
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'tenant_system_design'
    AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
    AND c.relname <> 'tenant_provisioning_manifest'
  UNION ALL
  SELECT 'column|' || table_name || '|' || column_name || '|' ||
         ordinal_position::TEXT || '|' || data_type || '|' ||
         udt_schema || '.' || udt_name || '|' || is_nullable || '|' ||
         COALESCE(column_default, '')
  FROM information_schema.columns
  WHERE table_schema = 'tenant_system_design'
    AND table_name <> 'tenant_provisioning_manifest'
  UNION ALL
  SELECT 'index|' || tablename || '|' || indexname || '|' || indexdef
  FROM pg_catalog.pg_indexes
  WHERE schemaname = 'tenant_system_design'
    AND tablename <> 'tenant_provisioning_manifest'
  UNION ALL
  SELECT 'constraint|' || rel.relname || '|' || con.conname || '|' ||
         pg_catalog.pg_get_constraintdef(con.oid, TRUE)
  FROM pg_catalog.pg_constraint con
  JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = rel.relnamespace
  WHERE n.nspname = 'tenant_system_design'
    AND rel.relname <> 'tenant_provisioning_manifest'
  UNION ALL
  SELECT 'trigger|' || rel.relname || '|' || tg.tgname || '|' ||
         pg_catalog.pg_get_triggerdef(tg.oid, TRUE)
  FROM pg_catalog.pg_trigger tg
  JOIN pg_catalog.pg_class rel ON rel.oid = tg.tgrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = rel.relnamespace
  WHERE n.nspname = 'tenant_system_design'
    AND NOT tg.tgisinternal
  UNION ALL
  SELECT 'function|' || proc.proname || '|' ||
         pg_catalog.pg_get_function_identity_arguments(proc.oid) || '|' ||
         pg_catalog.pg_get_functiondef(proc.oid)
  FROM pg_catalog.pg_proc proc
  JOIN pg_catalog.pg_namespace n ON n.oid = proc.pronamespace
  WHERE n.nspname = 'tenant_system_design'
  UNION ALL
  SELECT 'enum|' || typ.typname || '|' ||
         string_agg(enum.enumlabel, ',' ORDER BY enum.enumsortorder)
  FROM pg_catalog.pg_type typ
  JOIN pg_catalog.pg_namespace n ON n.oid = typ.typnamespace
  JOIN pg_catalog.pg_enum enum ON enum.enumtypid = typ.oid
  WHERE n.nspname = 'tenant_system_design'
  GROUP BY typ.typname
  UNION ALL
  SELECT 'sequence|' || cls.relname || '|' || seq.seqtypid::regtype::TEXT || '|' ||
         seq.seqstart::TEXT || '|' || seq.seqincrement::TEXT || '|' ||
         seq.seqmin::TEXT || '|' || seq.seqmax::TEXT || '|' ||
         seq.seqcache::TEXT || '|' || seq.seqcycle::TEXT
  FROM pg_catalog.pg_sequence seq
  JOIN pg_catalog.pg_class cls ON cls.oid = seq.seqrelid
  JOIN pg_catalog.pg_namespace n ON n.oid = cls.relnamespace
  WHERE n.nspname = 'tenant_system_design'
)
SELECT md5(COALESCE(string_agg(definition, E'\n' ORDER BY definition), ''))
       AS structural_signature
FROM schema_objects;
```

Solo despues de comparar esa firma con la estructura esperada y aprobar el cambio, la insercion final tendria esta forma (el valor entre angulos es un placeholder, no ejecutar):

```sql
INSERT INTO tenant_system_design.tenant_provisioning_manifest
  (singleton, provisioner_version, modules, schema_signature, tables_created)
VALUES
  (TRUE, 3,
   ARRAY['accounting','core','crm','einvoicing','inventory','pos','reports']::TEXT[],
   '<FIRMA FINAL VALIDADA>',
   72);
```

## Bloqueo y criterio de seguridad

No ejecutar ahora el DDL ni la insercion. El guard del provisionador solo compara la firma actual contra la firma almacenada; **no** compara el schema contra el DDL esperado. Si se inserta la firma actual del schema incompleto, el wrapper puede declararlo idempotente y omitir la creacion de las 27 tablas faltantes. La firma solo es apta para el manifiesto despues de cerrar el diff contra el subset exacto de modulos y verificar el inventario. La funcion seed actualiza `tables_created` al final, pero tambien inserta datos y escribe en `public.business_users`; esa escritura requiere una ventana y autorizacion separadas.
