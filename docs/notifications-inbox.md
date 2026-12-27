# Inbox de notificaciones

El inbox usa `/api/inbox` y no modifica el contrato de correo existente en
`/api/notifications`. Las notificaciones operativas se guardan en el esquema
tenant y su lectura es individual; los anuncios globales se guardan en
`public.system_announcements` y su lectura vive en el esquema tenant.

## Migración

Aplicar primero la migración del control plane y luego autorizar la migración
del inbox para todos los esquemas tenant:

```powershell
npm run migrate:control-plane
$env:ALLOW_INBOX_MIGRATION = "true"
node src\db\migrate.js tenant-inbox
```

La migración incluye empresas activas e inactivas y conserva la tabla legacy.
Las filas legacy sin `user_id` permanecen almacenadas, pero no se exponen porque
no es posible inferir de forma segura su audiencia.

## API autenticada

- `GET /api/inbox`: filtros `limit` (1–50), `category`, `isRead` y `cursor`.
- `GET /api/inbox/:source/:id`: detalle visible para el usuario y tenant activos.
- `PATCH /api/inbox/:source/:id/read`: lectura individual e idempotente.
- `PATCH /api/inbox/read-all`: marca solo las alertas elegibles del usuario activo.
- `GET /api/inbox/preferences` y `PATCH /api/inbox/preferences`: preferencias por tipo.
- `POST /api/internal/notifications`: creación idempotente, protegida por rol
  administrativo y encabezado `Idempotency-Key`.
- `POST /api/internal/system-announcements`: publicación idempotente de anuncios.

El backend obtiene el esquema tenant de la sesión/membresía validada. Los eventos
`inbox:notification` se emiten después de persistir y solo notifican que el
cliente debe volver a consultar la API.

## Seed local

`node src\db\seeds\inbox-dev.js` agrega ejemplos para las empresas llamadas
exactamente `PRUEBA FINAL` y `SYSTEM DESIGN`, además de un anuncio global. El
script exige una coincidencia única por nombre, que el inbox esté migrado y
rechaza `NODE_ENV=production`; también limita la ejecución a bases locales o
bases remotas cuyo nombre identifique `dev`, `test` o `local`.

La retención limpia notificaciones leídas después de 365 días. Las alertas no
leídas no se eliminan automáticamente.
