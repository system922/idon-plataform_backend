# Verificación y diseño — Feature flag por negocio para migración shadow/canary

**Fecha:** 2026-12-22 00:03 (-05:00)  
**Autor:** Arquitectura de software senior multi-tenant (Copilot SDK in VS Code)  
**Modo:** Diseño; no se ejecutaron migraciones, DDL, DML ni escrituras.

## 1. Decisión de ubicación

Se recomienda una tabla `public.migration_state` como fuente de verdad operativa, con una fila por negocio.

No se recomienda como única decisión:

- `public.businesses.data_source`: es compacto, pero mezcla routing operacional con datos maestros y dificulta historial, timestamps y motivos;
- `business_modules`: describe módulos activos/capacidades y no debe controlar el origen físico de datos.

Una columna desnormalizada puede existir como caché de lectura/consulta, pero no debe ser autoritativa.

Modelo recomendado:

- `public.migration_state`: estado actual y schemas autorizados;
- `public.migration_state_history`: historial append-only;
- `public.businesses.schema_name`: schema legacy/canonical actual mientras no se migre el modelo;
- configuración/tabla de mapeo: schema tenant destino cuando difiera de `businesses.schema_name`.

Verificación del backend actual:

- `src/utils/tenantHelper.js` resuelve `businesses.schema_name` y valida membresía.
- Por ello no basta agregar el flag: el middleware de routing debe resolver el estado y derivar el schema efectivo.
- `resolveTenantContext` debe evolucionar o consumirse detrás de `resolveDataSource`; no debe seguir usando el schema legacy de forma independiente.

## 2. Estados y transiciones

| Estado | Lectura | Escritura |
|---|---|---|
| `legacy` | legacy | legacy |
| `shadow` | legacy canónica | legacy + tenant |
| `tenant` | tenant | tenant |
| `rollback` | legacy | legacy |

Transiciones permitidas:

- `legacy -> shadow`;
- `shadow -> tenant`;
- `shadow -> legacy`;
- `tenant -> rollback`;
- `rollback -> legacy`;
- `rollback -> tenant` sólo con reconciliación aprobada;
- `tenant -> shadow` excepcionalmente por aprobación.

Transiciones prohibidas:

- `legacy -> tenant` sin gates;
- `rollback -> tenant` con divergencias críticas abiertas;
- cambios desde identidad no admin;
- tenant destino no manifestado/verificado.

`rollback` puede ser transitorio. El estado de operación normal posterior puede ser `legacy`, conservando `rollback_at`.

## 3. Esquema SQL propuesto

```sql
CREATE TABLE IF NOT EXISTS public.migration_state (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id),
  state text NOT NULL,
  legacy_schema text,
  tenant_schema text,
  started_at timestamptz,
  shadow_started_at timestamptz,
  tenant_started_at timestamptz,
  completed_at timestamptz,
  rollback_at timestamptz,
  changed_by uuid,
  reason text,
  target_version text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT migration_state_state_check
    CHECK (state IN ('legacy','shadow','tenant','rollback')),
  CONSTRAINT migration_state_schemas_present_check
    CHECK (legacy_schema IS NOT NULL OR tenant_schema IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS migration_state_state_updated_idx
  ON public.migration_state (state, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.migration_state_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id uuid NOT NULL REFERENCES public.businesses(id),
  from_state text,
  to_state text NOT NULL,
  reason text,
  changed_by uuid,
  started_at timestamptz,
  completed_at timestamptz,
  rollback_at timestamptz,
  target_version text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS migration_state_history_business_created_idx
  ON public.migration_state_history (business_id, created_at DESC);
```

No usar el constraint regex de ejemplo como única validación de schema. Debe existir allowlist por `business_id`, manifestación de destino y validación de nombre seguro.

## 4. Resolución en backend

Orden recomendado:

1. autenticación;
2. resolver `business_id` autorizado;
3. `resolveDataSource`;
4. resolver membresía/usuarios;
5. adjuntar schema efectivo.

`resolveDataSource` pseudocódigo:

