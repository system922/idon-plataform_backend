# Auditoría de migración a IDON Control

- **Fecha de generación:** 2026-12-21
- **Autor:** AI assistant using Copilot SDK in VS Code
- **Estado:** revisión estática del repositorio; no se inspeccionó una base de datos

> **Auditoría de solo lectura. No se ejecutaron cambios en base de datos, código ni configuración.**
>
> No se usaron credenciales, no se consultó producción y no se ejecutaron consultas SQL.
> Los bloques SQL de este informe son consultas de diagnóstico propuestas para que un DBA
> autorizado las ejecute en el entorno seleccionado. Sustituir los nombres de esquema de
> ejemplo por los nombres reales.

## 1. Resumen ejecutivo

**Conclusión:** la migración es técnicamente posible, pero **no se puede certificar ni
considerar lista para producción con la evidencia disponible**. El código implementa un
control-plane en `public` y tenants por esquema, pero el repositorio no contiene el
inventario del esquema legacy de producción ni un proceso que copie y transforme sus
datos al tenant nuevo. No se consultó ninguna base de datos.

| Tema | Diagnóstico |
|---|---|
| Viabilidad | Condicional. Requiere descubrir el origen real, resolver el mapeo de identificadores y completar una migración de datos ensayada. |
| Esfuerzo | Alto: múltiples dominios, referencias cruzadas y backfills de sucursal/bodega/caja. |
| Recomendación | **Opción D (shadow)** como objetivo si el requisito es no interrumpir servicio. Hoy no existe en el código una doble escritura, CDC ni cambio de tráfico por feature flag; primero habría que implementarlos. |
| Alternativa | Opción C por negocio si se acepta una ventana de mantenimiento breve, tras un ensayo completo y con rollback ensayado. |
| Downtime | No estimable sin volumen y patrón de escritura. D puede aproximarse a cero solo con replicación/paridad y una pausa de escrituras muy breve para el corte final. El código actual no ofrece esa garantía. |

### Riesgos top-5

1. **Origen legacy desconocido:** no hay acceso autorizado ni dump/inventario de producción; esquemas, filas, huérfanos y colisiones no se pueden afirmar.
2. **Provisionador no migra datos:** `provision_business_tenant` crea un tenant vacío y rechaza esquemas con objetos preexistentes sin manifiesto; no acepta un esquema de origen.
3. **Datos históricos requieren transformación:** IDs heterogéneos, stock global, sucursales/puntos/cajas y restricciones nuevas impiden una copia ciega.
4. **No hay mecanismo de cero downtime:** el código no muestra doble escritura, CDC, shadow reads ni selector de origen por negocio.
5. **Bloqueo de dominios:** los endpoints de odontología existen, pero no se hallaron definiciones de tablas de pacientes/odontogramas/tratamientos en el provisionador ni migraciones tenant.

### Bloqueadores críticos

- Obtener autorización y un inventario de solo lectura del origen y destino reales.
- Definir el mapeo de cada negocio, IDs y claves históricas antes de elegir el método de carga.
- Resolver el rechazo del provisionador ante un esquema legacy no vacío y añadir una ruta de transformación/reconciliación.
- No prometer cero downtime hasta implementar y probar CDC o doble escritura con mecanismo de corte y rollback.
- Confirmar el esquema de odontología, que no está representado en el DDL tenant inspeccionado.

## 2. Alcance y método

### Revisado

- Backend Express: contexto de negocio/sucursal, autenticación, configuración PostgreSQL y montaje de rutas.
- SQL versionado en `src/db/migrations/` y `src/db/functions/provision_business_tenant.sql`.
- Modelo de autenticación y unicidad de usuarios en servicios y middleware.
- Presencia de las rutas frontend de los módulos como inventario, sin auditar su comportamiento funcional.

### No revisado/no disponible

- Catálogo, datos, versión, extensiones, roles, `search_path`, tamaños y estadísticas de la base real.
- Esquema legacy de producción y cualquier esquema creado manualmente o fuera del repositorio.
- Valores de configuración del entorno, secretos, logs con datos productivos y credenciales.
- Pruebas de carga, locks, replicación, SRI y comportamiento de todas las pantallas.

La fuente de conexión del backend es una variable de entorno (`src/config/database.js`); no
se leyó su valor ni se abrió una conexión. El pool fija la zona horaria de sesión a
`America/Guayaquil`; no fija explícitamente `search_path`.

**Evidencia estática principal:** `src/config/database.js`,
`src/db/migrate.js`, `src/db/migrations/control-plane/`,
`src/db/migrations/tenant/` y `src/db/functions/provision_business_tenant.sql`.

## 3. Inventario DB actual

### 3.1 Lo que el código espera

La arquitectura declarada es **control-plane en `public` + un esquema PostgreSQL por
negocio**. `public.businesses.schema_name` relaciona el negocio con su esquema tenant.
No se encontró una migración que cree un esquema llamado `control_plane` o `idon_control`;
los objetos de control-plane se crean en `public`.

El middleware resuelve el negocio desde el usuario autenticado y valida su membresía en
`public.business_users`; luego obtiene `schema_name` de `public.businesses`. Los accesos
de tenant consultan nombres calificados, y `tenantSchema.js` valida y cita identificadores.
Las rutas no deben tomar el esquema directamente de un header sin esa verificación.
Evidencia: `src/utils/tenantHelper.js`, `src/utils/tenantSchema.js`,
`src/middleware/auth.js`, `src/utils/branchContext.js`.

