# Respaldos de Neon para IDON Control

## Alcance y diseño

`/admin/backups` administra snapshots de Neon para el único proyecto y la única rama configurados en el backend. El frontend nunca recibe `NEON_API_KEY`; el servicio `src/services/neonBackupService.js` es el único componente que llama a Neon y valida que las solicitudes permanezcan dentro del target configurado.

Las rutas de backups viven en `src/routes/admin/audit.js`, un router que ya está montado bajo `/api/admin`. Cada ruta de backup verifica de nuevo que el usuario siga activo y tenga el rol `super_admin`; las capas existentes de autenticación de administrador también se aplican.

## Endpoints de IDON

| Método y ruta | Función |
|---|---|
| `GET /api/admin/backups` | Snapshots del branch configurado y las 30 operaciones de auditoría más recientes |
| `POST /api/admin/backups` | Crea un snapshot manual; acepta `{ "name": "..." }` opcional |
| `POST /api/admin/backups/:snapshotId/restore` | Valida que el snapshot pertenezca al branch configurado y crea una rama independiente |
| `POST /api/admin/backups/restore-timestamp` | Crea un branch hijo desde un timestamp RFC 3339 dentro de la ventana PITR |
| `GET /api/admin/backup-config` | Lee preferencia local, plan y horario automático de Neon cuando está disponible |
| `PUT /api/admin/backup-config` | Actualiza horario Neon o guarda una preferencia local cuando el plan no lo permite |

Las escrituras de creación/restauración requieren confirmación explícita en la interfaz para restaurar y siempre guardan un registro antes de llamar a Neon. Si no se puede iniciar la auditoría, la operación externa no se ejecuta. Los errores 401/403/404/429 se traducen a mensajes claros. Los timeouts de escrituras advierten que se debe revisar la lista antes de reintentar.

## API de Neon utilizada

- `GET /projects/{project_id}`: detecta `owner.subscription_type` para conocer si el plan permite horarios.
- `POST /projects/{project_id}/branches/{branch_id}/snapshot?name=...`: snapshot manual de la rama.
- `GET /projects/{project_id}/snapshots`: lista de snapshots; la interfaz limita la lista a `source_branch_id` configurado.
- `GET /projects/{project_id}/branches`: listado paginado de ramas, disponible en el servicio.
- `GET|PUT /projects/{project_id}/branches/{branch_id}/backup_schedule`: consulta o cambia el horario. Un arreglo vacío desactiva el horario.
- `POST /projects/{project_id}/snapshots/{snapshot_id}/restore`: restauración sin `finalize_restore`; crea una rama separada y no mueve computes ni intercambia la rama fuente.
- `POST /projects/{project_id}/branches` con `parent_id` y `parent_timestamp`: recuperación PITR en un branch hijo.

Neon solo admite hora de ejecución UTC; el UI programa weekly en lunes y monthly en el día 1. Retención de snapshot programado: de 1 hora a 35 días. Los tamaños pueden no estar disponibles mientras Neon los calcula.

## Variables de entorno

Configurar en el servidor, nunca en el frontend ni en archivos versionados con secretos:

```text
NEON_API_KEY=<API key de Neon>
NEON_PROJECT_ID=<proyecto del entorno>
NEON_BRANCH_ID=<branch del entorno>
NEON_API_BASE_URL=https://console.neon.tech/api/v2
```

`NEON_API_KEY`, `NEON_PROJECT_ID` y `NEON_BRANCH_ID` son obligatorias para operaciones Neon. Al iniciar, el servicio valida su presencia y formato y solo emite los nombres faltantes; el proceso continúa y deshabilita las operaciones Neon si la configuración es incompleta. La URL debe ser HTTPS y usar `console.neon.tech`, para evitar enviar la API key a otro host.

Usar solo los IDs del entorno actual: desarrollo `rough-dream-84402529` / `br-steep-snow-bde2aul4`; producción `square-poetry-18090527` / `br-winter-forest-aifksap7`. El servidor no acepta IDs enviados por el cliente.

## Tablas y auditoría

La migración `src/db/migrations/control-plane/00034-neon-backups.sql` crea:

- `public.backup_runs`: acción, estado, snapshot/branch, duración, tamaño, error, actor y metadata de cada operación.
- `public.backup_config`: frecuencia, hora UTC, retención y estado por pareja de proyecto/branch.

