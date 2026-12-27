# Diseño — Feature flag por negocio para migración shadow/canary

**Fecha:** 2026-12-21 23:56 (-05:00)  
**Autor:** Arquitectura de software senior multi-tenant (Copilot SDK in VS Code)  
**Modo:** Diseño; no se ejecutaron migraciones, DDL, DML ni escrituras.

## 1. Objetivo

Diseñar un enrutamiento por negocio que permita:

- `legacy`: operar sobre la estructura actual;
- `shadow`: leer legacy y escribir en ambos sistemas para validar el nuevo tenant;
- `tenant`: operar sobre el tenant nuevo;
- `rollback`: volver a legacy tras incidentes.

El diseño debe ser reversible, observable y compatible con el control-plane actual.

## 2. Resumen de decisión

Se propone **tabla `public.migration_state` como fuente de verdad operativa**, no una columna `data_source` aislada en `public.businesses`.

Justificación:

- un feature flag simple puede seguir siendo una columna, pero estados operativos requieren timestamps, motivos, versiones y auditoría;
- el cambio de fuente debe ser separable de la identidad/registro del negocio;
- `public.businesses` puede seguir siendo control-plane y tenant routing;
- `migration_state` permite historial/estado actual sin mezclarlo con migración de datos;
- `business_modules` describe capacidades, no routing de datos.

Opcionalmente se puede agregar `public.businesses.data_source` sólo como caché desnormalizado no autoritativa, pero no se recomienda al inicio. Evita dos fuentes de verdad.

Modelo recomendado:

- `public.migration_state` = estado actual y auditoría operacional;
- `public.migration_state_history` = historial append-only;
- `public.businesses.schema_name` = tenant/legacy autorizado;
- el proveedor determina legacy schema y tenant schema por configuración/mapeo validado.

Estados:

| Estado | Lectura | Escritura | Propósito |
|---|---|---|---|
| `legacy` | legacy | legacy | Producción actual |
| `shadow` | legacy canónica | legacy + tenant, preferentemente async/compensado | Comparación |
| `tenant` | tenant | tenant | Post-cutover |
| `rollback` | legacy | legacy | Recuperación; legacy puede estar sólo lectura temporalmente |

## 3. Definiciones y supuestos

- `legacy` no es necesariamente un schema con prefijo `tenant_*`; puede ser el esquema/catálogo actual identificado por `businesses.schema_name`.
- El nuevo tenant tiene un schema de destino aprobado y existe en el catálogo.
- El backend debe tener un allowlist de schemas y no aceptar schema arbitrario de request.
- El feature flag no autoriza membresía ni aislamiento; la autorización sigue validando `business_id/user_id`.
- Si el tenant no está listo, el cambio a `shadow/tenant` se rechaza.
- En `shadow`, legacy permanece fuente de verdad para lecturas y respuestas.
- En `tenant`, legacy se conserva como respaldo temporal y no se borra.

## 4. Esquema propuesto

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
  CONSTRAINT migration_state_schemas_check
    CHECK (
      (legacy_schema IS NOT NULL OR tenant_schema IS NOT NULL)
      AND (legacy_schema IS NULL OR legacy_schema ~ '^tenant_[A-Za-z0-9_]{1,56}$')
      AND (tenant_schema IS NULL OR tenant_schema ~ '^tenant_[A-Za-z0-9_]{1,56}$')
    )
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

El nombre del legacy schema puede no cumplir `^tenant_*` si legacy es otro esquema. El constraint anterior debe ajustarse a allowlist/configuración, no a un supuesto universal.

## 5. Estados y transiciones

Transiciones permitidas:

- `legacy -> shadow`
- `shadow -> tenant`
- `shadow -> legacy`
- `tenant -> rollback`
- `rollback -> legacy`
- `rollback -> tenant` sólo después de validar reconciliación
- `tenant -> shadow` sólo excepcionalmente con aprobación

Transiciones prohibidas:

- `legacy -> tenant` sin al menos validación de preparación y/o canary acordado;
- `rollback -> tenant` con divergencias críticas no reconciliadas;
- cambios por usuario no autorizado.

`rollback` debe considerarse estado transitorio. Si legacy es canónico otra vez, el estado operativo final puede ser `legacy` y `rollback_at` conserva cuándo ocurrió.

## 6. Lectura del flag

Consulta propuesta:

```sql
SELECT ms.state, ms.legacy_schema, ms.tenant_schema,
       ms.target_version
FROM public.migration_state ms
WHERE ms.business_id = $1;
```

Si no existe fila:

- inicializar por defecto `legacy` al habilitar el feature;
- no permitir un fallback silencioso distinto de `legacy` en producción.

El backend debe validar:

- `business_id` pertenece al usuario autenticado;
- estado permitido;
- schema destination existe;
- schema match con allowlist/configuración;
- target tenant tiene manifiesto/versión esperada si shadow/tenant.

## 7. Middleware `resolveDataSource`

Diseño:

```js
export async function resolveDataSource(req, res, next) {
  const businessId = req.user?.businessId;
  if (!businessId) return res.sendStatus(403);

  const state = await migrationStateResolver.resolve(businessId);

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

Debe ejecutarse después de autenticación/autorización de negocio y antes de tenant routing.

Si el estado es `shadow/tenant`, `req.dataSource.tenantSchema` debe provenir de la tabla/configuración validada, no de header cliente.

Propagación:

- `req.dataSource` para controladores;
- `req.schemaName/req.schema` mantenidos por compatibilidad, pero derivados del estado;
- `req.legacySchemaName`, `req.tenantSchemaName`;
- correlation id/run id.

Evitar que el middleware use `x-db-name` de cliente para routing seguro.

## 8. Uso en queries

### Legacy

- leer/escribir sólo legacy.
- mantener identificadores/schema allowlisted.

### Shadow

- reads: legacy.
- writes: transacción de coordinación legacy + tenant.
- respuestas: legacy (canonical), no tenant.

Para doble escritura, no se debe asumir que dos commits pueden ser atomicos. Estrategia:

1. persistir legacy;
2. persistir tenant con idempotency key;
3. registrar resultado/lag;
4. si tenant falla: política `fail-open legacy + async retry` o `fail-closed` según criticidad.

Recomendación inicial:

- operaciones no críticas: legacy canónico + cola de reproceso;
- operaciones fiscales/POS/pagos/críticas: fail-closed o transacción compensada; no falsear éxito.

No se debe escribir tenant primero y responder éxito antes de confirmar legacy.

### Tenant

- reads/writes sólo tenant.
- legacy se mantiene inmutable/respaldo.

## 9. Caché

Opciones:

- Redis compartido preferido;
- in-memory sólo fallback o despliegue único.

Clave:

`migration:data-source:{businessId}`

Payload:

- state;
- schemas;
- target_version;
- etag/version;
- expires_at.

TTL corto: 15–60 segundos, configurable.

Reglas:

- invalidación inmediata en cambio admin;
- negativa cache corta para ausencia;
- revalidación y circuit breaker;
- si Redis falla, leer DB o fail closed según criticidad;
- no cachear estado por `schema_name` sin business id.

La consistencia final puede retrasarse TTL; para cutover crítico, el admin debe forzar invalidación global o wait-for-ack.

## 10. Frontend

El frontend no necesita conocer schemas ni rutas internas.

Puede recibir desde `/api/session` o `/api/business`:

```json
{
  "migration": {
    "state": "shadow",
    "banner": "Migración en progreso",
    "readOnlyLegacy": false
  }
}
```

No exponer:

- legacy/tenant schema names;
- IDs técnicos de migración;
- rutas internas;
- detalles de divergencia.

UI:

- banner no bloqueante en `shadow`;
- banner/aviso en `rollback`;
- `tenant` sin banner salvo comunicación del negocio;
- no ocultar acciones críticas por el feature flag.

Si el frontend usa rutas/cacheadas por negocio, debe refrescar sesión tras cambios de estado.

## 11. Modo shadow

### Escrituras

- legacy es fuente primaria/canónica;
- tenant recibe write a través de un adapter idempotente;
- mapear IDs legacy→tenant;
- registrar `correlation_id`, `migration_run`, source PK y hash.

### Comparación

Por cada dominio:

- conteos por tabla;
- sumas de totales/pagos/stock;
- hashes normalizados;
- muestreo de filas;
- reconciliación por claves naturales;
- orphan checks;
- diferencias de timestamps normalizadas.

No comparar timestamps sin política de timezone/redondeo.

### Divergencias

Tabla propuesta:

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
  ON public.migration_divergences (business_id, status, severity, detected_at DESC);
```

### Criterios de cutover

- cero divergencias críticas;
- conteos y sumas dentro de tolerancia aprobada;
- shadow mínimo y tendencia estable;
- rollback ensayado;
- usuarios críticos aprobados;
- no migraciones pendientes;
- punto de corte y congelación acordados.

## 12. Modo tenant

- read/write sólo tenant;
- legacy en sólo lectura o congelado;
- un delay de reversión puede mantener un periodo de observación;
- no borrar legacy hasta retención/rollback vencidos;
- toda escritura legacy fallida durante periodo de cutover debe quedar reconciliada o bloqueada.

## 13. Rollback

Acciones:

1. cambiar estado a `rollback` o `legacy`;
2. invalidar caché;
3. detener nuevos writes tenant;
4. leer legacy;
5. reconciliar escrituras tenant desde el punto de corte;
6. volver a legacy canónico;
7. auditar incidentes y motivo.

Si hubo escrituras tenant durante cutover:

- los cambios deben tener outbox/correlation id;
- replicar/aplicar tenant→legacy con mapping;
- si no es seguro, mantener tenant pendiente y legacy congelado;
- no declarar rollback exitoso con pérdidas desconocidas.