### 3.2 Objetos descritos en el repositorio

| Área | Objetos declarados en migraciones/provisionamiento |
|---|---|
| Control-plane (`public`) | `businesses`, `business_types`, `users`, `admin_users`, `roles`, `business_users`, `business_owners`, `modules`, `features`, `business_modules`, `business_features`, solicitudes de registro, suscripciones, historial/facturación y configuración de la plataforma. |
| Tenant core | `roles`, `users`, `settings`, `business_profile`, `branches`, `warehouses`, `emission_points`, `sri_sequences`, `user_branch_assignments`, `customers`, `categories`, `products`, `audit_logs`. |
| POS/caja | `pos_orders`, `pos_order_items`, `pos_payments`, descuentos/cupones, `cash_register_journals`, `cash_register_openings`, `cash_register_sessions`, `cash_register_closing` y participantes. |
| Inventario/compras | `product_stock`, `inventory_movements`, inventario físico, materias primas/recetas, transferencias, producción, `suppliers`, órdenes y recepciones de compra, historial de precios/lotes FIFO. |
| Contabilidad/gastos | `accounts_receivable`, `receivable_payments`, `accounts_payable`, pagos, ingresos y gastos. |
| Agua/activos retornables | `water_containers`, balances, `water_distribution_routes`, route items/deliveries, delivery items, ventas y movimientos de envases, bonos. |
| Facturación | `einvoice_config`, `einvoices`, notas de crédito/débito, remisiones, retenciones, anulaciones y reportes. |
| Otros módulos | Empleados, horarios, nómina, CRM, notificaciones, retail, delivery/kitchen y otros declarados por módulo. |

El conjunto real depende del módulo al provisionar. La lista se deriva de las definiciones
en `src/db/functions/provision_business_tenant.sql`, las migraciones
`src/db/migrations/tenant/core/` y `src/db/migrations/tenant/einvoicing/`; **no prueba que
cada tabla exista ni que cada tenant tenga todas las versiones aplicadas**.

El control-plane usa una tabla `business_modules`; no se halló una tabla `tenant_modules`.
Tampoco se halló una tabla tenant llamada exactamente `cash_registers`: el modelo visible
usa `emission_points` y sesiones/jornadas de caja. `public.fiscal_config` almacena
parámetros fiscales por país; no sustituye la configuración fiscal por tenant (`business_profile`,
`einvoice_config`) ni las series por punto (`sri_sequences`).

### 3.3 Limitaciones de inventario actual

- Las migraciones documentan el **modelo previsto**, no el estado aplicado en producción.
- No hay base legacy versionada que permita afirmar si el origen es `public` compartido,
  un esquema por negocio o bases separadas.
- No se conocen tablas legacy ausentes del target, conteos, tamaños, triggers activos ni
  registros históricos huérfanos.
- El repositorio no declara `CREATE EXTENSION` en el SQL de migraciones/provisión
  inspeccionado, aunque usa `gen_random_uuid()`; hay que verificar versión PostgreSQL y
  disponibilidad de esa función en el servidor.
- Encoding, collation, zona horaria del servidor/base y configuración de `search_path`
  son datos del entorno y siguen pendientes.

### 3.4 Evidencia de código relevante

- `src/db/migrations/control-plane/0007-businesses.sql`: `schema_name` es único y enlaza
  conceptualmente negocio y tenant.
- `src/db/migrations/control-plane/0008-users.sql` y `0009-business_users.sql`: identidad
  global y membresía negocio-usuario.
- `src/db/functions/provision_business_tenant.sql`: crea esquema/tablas tenant, módulos y
  manifiesto estructural.
- `src/db/migrate.js`: migración control-plane y migración por módulo/tenant.
- `src/config/database.js`: conexión mediante entorno y `timezone=America/Guayaquil`.

Las consultas de catálogo propuestas para completar este inventario están en la sección 9.

## 4. Inventario del esquema destino

### 4.1 Control-plane

`public.businesses` tiene PK UUID, `slug` único, `business_type_id` obligatorio,
`schema_name` único pero nullable, banderas de actividad/verificación y timestamps
`TIMESTAMPTZ`. `public.users` usa UUID, email global `UNIQUE NOT NULL`, documento opcional
único y `password_hash NOT NULL`. `public.business_users` usa UUID, FKs a negocios,
usuarios y roles, más `UNIQUE(business_id, user_id)`.

El control-plane conserva roles globales (`public.roles`, IDs UUID), mientras cada tenant
tiene su propia tabla `roles` (IDs `SERIAL`) y `users.role_id` local de tipo entero. Por
tanto, copiar IDs de rol sin tabla de mapeo no es seguro.

### 4.2 Tenant y tipos/constraints observados

- IDs no son uniformes: por ejemplo, `branches`, `warehouses`, `emission_points` y algunas
  tablas de caja usan `SERIAL`/`INTEGER`; usuarios, clientes, productos, órdenes y facturas
  usan UUID; inventario y otros historiales pueden usar `BIGSERIAL`.
- Importes se modelan principalmente como `NUMERIC`; hay cantidades enteras o `NUMERIC`
  con escala, dependiendo del dominio.
- Hay mezcla de `TIMESTAMP` y `TIMESTAMPTZ`; no convertir sin preservar zona y semántica.
- `branches` precede a `emission_points`; la combinación de punto es única por sucursal y
  su código tiene longitud acotada.