El `CHECK` de `backup_runs.action` incluye `get_schedule` y `set_schedule` para auditar también las operaciones de configuración. `executed_by` y `updated_by` referencian `public.admin_users(id)`, no `public.users(id)`: las cuentas de administración de plataforma son independientes en este proyecto. La migración no modifica `public.modules`, `public.features` ni esquemas tenant.

## Plan, PITR y límites

Neon ofrece PITR con una ventana según el plan; snapshots manuales tienen límites por plan y almacenamiento facturable. Los horarios de snapshots requieren un plan compatible; si Neon no lo permite, IDON conserva la preferencia local y muestra un aviso sin afirmar que el horario quedó activo. PITR sigue siendo una función de Neon independiente del horario de snapshots.

Lectura de solo consulta realizada en `idon-control-dev` el 2026-12-22: plan `free_v3`, ventana de historial reportada de 21 600 segundos (6 horas) y horario automático vacío. El límite de snapshots manuales Free indicado por Neon es uno; la única plaza disponible se usó para el snapshot de prueba indicado abajo. No se intentó activar un horario Free ni se borró el snapshot.

## Restauración segura

La restauración de snapshot crea un branch nuevo con `finalize_restore: false`; la restauración PITR crea un branch hijo. La interfaz confirma el efecto y no ofrece swap, finalización ni borrado de snapshots. Verificar los datos de la rama restaurada antes de cualquier procedimiento separado de cambio de tráfico. La restauración real en producción y el swap requieren una autorización operativa independiente.

## Validación y estado de pruebas

- Pruebas unitarias del servicio: 6/6 pasaron (validación/redacción de errores HTTP, elegibilidad de plan, creación auditada, restore sin finalizar y rechazo de snapshot de otra rama).
- La migración `00034-neon-backups.sql` se aplicó directamente y solo en `rough-dream-84402529` / `br-steep-snow-bde2aul4`; se verificó la existencia de ambas tablas. No se ejecutó el migrador general.
- Neon confirmó que el snapshot manual `snap-lingering-surf-bdiaj690` (`idon-control-dev-backup-integration-test-20261222`) se creó y aparece en la lista del proyecto. La creación se hizo con la conexión autorizada de Neon, no mediante `POST /api/admin/backups`; la auditoría indica ese origen.
- El `.env` local está ignorado por Git y contiene los IDs de desarrollo, la URL base y una API key configurada; solo se comprobó su presencia, nunca se imprimió su valor. El frontend no tiene `NEON_API_KEY`.
- Con API key configurada: `GET /api/admin/backups` sin token devolvió 401; desde la sesión `super_admin`, `GET /api/admin/backups` y `GET /api/admin/backup-config` devolvieron 200. No se hicieron POST/PUT autenticados.
- La UI `/admin/backups` mostró el snapshot de prueba, historial de auditoría y aviso de plan Free. Los botones de creación fueron interrumpidos por actividad del usuario antes de completar la acción; tras reobservar seguía habiendo un snapshot y cinco operaciones. No se creó otro snapshot ni se ejecutó una restauración/configuración.
- Las seis pruebas unitarias del servicio pasan; `node --check` y `git diff --check` pasan en backend. `BackupsManager.jsx` pasó el parser JSX de Babel incluido con `react-scripts`. La validación visual de modal, creación, restauración y controles de configuración sigue pendiente.
- No se ejecutó ni se debe ejecutar una migración en producción sin autorización explícita.

## Despliegue a producción

Pendiente: cargar secretos e IDs de producción en el entorno de despliegue, confirmar la disponibilidad del plan y límites de snapshots, aplicar la migración solo tras autorización, probar endpoints con un `super_admin` y acordar un plan de restauración/swap. El backend ejecuta migraciones de control plane al iniciar; por ello, desplegar antes de autorizar/aplicar la migración produciría DDL en producción.

## Referencias oficiales

- [Neon API: snapshots](https://neon.com/docs/reference/api/snapshots)
- [Neon API: create branch](https://neon.com/docs/reference/api/branches/create-project-branch)
- [Neon Backup & Restore, schedules y restore no finalizado](https://neon.com/docs/guides/backup-restore)