```js
export async function resolveDataSource(req, res, next) {
  const businessId = req.user?.businessId;
  if (!businessId) return res.sendStatus(403);

  const state = await migrationStateResolver.resolve(businessId);
  if (!state) return res.status(503).json({ code: 'MIGRATION_STATE_MISSING' });

  req.dataSource = {
    businessId,
    state: state.state,
    legacySchema: state.legacySchema,
    tenantSchema: state.tenantSchema,
    targetVersion: state.targetVersion
  };

  next();
}
```

Validaciones:

- membership activo;
- `business_id` no proviene de header;
- schemas existen y pertenecen a allowlist;
- tenant manifest/version coincide si `shadow/tenant`;
- legacy schema coincide con registro autorizado.

Compatibilidad con `tenantHelper.js`:

- `resolveTenantContext` debe recibir/confirmar `req.dataSource`;
- no debe volver a seleccionar `businesses.schema_name` como tenant efectivo;
- para `tenant/rollback`/legacy el schema efectivo debe quedar en `req.schemaName/req.schema`;
- el fallback de empleado por schema legacy debe seguir restringido a miembros y no permitir cliente headers.

Contexto recomendado:

```js
req.dataSource = {
  state,
  legacySchema,
  tenantSchema,
  readSchema,
  writeSchemas
};

req.schemaName = readSchema;
req.schema = readSchema;
```

## 5. Uso en queries

### Legacy

- lectura/escritura: `legacySchema`.

### Shadow

- lectura: legacy;
- escritura: legacy y tenant;
- respuesta: legacy;
- comparadores: tenant/legacy.

No existe atomicidad garantizada entre schemas. Estrategia:

1. persistir legacy;
2. persistir tenant con idempotency key;
3. registrar resultado;
4. para crítico, fail-closed o compensación;
5. para no crítico, cola de replay.

No presentar éxito si legacy falló. No escribir tenant primero.

### Tenant

- lectura/escritura: tenant;
- legacy congelado/read-only o bloqueado por aplicaciones;
- no borrar legacy durante ventana de rollback.

### Rollback

- lectura/escritura: legacy;
- reconciliar escrituras tenant antes de declarar éxito.

## 6. Caché

Redis preferido. TTL inicial recomendado: 15–30 segundos.

Clave:

`migration:data-source:{businessId}`

Payload mínimo:

- `state`;
- `legacy_schema`;
- `tenant_schema`;
- `target_version`;
- `updated_at`.

Reglas:

- invalidación inmediata al cambiar estado;
- admin debe esperar propagación para cutover crítico;
- negar fallback inseguro ante Redis fallido;
- TTL corto y no cachear por schema sin business id;
- stale cache debe detectarse con versión/etag.

## 7. Frontend

El frontend no necesita schemas ni rutas internas.

Exponer en `/api/session` o `/api/business` un estado seguro:

```json
{
  "migration": {
    "state": "shadow",
    "banner": "Migración en progreso",
    "readOnlyLegacy": false
  }
}
```

No exponer tenant/legacy schema names ni detalles de divergencia.

UI:

- banner no bloqueante en shadow;
- banner/aviso en rollback;
- tenant sin banner salvo comunicación requerida;
- refrescar sesión tras cambio de estado.

## 8. Shadow: doble escritura y comparación

Para escrituras:

- legacy canónico;
- tenant por adapter idempotente;
- mapping origen/destino;
- correlation id/run id;
- hash/origen.

Comparaciones:

- conteos por tabla;
- sumas de total/pagos/stock;
- hashes normalizados;
- muestreo de filas;
- orphan/duplicado;
- reconciliación por claves naturales.

Divergencias sugeridas:

```sql
CREATE TABLE IF NOT EXISTS public.migration_divergences (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id uuid NOT NULL,
  run_id uuid NOT NULL,
  domain text NOT NULL,
  table_name text NOT NULL,
  source_pk text,
  divergence_type text NOT NULL,
  legacy_value jsonb,
  tenant_value jsonb,
  severity text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  detected_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS migration_divergences_open_idx
  ON public.migration_divergences
  (business_id, status, severity, detected_at DESC);
```

Criterios de paso a tenant:

- cero divergencias críticas;
- conteos/sumas dentro de tolerancia;
- shadow estable mínimo;
- rollback probado;
- reconciliación aprobada;
- congelamiento/cutover definido.

## 9. Tenant y rollback

Tenant:

- sólo tenant para lectura/escritura;
- legacy retenido read-only;
- monitoreo post-cutover;
- borrado legacy sólo tras retención, rollback expirado y aprobación.