- `cash_register_sessions.branch_id` y `emission_point_id` son `NOT NULL` y tienen FKs;
  `status` está limitado a `open`/`closed`. Hay índice único parcial de una sesión abierta
  por punto de emisión.
- `warehouses` limita tipo/relación sucursal, formato de código, una sola bodega central
  activa y código sin duplicados case-insensitive.
- `product_stock` limita a una ubicación (`branch_id` o `warehouse_id`) y define unicidad
  por producto/ubicación.
- `pos_orders` impone unicidad de `order_number` + fecha de creación dentro del tenant;
  sus branch/point son nullable en el DDL base y tienen referencias `ON DELETE SET NULL`.
- El modelo de SRI tiene secuencias por `(emission_point_id, document_type)`. La
  configuración electrónica de tenant está en una fila (`id=1`); la configuración de
  emisión por sucursal/punto se distribuye entre `branches`, `emission_points`,
  `sri_sequences` y `einvoices`.

Evidencias: `provision_business_tenant.sql`, `tenant/core/00004-create-warehouses.sql`,
`tenant/core/00010-cash-register-sessions.sql`,
`control-plane/00028-pos-orders-multibranch.sql`,
`control-plane/00029-user-branch-assignments.sql` y
`control-plane/00030-water-distribution.sql`.

### 4.3 Migraciones y provisionamiento no equivalen a importación

`provision_business_tenant` recibe una solicitud aprobada, nombre de esquema y módulos;
crea un esquema y tablas. Mantiene un manifiesto con versión, módulos y firma estructural.
Si el esquema ya contiene objetos pero no manifiesto, aborta en vez de tratarlo como un
tenant nuevo. Si el manifiesto difiere, también rechaza mutarlo. No recibe el esquema
legacy, no copia registros ni construye correspondencias de IDs.

`migrateTenant` usa `schema_migrations` por tenant/módulo. En cambio,
`migrateControlPlane` recorre y ejecuta los archivos control-plane en una transacción,
sin una tabla de versiones/aplicación visible en ese runner. Las migraciones tenant pueden
contener backfills y DDL; por ejemplo, `tenant/core/00006-water-distribution-daily-routes.sql`
completa `route_date`, y `tenant/core/00002-create-receivable-payments.sql` genera un pago
histórico agregado cuando `paid_amount > 0`.

## 5. Mapa de transformación por tabla

La columna “origen” es un **nombre lógico sugerido por el prompt**, no una confirmación de
que esa tabla exista en producción. Debe ajustarse después de inspeccionar el catálogo
legacy.

| Origen lógico | Destino esperado | Transformación requerida | Riesgo/decisión pendiente |
|---|---|---|---|
| Negocio/empresa | `public.businesses` + esquema tenant | Asignar un UUID estable, tipo, slug y `schema_name`; crear correspondencia negocio→tenant. | Colisiones de slug/schema y esquema ya poblado; la provisión actual no importa datos. |
| Usuarios/empleados | `public.users`, `public.business_users`, `{tenant}.users`, `{tenant}.roles`, `{tenant}.user_branch_assignments` | Resolver identidad global frente a cuentas tenant; preservar UUID si es compatible; mapear roles y pertenencias; conservar hash bcrypt compatible. | Email/documento global único; emails iguales en varios tenants; roles public UUID vs tenant SERIAL. `authService.js` autentica con bcrypt en ambos orígenes. |
| Sucursales/puntos de venta | `{tenant}.branches`, `emission_points`, `sri_sequences` | Crear sucursal por negocio o reconstruir desde datos históricos; derivar punto y secuencias sin reutilizar números. | No asignar una sucursal “default” sin trazabilidad; IDs destination son enteros y pueden requerir map. |
| Clientes/categorías/productos | `{tenant}.customers`, `categories`, `products` | Mapear UUID/serial y FKs; normalizar tipos, decimales, documentos y códigos. | `document_number`, `code` y nombres únicos pueden colisionar; conservar inactivos y soft-delete. |
| `sales`/órdenes/ítems/pagos | `{tenant}.pos_orders`, `pos_order_items`, `pos_payments` | Alinear order IDs, clientes, usuarios, puntos, fechas, estados, totales, impuestos y pagos; conservar números y relaciones. | La tabla destino principal del backend es `pos_orders`; no se encontró tabla destino `sales` en el provisionador. Índice único `order_number` + fecha puede colisionar. |
| Stock/inventario | `{tenant}.products.stock`, `product_stock`, `inventory_movements`, `warehouses` | Congelar/registrar saldo de origen; distribuir saldo por bodega, preservar ledger histórico y reconciliar cantidades. | Un stock global no se puede repartir por sucursal sin fuente; ubicación admite branch o warehouse, no ambos. |
| Compras/recepciones/proveedores | `{tenant}.suppliers`, `purchase_orders`, items, `purchase_receipts`, `inventory_movements` | Mapear proveedor, líneas, costo, fecha, bodegas y movimientos; bodega central predeterminada solo si está aprobada. | Números únicos y FKs obligatorias; las recepciones exigen bodega central activa mediante trigger. |
| Caja/cierres | `{tenant}.cash_register_sessions`, journals, openings, closing y `pos_payments` | Mapear caja histórica a sucursal/punto; usuario que abrió/cerró; transacciones a sesión/jornada. | Sesiones destino requieren branch/point y restricciones de una sesión abierta por punto; no existe una tabla target llamada `cash_registers`. |
| Cartera/cobros | `{tenant}.accounts_receivable`, `receivable_payments` | Mapear cliente/venta, pagos, fechas, método y caja; conciliar `paid_amount` con pagos históricos detallados. | Migración actual puede sintetizar una sola fila “legacy” a partir del saldo pagado, no reconstruye pagos individuales. Evitar doble contabilización. |
| Facturación SRI | `{tenant}.einvoices`, notas, retenciones/remisiones y `einvoice_config` | Preservar access key, estado SRI, autorización/XML, número y fecha; mapear branch/emission point y secuencias. | El DDL no garantiza unicidad global del número de factura. Evitar colisiones por punto/serie y preservar evidencia firmada. |
| Agua/activos retornables | `water_distribution_routes`, items, deliveries, balances/movements, container catalog | Mapear ruta→sucursal/distribuidor, bodega, cliente, envases y movimientos; preservar saldos y eventos. | Estados/`CHECK`, `idempotency_key` única, relaciones a productos/clientes/bodegas. |
| Odontología | Tablas de pacientes, citas, tratamientos, odontogramas y pagos del tenant | No definir aún; primero descubrir DDL real y determinar si vive en otra fuente. | Endpoints y servicios existen, pero no se hallaron DDL de `pacientes`, `odontogramas`, `periodontogramas` o `tratamientos` en migrations/provisionamiento inspeccionados. |
| Configuración y auditoría | `{tenant}.settings`, `business_profile`, `einvoice_config`, `audit_logs` | Clasificar claves globales vs por negocio/sucursal; migrar bitácora sin reescribir autor/fecha. | No convertir una configuración fiscal global en tenant sin determinar el alcance legal. Preservar soft-delete. |

