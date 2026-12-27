# Pruebas HTTP en desarrollo

## Alcance

Target previsto: `idon-control-dev`, proyecto `rough-dream-84402529`, branch `br-steep-snow-bde2aul4`. Se comprobó que el `DATABASE_URL` local apunta al endpoint de ese branch. Para el probe se importó `app.js` y se abrió un listener temporal en `127.0.0.1:4000`; no se ejecutó `src/index.js`, porque ese arranque aplica el conjunto de migraciones de control plane.

El `.env` local está ignorado por Git y tiene los IDs de desarrollo, `NEON_API_BASE_URL` y una `NEON_API_KEY` configurada. Se validó únicamente que existe y que el target coincide; no se solicitó ni imprimió el valor. La frontend env no contiene la clave.

## Resultados

| Ruta | Request probado | Resultado |
|---|---|---|
| `GET /api/admin/backups` | Sin token, API key configurada | **401**, `Authorization token required`; bloqueado antes de Neon |
| `GET /api/admin/backups` | Sesión panel `super_admin` | **200**; la UI recibió 1 snapshot y, en la observación más reciente, 11 operaciones recientes |
| `GET /api/admin/backup-config` | Sesión panel `super_admin` | **200**; la UI recibió el aviso de schedule no soportado por el plan Free |
| `POST /api/admin/backups` | No enviado | **No probado por HTTP**. No se envió porque el único cupo de snapshot manual está ocupado y conservar el snapshot es la decisión vigente |
| `POST /api/admin/backups/:snapshotId/restore` | `snap-lingering-surf-bdiaj690` | **No enviado**. El navegador interrumpió la apertura del modal antes de confirmar; no se creó una rama |
| `POST /api/admin/backups/restore-timestamp` | Timestamp dentro de PITR | **No enviado**; no se creó una rama |
| `PUT /api/admin/backup-config` | Sesión panel `super_admin` | **No enviado por HTTP**; no se guardó ni cambió preferencia |

Los dos GET con sesión real confirman que el `super_admin` pasó el control de rol. No se probó un usuario autenticado no-super-admin; esa verificación 403 sigue pendiente. La petición anónima 401 queda bloqueada antes de la ruta.

No se ejecutaron POST de creación/restauración ni PUT. La verificación de solo lectura posterior en Neon confirmó que sigue existiendo únicamente `snap-lingering-surf-bdiaj690` y que no se crearon ramas nuevas; la única rama listada pertenece al proyecto de desarrollo `rough-dream-84402529` y tiene ID `br-steep-snow-bde2aul4`.

Durante el inicio de sesión, la solicitud ajena a backups `GET /api/business-status/navigation` respondió 500 con `Authenticated business access required` porque esa cuenta no tenía negocio asociado. No impidió abrir `/admin/backups`, pero requiere diagnóstico separado; no se modificó esa ruta por estar fuera de alcance.

## Errores de Neon

La suite unitaria del servicio (6/6, según la validación previa) verifica la traducción de 401/403/404/429 y la redacción de credenciales en mensajes de error. Son pruebas del servicio, no respuestas HTTP reales de esos errores. No se simularon errores en el servidor local ni se hicieron solicitudes a Neon con credenciales inválidas.

Las operaciones directas anteriores de desarrollo no sustituyen las pruebas de los endpoints IDON: el snapshot `snap-lingering-surf-bdiaj690` fue creado/listado con la conexión autorizada de Neon, y la auditoría de desarrollo lo identifica como ejecución MCP directa.

## Para completar

Probar `PUT` y las dos restauraciones con `super_admin`, más un request con un usuario autenticado no-super-admin. No enviar la creación manual mientras se conserve el snapshot que ocupa el único cupo Free. No eliminar snapshots ni ramas de recuperación sin autorización explícita.