Rollback:

1. cambiar a `rollback`;
2. invalidar caché;
3. detener escrituras tenant;
4. leer legacy;
5. reconciliar tenant→legacy por run/correlation;
6. resolver conflictos;
7. volver a `legacy` o mantener `rollback`.

Escrituras tenant post-cutover requieren outbox/mapping. Si no pueden aplicarse de forma segura, no declarar éxito. Operaciones fiscales/financieras requieren aprobación y procedimiento manual.

## 10. Seguridad y auditoría

Sólo:

- superadmin/platform admin autorizado;
- servicio técnico con permiso separado.

No permitir cambio desde UI normal de negocio.

Trigger propuesto:

```sql
CREATE OR REPLACE FUNCTION public.audit_migration_state_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO public.migration_state_history (
    business_id, from_state, to_state, reason,
    changed_by, target_version
  )
  VALUES (
    NEW.business_id,
    CASE WHEN TG_OP='UPDATE' THEN OLD.state ELSE NULL END,
    NEW.state,
    NEW.reason,
    NEW.changed_by,
    NEW.target_version
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS migration_state_audit_trg ON public.migration_state;

CREATE TRIGGER migration_state_audit_trg
AFTER INSERT OR UPDATE OF state, changed_by, reason, target_version
ON public.migration_state
FOR EACH ROW
EXECUTE FUNCTION public.audit_migration_state_change();
```

Auditar antes/después, actor, motivo, ticket y request/correlation id. Los logs no deben contener secretos.

## 11. Observabilidad

Métricas por negocio:

- estado;
- duración shadow;
- divergencias por severidad;
- shadow writes successes/failures;
- replay lag;
- rollbacks;
- latencia p95/p99;
- lock/wal.

Alertas:

- shadow supera umbral;
- divergencia crítica;
- fallos shadow;
- replay lag;
- stale cache;
- rollback.

Dashboard:

- estado por negocio;
- timeline;
- divergencias;
- run health;
- gates de cutover.

## 12. Consultas y índices

Lectura:

```sql
SELECT state, legacy_schema, tenant_schema, target_version
FROM public.migration_state
WHERE business_id=$1;
```

Cambio controlado:

```sql
UPDATE public.migration_state
SET state=$2,
    reason=$3,
    changed_by=$4,
    shadow_started_at=CASE
      WHEN $2='shadow' THEN COALESCE(shadow_started_at,clock_timestamp())
      ELSE shadow_started_at
    END,
    tenant_started_at=CASE
      WHEN $2='tenant' THEN COALESCE(tenant_started_at,clock_timestamp())
      ELSE tenant_started_at
    END,
    rollback_at=CASE
      WHEN $2='rollback' THEN clock_timestamp()
      ELSE rollback_at
    END,
    updated_at=clock_timestamp()
WHERE business_id=$1;
```

La transición debe validarse en trigger/procedure/aplicación.

## 13. Plan de implementación

1. Crear tablas/history y default legacy.
2. Integrar middleware después de auth y antes de tenant routing.
3. Invalidación/caché y observabilidad.
4. Piloto shadow con dual writes.
5. gates y rollback.
6. cutover tenant.
7. repetir por negocio.
8. retención y borrado aprobado de legacy.

## 14. Riesgos

| Riesgo | Mitigación |
|---|---|
| Fallo de uno de los writes | cola, idempotencia, política por criticidad |
| Caché desactualizado | TTL corto, invalidación y barrier |
| Divergencias | normalización y gates |
| Writes tenant perdidos | outbox/mapping/reconciliación |
| Cross-tenant | allowlist/membership |
| Cutover prematuro | criterios y aprobaciones |
| Legacy eliminado pronto | retención |

## 15. Checklist

- [ ] Crear migration_state/history.
- [ ] Integrar con resolveTenantContext.
- [ ] Allowlist schemas por business.
- [ ] Caché e invalidación.
- [ ] Exponer estado seguro frontend.
- [ ] Dual write shadow.
- [ ] Divergencias y gates.
- [ ] Reconciliación rollback.
- [ ] Auditoría.
- [ ] Métricas/alertas.
- [ ] Prueba cross-tenant/stale-cache.
- [ ] Runbook cutover.

## 16. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