### Reglas de transformación recomendadas

1. Mantener tabla de correspondencia **(tenant, tabla, id_origen, id_destino)** para todo ID
   que cambie de tipo; no confiar en la igualdad accidental de `SERIAL`.
2. Conservar UUIDs cuando el tipo, namespace y unicidad permitan; si no, generar destino y
   remapear todas las FKs con una clave natural auditada.
3. Mantener historia de `deleted_at`/`is_active`/estados, timestamps y audit trail; no
   omitir filas borradas lógicamente.
4. No fabricar `user_id`, `branch_id`, `emission_point_id` o `cash_session_id` usando una
   constante sin registrar el criterio de asignación.
5. Normalizar timestamps a un instante y mantener zona de presentación `America/Guayaquil`;
   reconciliar antes los campos `TIMESTAMP` que no llevan zona.

## 6. Orden topológico de migración

El orden final debe generarse de las FKs efectivas de cada tenant, no solo del orden de
archivos. Grafo lógico estimado:

```text
CONTROL-PLANE
business_types ─┐
roles ──────────┼──> businesses ──┬──> business_users <── users
modules ────────┤                 ├──> business_modules / business_features
features ───────┘                 ├──> subscriptions ──> billing_history
                                  └──> business_owners / registration requests

TENANT
roles ──> users ──> user_branch_assignments <── branches ──> emission_points ──> sri_sequences
categories ──> products ──┬──> pos_order_items <── pos_orders <── customers
customers ────────────────┘                    ├──> pos_payments
employees / discounts / users / branches / emission_points ──┘
branches ──> warehouses ──> product_stock / inventory_movements / receipts
suppliers ──> purchase_orders ──> purchase items ──> purchase_receipts
branches + emission_points + cash_register_journals ──> cash_register_sessions
pos_orders + cash_register_sessions ──> payment/session links
customers + products + containers + warehouses + branches ──> water routes
water routes ──> deliveries ──> delivery items / container movements
pos_orders + branch + emission_point ──> einvoices ──> notes/applications
```

### Secuencia de carga propuesta

1. Crear control-plane de cada negocio y asignar `business_id`/`schema_name`.
2. Crear tipos/roles/base tenant; cargar sucursales, usuarios, categorías, clientes,
   proveedores y productos; crear las correspondencias de IDs.
3. Crear bodegas, puntos de emisión, asignaciones de sucursal y secuencias; crear sesiones
   y jornadas de caja antes de vincular órdenes históricas.
4. Cargar pedidos y sus hijos (ítems/pagos/descuentos); luego cartera/cobros y documentos
   SRI/relaciones.
5. Cargar movimientos históricos de inventario/compra y saldos de apertura, evitando
   duplicar el ledger si los movimientos ya explican el stock final.
6. Cargar rutas, entregas, ítems y movimientos de envases; cerrar con auditoría y
   configuraciones.
7. Validar FKs/unique/checks, totales, numeración y secuencias antes de abrir tráfico.

El orden puede variar por dependencias cíclicas opcionales (por ejemplo, sesión de caja y
órdenes). Resolverlas con carga de padres/IDs primero y vincular el campo circular al final;
no desactivar constraints globalmente como atajo.

## 7. Bloqueadores y hallazgos

