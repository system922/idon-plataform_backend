# Sesión autenticada con cookies

La sesión del frontend se autentica con cookies emitidas por el backend:

- `idon_access_token`: JWT de acceso, `HttpOnly`.
- `idon_refresh_token`: JWT de renovación, `HttpOnly`.
- Ambas usan `Path=/`, el `SameSite` configurado y expiración derivada del `exp` del JWT. En producción son `Secure`.
- Login, selección de negocio/sucursal/caja y refresh rotan cookies. Logout las revoca y limpia.
- `AUTH_COOKIE_DOMAIN` es opcional; si se configura, se aplica igual al emitir y limpiar las cookies.
- El frontend no persiste tokens, `business_id` o `schema_name`; `/api/auth/me` rehidrata el contexto desde los claims verificados.
- Las solicitudes normales no envían identificadores de negocio ni schema. Las pantallas owner que operan sobre otro negocio pueden enviar `X-Business-ID` junto con `X-Owner-Context: true`; el backend exige membresía activa de propietario y obtiene el schema desde la base de control. Nunca acepta un schema del cliente.

`activeBranchId`, `activeBranches` y `activeEmissionPointId` permanecen en `sessionStorage` para la interfaz y se limpian al cerrar sesión. No se escriben en cookies. El consentimiento, el registro QZ Tray y `printer_queue` permanecen en `localStorage`.

## SameSite y CSRF

`AUTH_COOKIE_SAME_SITE` acepta `lax`, `strict` o `none`. El valor predeterminado es `lax` en desarrollo y `none` en producción; `none` siempre fuerza `Secure`. Use `lax` cuando frontend y API sean same-site. Para frontend/API cross-site, configure `none`, TLS y una allowlist exacta en `CORS_ORIGIN` (nunca `*`).

Con `SameSite=None`, toda solicitud mutante debe incluir `X-IDON-Request: 1`, incluso login y solicitudes sin una sesión previa. Los clientes Axios y `fetch` del frontend lo envían; el backend rechaza mutaciones que no incluyan el encabezado. Las solicitudes con credenciales requieren CORS con `credentials: true` y un origen permitido.

El cliente comparte una única renovación entre peticiones concurrentes. El backend mantiene la familia de refresh tokens: repetir el token anterior durante los 60 segundos posteriores a una rotación devuelve idempotentemente el par vigente; reutilizarlo después de ese plazo revoca la familia. La migración de control-plane `00039-refresh-token-families.sql` crea este registro y migra las sesiones existentes.