Para operaciones financieras/fiscales, la reconciliación debe ser manual/aprobada.

## 14. Auditoría y seguridad

Sólo:

- superadmin/platform admin aprobado;
- un servicio de migración con rol técnico separado;

No permitir cambio por usuario normal/owner de negocio.

Auditoría:

- append-only `public.migration_state_history`;
- o `public.audit_logs` tenant si el control-plane exige;
- quien cambió, qué estado, cuándo, razón, ticket, IP/sesión;
- old/new state.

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
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.state ELSE NULL END,
    NEW.state,
    NEW.reason,
    NEW.changed_by,
    NEW.target_version
  );
  RETURN NEW;
END;
$$;

CREATE TRIGGER migration_state_audit_trg
AFTER INSERT OR UPDATE OF state, changed_by, reason, target_version
ON public.migration_state
FOR EACH ROW
EXECUTE FUNCTION public.audit_migration_state_change();
```

Separación:

- validar membresía `business_users`;
- no derivar target schema de header;
- allowlist por business id;
- evitar que owner de otro negocio consulte el flag;
- logs sin datos sensibles.

## 15. Observabilidad

Métricas por negocio:

- `migration_state`;
- tiempo desde shadow_started;
- tiempo desde tenant_started;
- divergencias abiertas por severidad;
- writes shadow success/failure;
- replay lag;
- rollback count;
- p95/p99 por operación;
- WAL/locks durante migración;
- estado de caché.

Alertas:

- shadow > umbral (por ejemplo 7 días, configurable);
- divergencias críticas;
- shadow writes fallando;
- replay lag;
- rollback reciente;
- tenant no ready;
- estado desconocido/no fila.

Dashboard:

- lista por negocio y estado;
- filtros por fecha/versión;
- timeline del estado;
- divergencias;
- errores y runbooks;
- confirmación de cutover.

## 16. SQL propuesto adicional

### Lectura

```sql
SELECT state, legacy_schema, tenant_schema, target_version
FROM public.migration_state
WHERE business_id = $1;
```

### Cambio autorizado

```sql
UPDATE public.migration_state
SET state = $2,
    reason = $3,
    changed_by = $4,
    shadow_started_at = CASE
      WHEN $2 = 'shadow' THEN COALESCE(shadow_started_at, clock_timestamp())
      ELSE shadow_started_at
    END,
    tenant_started_at = CASE
      WHEN $2 = 'tenant' THEN COALESCE(tenant_started_at, clock_timestamp())
      ELSE tenant_started_at
    END,
    rollback_at = CASE
      WHEN $2 = 'rollback' THEN clock_timestamp()
      ELSE rollback_at
    END,
    updated_at = clock_timestamp()
WHERE business_id = $1;
```

Debe haber validación de transición en aplicación/trigger/función.

### Índices

```sql
CREATE INDEX IF NOT EXISTS migration_state_business_state_idx
  ON public.migration_state (business_id, state);

CREATE INDEX IF NOT EXISTS migration_divergences_business_status_idx
  ON public.migration_divergences (business_id, status, severity);
```

## 17. Plan de implementación

### Fase 1

- crear tablas/history;
- default legacy;
- middleware, caché, observabilidad;
- validación de schemas;
- no cambiar rutas de datos.

### Fase 2

- piloto shadow;
- doble escritura y divergencias;
- runbook y dashboard;
- probar rollback.

### Fase 3

- criterios de paridad;
- congelamiento breve;
- reconciliación;
- cutover tenant;
- periodo legacy readonly.

### Fase 4

- repetición por negocio;
- monitoreo;
- priorizar por riesgo.

### Fase 5

- retención aprobada;
- archivo legacy;
- solo entonces borrar/descartar.

## 18. Riesgos

| Riesgo | Mitigación |
|---|---|
| Un lado falla en shadow | cola/idempotencia, política por criticidad |
| Caché desactualizado | TTL corto, invalidación, barrier en cutover |
| Divergencias | normalización, tolerancias, bloqueos |
| Rollback pierde writes tenant | outbox, reconciliación, freeze |
| Misrouting/cross-tenant | allowlist, memberships, schema validado |
| Cutover demasiado rápido | gates y observación |
| Legacy eliminado pronto | retención y recuperación |

## 19. Checklist

- [ ] Crear `migration_state/history`.
- [ ] Validar transición server-side.
- [ ] Integrar middleware después de auth.
- [ ] Derivar schemas allowlisted.
- [ ] Agregar caché e invalidación.
- [ ] Exponer estado seguro al frontend.
- [ ] Implementar dual write shadow.
- [ ] Crear divergencias/validadores.
- [ ] Ensayar rollback tenant→legacy.
- [ ] Métricas y alertas.
- [ ] Auditoría y permisos.
- [ ] Prueba cross-tenant.
- [ ] Prueba stale-cache.
- [ ] Runbook cutover.

## 20. Confirmación

**No se modificó ningún archivo del proyecto ni se ejecutaron escrituras en base de datos.**