| Prioridad | Hallazgo | Evidencia y efecto |
|---|---|---|
| **Crítico** | No existe inventario real de origen/destino. | Sin `pg_catalog`, conteos ni schema legacy no se pueden confirmar tablas, huérfanos, duplicados, volúmenes o compatibilidad. |
| **Crítico** | No hay migrador legacy→tenant. | `provision_business_tenant.sql` crea objetos y manifiesto, no copia datos; un schema no vacío sin manifiesto se rechaza. |
| **Crítico** | No hay soporte de cero downtime demostrado. | `src/db/migrate.js` ejecuta DDL/transacciones; no se encontró doble escritura, CDC, shadow reads ni feature flag por fuente de datos. |
| **Alto** | Branch/point/session nuevos no son inferibles automáticamente. | `cash_register_sessions` impone branch/point obligatorios; `pos_orders` se retro-rellena a un primer branch/point activo solo si ambos campos son `NULL`. Filas parcialmente nulas pueden quedar sin corregir. `control-plane/00028-pos-orders-multibranch.sql`. |
| **Alto** | Numeración e índices únicos podrían colisionar. | `pos_orders` tiene índice único `(order_number, date(created_at))`; productos/clientes tienen claves únicas por tenant y `public.users.email` es globalmente único. Los datos no fueron comprobados. |
| **Alto** | Stock por ubicación requiere reconstrucción. | `product_stock` impide branch y warehouse simultáneos y limita duplicados por ubicación/producto; `products.stock` mantiene un total legacy-compatible, pero no prueba el reparto por sucursal. |
| **Alto** | Pagos históricos pueden perder granularidad. | `tenant/core/00002-create-receivable-payments.sql` inserta un único pago sintético por saldo pagado cuando no hay pagos existentes. No es sustituto de importar el historial real. |
| **Alto** | Odontología no está en el DDL inspeccionado. | Hay controllers/services y rutas, pero no se encontraron definiciones tenant para pacientes/odontogramas/periodontogramas/tratamientos. No declarar el módulo migrable hasta resolverlo. |
| **Medio** | Identidad global y local tienen modelos/roles distintos. | `public.users` global y `{tenant}.users` coexisten; el login usa bcrypt y busca en esquemas de negocio. La validación de email revisa public + schema actual, no una restricción DB global que cubra todos los esquemas. |
| **Medio** | Versionado control-plane no queda registrado por migración en el runner. | `migrateControlPlane` aplica archivos en orden cada ejecución; su idempotencia depende del contenido de cada SQL. Requiere reconciliar versión real antes de correr en producción. |
| **Medio** | Desalineación de validación de nombres de schema. | `tenantHelper.js` acepta identificadores PostgreSQL genéricos hasta 63 caracteres; `migrate.js` exige prefijo `tenant_`. Normalizar antes de migrar o provisionar. |
| **Medio** | No hay evidencia de `cash_registers` como tabla destino. | El modelo es puntos de emisión/sesiones/jornadas; definir el mapeo correcto antes de migrar cajas legacy. |
| **Medio** | Middleware de odontología no es uniforme. | `app.js` monta periodontogramas sin `authBusiness`, a diferencia de endpoints vecinos; el controller consulta contexto de tenant. Confirmar protección y respuesta antes del cutover. |

No se detectaron bloqueadores de datos concretos porque no se ejecutaron consultas contra
ninguna base. La tabla anterior distingue **riesgos estáticos** de **bloqueadores de
producción aún por medir**.

### Triggers y validaciones

El provisionador y migraciones crean triggers para bodegas/referencias, y constraints
`CHECK` para estados, tipo de bodega, cantidades y consistencia. No se encontró una rutina
de migración legacy que los deshabilite. Se recomienda mantenerlos activos siempre que sea
posible; si un ensayo aislado requiere deshabilitar triggers, hacerlo bajo autorización DBA
en un entorno controlado, registrar exactamente cuáles, reactivarlos inmediatamente y
revalidar FKs/checks antes de cualquier cutover. No usar `session_replication_role` como
atajo de producción.

## 8. Estrategia recomendada

### Opción recomendada: D — shadow (condicionada)

Es la opción que mejor se alinea al requisito de continuidad. **No está implementada hoy**:
se requiere una vía fiable de replicar escrituras (CDC/outbox o doble escritura transaccional
según si origen/destino comparten base), reconciliar errores y cambiar lectura/escritura por
negocio. El control-plane actual resuelve `schema_name`, pero no se halló un selector
legacy-vs-tenant ni un mecanismo de paridad.

#### Fases e hitos

1. **Descubrimiento:** inventario de todos los orígenes por negocio, versiones y volumen;
   aprobación de mapeo funcional, fiscal y de usuarios.
2. **Ensayo:** clonar/anonimizar datos, provisionar destino desde una versión fijada, cargar
   en batches y medir locks/tiempo; dejar métricas y tablas de correspondencia.
3. **Carga inicial:** snapshot consistente; mapear IDs, defaults aprobados y objetos
   binarios/configuración externos.
4. **Sincronización shadow:** replicar cambios, observar lag/errores, comparar conteos,
   importes y consultas de negocio sin dirigir usuarios al destino.
5. **Paridad y corte:** congelar brevemente escrituras del negocio, aplicar delta final,
   validar constraints/secuencias, cambiar el contexto de lectura/escritura del negocio.
6. **Observación:** mantener legacy disponible en solo lectura y con backups verificables
   durante el periodo acordado; no borrar el origen en la primera ventana.

#### Comparación de opciones

| Opción | Uso adecuado | Ventaja | Riesgo/downtime |
|---|---|---|---|
| A — Schema-per-tenant estricto | Destino estándar cuando los negocios ya tienen fuentes aisladas. | Alinea aislamiento final con `public.businesses.schema_name`. | No resuelve por sí sola copia, remapeo ni cutover; provisionador rechaza schemas poblados sin manifiesto. |
| B — Control-plane + doble escritura | Origen y destino comparten flujo transaccional y puede controlarse la consistencia. | Convivencia directa durante transición. | No está implementado; escrituras parciales o divergentes dificultan rollback. |
| C — Ventana por negocio | Pocos negocios y downtime aceptable. | Menor complejidad operativa; rollback claro antes de reabrir destino. | Cada negocio pierde servicio durante el delta/cutover; duración desconocida hasta ensayo. |
| D — Shadow | Servicio continuo y volumen significativo. | Detecta diferencias antes de desviar tráfico y permite cortes por negocio. | Más ingeniería y operación; necesita CDC/doble escritura, reconciliación y feature flags ausentes hoy. |

### Rollback por fase

- **Antes de sincronizar:** mantener tráfico en legacy; destino parcial se conserva para
  análisis o se elimina solo mediante procedimiento aprobado y respaldo.
- **Durante shadow:** legacy sigue siendo fuente de verdad; pausar replicación, corregir y
  reiniciar desde checkpoint. No dirigir escrituras de usuario a ambos sistemas sin
  reconciliación.
- **Después del corte:** no volver simplemente a legacy si ya recibió cero escrituras.
  Detener tráfico, capturar el delta de destino y reproducirlo/reconciliarlo en el origen
  mediante plan inverso ensayado; si no existe plan de reversa, declarar el destino fuente
  de verdad y realizar forward-fix.
- **Convivencia temporal:** conservar backup verificado, manifiesto, logs, correspondencias
  de IDs y punto de recuperación por negocio; no ejecutar `rollbackTenant` en tenants que
  ya contienen datos productivos (el helper actual hace `DROP SCHEMA ... CASCADE`).

Si no se puede financiar D, la alternativa C exige aceptar explícitamente una interrupción
por negocio y no debe presentarse como “sin downtime”.

## 9. Plan de validación y consultas de solo lectura

**Ninguna de las consultas siguientes se ejecutó.** Están diseñadas como evidencia previa y
posterior; reemplazar `tenant_demo`, `legacy_schema` y la base de destino por nombres
aprobados. Para tablas grandes, iniciar con estimaciones de `reltuples`; reservar conteos
exactos/checksum por rangos para un ensayo o ventana controlada.

### 9.1 Esquemas, dueño, versión y parámetros efectivos

```sql
SELECT n.nspname AS schema_name,
       pg_catalog.pg_get_userbyid(n.nspowner) AS schema_owner
FROM pg_catalog.pg_namespace n
WHERE n.nspname <> 'information_schema'
  AND n.nspname NOT LIKE 'pg_%'
ORDER BY n.nspname;
```

```sql
SELECT current_database() AS database_name,
       current_user AS effective_user,
       current_setting('server_version') AS server_version,
       current_setting('TimeZone') AS session_timezone,
       current_setting('search_path') AS session_search_path;

SHOW search_path;
SHOW TimeZone;
```

```sql
SELECT d.datname,
       pg_catalog.pg_encoding_to_char(d.encoding) AS encoding,
       d.datcollate AS collation,
       d.datctype AS character_class
FROM pg_catalog.pg_database d
WHERE d.datname = current_database();
```

```sql
SELECT r.rolname, r.rolconfig
FROM pg_catalog.pg_roles r
WHERE r.rolname = current_user;
```

### 9.2 Tablas, conteo estimado y tamaño

```sql
SELECT n.nspname AS schema_name,
       c.relname AS relation_name,
       c.relkind AS relation_kind,
       CASE WHEN c.relkind IN ('r', 'p') THEN c.reltuples::bigint END AS estimated_rows,
       pg_catalog.pg_total_relation_size(c.oid) AS total_bytes,
       pg_catalog.pg_size_pretty(pg_catalog.pg_total_relation_size(c.oid)) AS total_size
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  AND (n.nspname = 'public' OR left(n.nspname, 7) = 'tenant_')
ORDER BY pg_catalog.pg_total_relation_size(c.oid) DESC, n.nspname, c.relname;
```

### 9.3 Columnas y diferencias legacy/destino

```sql
SELECT table_schema, table_name, ordinal_position, column_name,
       data_type, udt_schema, udt_name, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema IN ('public', 'tenant_demo')
ORDER BY table_schema, table_name, ordinal_position;
```

```sql
SELECT COALESCE(l.table_name, t.table_name) AS table_name,
       COALESCE(l.column_name, t.column_name) AS column_name,
       l.data_type AS legacy_type, l.udt_name AS legacy_udt,
       l.is_nullable AS legacy_nullable, l.column_default AS legacy_default,
       t.data_type AS target_type, t.udt_name AS target_udt,
       t.is_nullable AS target_nullable, t.column_default AS target_default
FROM information_schema.columns l
FULL OUTER JOIN information_schema.columns t
  ON t.table_name = l.table_name
 AND t.column_name = l.column_name
 AND t.table_schema = 'tenant_demo'
WHERE (l.table_schema = 'legacy_schema' OR l.table_schema IS NULL)
  AND (t.table_schema = 'tenant_demo' OR t.table_schema IS NULL)
  AND (l.column_name IS NULL OR t.column_name IS NULL
       OR l.data_type IS DISTINCT FROM t.data_type
       OR l.udt_name IS DISTINCT FROM t.udt_name
       OR l.is_nullable IS DISTINCT FROM t.is_nullable
       OR l.column_default IS DISTINCT FROM t.column_default)
ORDER BY table_name, column_name;
```

### 9.4 Constraints, índices, triggers, funciones, secuencias y extensiones

```sql
SELECT n.nspname AS schema_name,
       r.relname AS table_name,
       con.conname AS constraint_name,
       con.contype AS constraint_type,
       con.convalidated AS validated,
       con.condeferrable AS deferrable,
       pg_catalog.pg_get_constraintdef(con.oid, true) AS definition
FROM pg_catalog.pg_constraint con
JOIN pg_catalog.pg_class r ON r.oid = con.conrelid
JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
WHERE n.nspname = 'public' OR left(n.nspname, 7) = 'tenant_'
ORDER BY n.nspname, r.relname, con.conname;
```

```sql
SELECT schemaname, tablename, indexname, indexdef
FROM pg_catalog.pg_indexes
WHERE schemaname = 'public' OR left(schemaname, 7) = 'tenant_'
ORDER BY schemaname, tablename, indexname;
```

```sql
SELECT n.nspname AS schema_name,
       r.relname AS table_name,
       t.tgname AS trigger_name,
       pg_catalog.pg_get_triggerdef(t.oid, true) AS definition
FROM pg_catalog.pg_trigger t
JOIN pg_catalog.pg_class r ON r.oid = t.tgrelid
JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
WHERE NOT t.tgisinternal
  AND (n.nspname = 'public' OR left(n.nspname, 7) = 'tenant_')
ORDER BY n.nspname, r.relname, t.tgname;
```

```sql
SELECT n.nspname AS schema_name,
       p.proname AS function_name,
       pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments,
       pg_catalog.pg_get_functiondef(p.oid) AS definition
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' OR left(n.nspname, 7) = 'tenant_'
ORDER BY n.nspname, p.proname;
```

```sql
SELECT schemaname, sequencename, data_type, start_value, min_value,
       max_value, increment_by, cycle, last_value
FROM pg_catalog.pg_sequences
WHERE schemaname = 'public' OR left(schemaname, 7) = 'tenant_'
ORDER BY schemaname, sequencename;
```

```sql
SELECT e.extname, e.extversion, n.nspname AS extension_schema
FROM pg_catalog.pg_extension e
JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
ORDER BY e.extname;
```

### 9.5 Datos de control-plane, duplicados y ubicaciones

```sql
SELECT b.id, b.name, b.schema_name, b.is_active,
       (n.oid IS NOT NULL) AS schema_exists
FROM public.businesses b
LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = b.schema_name
ORDER BY b.name, b.id;
```

```sql
SELECT email, COUNT(*) AS duplicate_count
FROM public.users
GROUP BY email
HAVING COUNT(*) > 1;
```

Para cada tenant existente, repetir las verificaciones con su esquema real:

```sql
SELECT email, COUNT(*) AS duplicate_count
FROM "tenant_demo".users
GROUP BY email
HAVING COUNT(*) > 1;
```

```sql
SELECT order_number, created_at::date AS order_day, COUNT(*) AS duplicate_count
FROM "tenant_demo".pos_orders
GROUP BY order_number, created_at::date
HAVING COUNT(*) > 1;
```

```sql
SELECT branch_id, product_id, COUNT(*) AS duplicate_count
FROM "tenant_demo".product_stock
GROUP BY branch_id, product_id
HAVING COUNT(*) > 1;
```

```sql
SELECT COUNT(*) FILTER (WHERE branch_id IS NULL) AS orders_without_branch,
       COUNT(*) FILTER (WHERE emission_point_id IS NULL) AS orders_without_emission_point,
       COUNT(*) FILTER (WHERE branch_id IS NULL AND emission_point_id IS NULL) AS both_null
FROM "tenant_demo".pos_orders;
```

```sql
SELECT COUNT(*) FILTER (WHERE branch_id IS NULL) AS sessions_without_branch,
       COUNT(*) FILTER (WHERE emission_point_id IS NULL) AS sessions_without_emission_point,
       COUNT(*) FILTER (WHERE opened_by IS NULL) AS sessions_without_user
FROM "tenant_demo".cash_register_sessions;
```

### 9.6 FKs huérfanas y checks de dominio

Usar primero el catálogo de constraints para confirmar que las tablas/columnas existen y
que los nombres coinciden. Ejemplos:

```sql
SELECT COUNT(*) AS orphan_order_items
FROM "tenant_demo".pos_order_items i
LEFT JOIN "tenant_demo".pos_orders o ON o.id = i.order_id
WHERE o.id IS NULL;
```

```sql
SELECT COUNT(*) AS orphan_products
FROM "tenant_demo".product_stock ps
LEFT JOIN "tenant_demo".products p ON p.id = ps.product_id
WHERE p.id IS NULL;
```

```sql
SELECT COUNT(*) AS invoices_without_order
FROM "tenant_demo".einvoices i
LEFT JOIN "tenant_demo".pos_orders o ON o.id = i.order_id
WHERE i.order_id IS NOT NULL AND o.id IS NULL;
```

Antes de añadir una restricción `UNIQUE`, comprobar la clave candidata con
`GROUP BY ... HAVING COUNT(*) > 1`. Para cada `CHECK`, crear una consulta `WHERE NOT
(expresión)` que replique literalmente la condición de catálogo. Los registros rechazados
deben clasificarse y aprobarse; no borrarlos ni alterarlos silenciosamente.

### 9.7 Paridad posterior

Comparar origen y destino por negocio, tabla y rangos de fecha/ID:

- filas leídas y copiadas, activas e inactivas;
- sumas de `total`, pagos, saldo de cartera y stock por producto/ubicación;
- claves de orden/factura y cantidades por estado;
- FKs huérfanas, duplicados únicos, nulos en columnas que serán `NOT NULL`;
- hashes por lote ordenado de clave estable, computados por separado en origen y destino.

Ejemplo **por ventana pequeña** (puede hacer un scan; no usar para tablas enormes sin
planificarlo):

```sql
SELECT created_at::date AS business_day,
       COUNT(*) AS row_count,
       COALESCE(SUM(total), 0) AS total_amount,
       md5(string_agg(id::text || ':' || COALESCE(order_number, ''),
                      E'\n' ORDER BY id)) AS ordered_batch_hash
FROM "tenant_demo".pos_orders
WHERE created_at >= TIMESTAMP '2026-01-01 00:00:00'
  AND created_at <  TIMESTAMP '2026-01-02 00:00:00'
GROUP BY created_at::date
ORDER BY business_day;
```

La consulta de hash es solo una técnica de comparación y no reemplaza reconciliación
semántica. Si origen y destino están en bases distintas, ejecutar el mismo `SELECT` en cada
entorno autorizado y comparar los resultados fuera de la base.

### 9.8 Secuencias y constraints después de la carga

Leer `pg_sequences` y comparar con `MAX(id)` por tabla serial. El ajuste de secuencias,
`VALIDATE CONSTRAINT` y la creación/validación de constraints son **operaciones de escritura
o DDL**, por lo que este informe no incluye ni ejecuta comandos para realizarlos; deben
formar parte de un runbook aprobado, ensayado y con respaldo.

## 10. Riesgos residuales y supuestos

- No se sabe si el entorno actual de producción ya usa esquema por negocio o si aún hay
  varias empresas en un único esquema.
- El número de negocios y su volumen no están disponibles; por tanto, no es posible estimar
  tiempos ni ventanas.
- La evidencia es la rama de código revisada, no necesariamente la versión desplegada ni
  la versión de DDL actualmente aplicada.
- No se sabe si existen columnas, triggers o tablas creadas a mano, migraciones antiguas
  fuera de Git, vistas, jobs, funciones o integraciones que dependan del esquema legacy.
- No se ha medido si los UUID, secuencias, números de orden, series SRI, emails/documentos
  o claves de idempotencia ya están duplicados.
- Los datos fiscales y secretos SRI/certificados deben migrarse con control de acceso,
  cifrado, trazabilidad y pruebas de firma; no deben incluirse en dumps no protegidos.
- `business_profile.invoice_sequences` y la secuenciación por `emission_points`/
  `sri_sequences` representan modelos distintos; requiere una política explícita para la
  continuidad de series por establecimiento.
- Las tablas de auditoría/eventos y archivos externos no se reconciliarán por conteo de
  tablas solamente.
- El endpoint de odontología señalado necesita evaluación de autorización/tenant-context
  antes de habilitar tráfico a cualquier tenant migrado.

## 11. Acciones recomendadas (no ejecutadas)

1. **P0 — Autorizar** una conexión de solo lectura al entorno correcto o entregar un
   inventario exportado de catálogos; no usar credenciales de producción sin autorización.
2. **P0 — Identificar el origen real** por negocio y documentar owner, esquema, versión,
   módulos y si tiene escrituras activas.
3. **P0 — Definir el mapping firmado** por dominio, incluidas reglas de IDs, roles,
   sucursal predeterminada, bodega, caja/punto de emisión, series y soft-delete.
4. **P1 — Completar el target** para odontología y todo dato legacy que no figure en el
   provisionador/migraciones.
5. **P1 — Diseñar importador idempotente** con claves de origen, correspondencias de IDs,
   checkpoints, lotes reintentables y métricas; no reutilizar la función de provisionamiento
   como migrador.
6. **P1 — Resolver continuidad**: para opción D, implementar CDC/doble escritura,
   reconciliación, feature flag por negocio y shadow reads; documentar quién es source of
   truth en cada fase.
7. **P1 — Ensayar** sobre una copia anonimizada representativa, incluyendo una empresa con
   cada módulo, varios branches/puntos/cajas, usuarios duplicados, historial largo y datos
   incompletos.
8. **P2 — Validar** FKs/unique/checks/secuencias y cifras fiscales antes de cutover; no
   desactivar triggers/constraints indiscriminadamente.
9. **P2 — Probar rollback** incluyendo escrituras recibidas durante shadow/cutover; no
   eliminar legacy ni ejecutar `rollbackTenant` en datos productivos.
10. **P2 — Aprobar salida** por negocio con dueño funcional, DBA y responsable fiscal; medir
    locks, lag, tiempo de corte y observabilidad antes de programar producción.

### Pendientes de prueba dinámica

- Ejecutar las consultas de la sección 9 con acceso read-only autorizado en staging y,
  después, en producción según política.
- Obtener esquemas, constraints y conteos reales para todos los tenants y fuentes legacy.
- Comparar DDL por tabla y columna, incluidas funciones, vistas, secuencias y triggers.
- Identificar huérfanos, duplicados de claves únicas, estados no permitidos y datos que no
  satisfacen nuevos `NOT NULL`/`CHECK`.
- Medir tamaño y latencia de cargas por lotes, bloqueos de DDL, lag de replicación y
  concurrencia de POS/caja.
- Ensayar una migración y rollback completos en copia representativa, con verificación de
  numeración SRI, access keys, cartera, stock y cierres.
- Validar que la aplicación atienda el negocio correcto y que cada rol acceda solo a las
  sucursales/puntos asignados.
- Completar el esquema y pruebas de odontología antes de declarar cobertura multi-tenant
  de ese módulo.
