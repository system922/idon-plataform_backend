# Copia de esquemas tenant a desarrollo

Fecha: 2026-12-22

## Alcance y método

- Origen de solo lectura: `idon-control`, branch `br-winter-forest-aifksap7`, base `neondb` (PostgreSQL 17.12).
- Destino persistente: `idon-control-dev`, branch principal `br-steep-snow-bde2aul4`, base `neondb` (PostgreSQL 18.7).
- Se copiaron los siete schemas tenant solicitados mediante un archivo custom de `pg_dump` (cliente 18.6), filtrado exclusivamente por esos schemas. El inventario del archivo contiene los siete schemas y cero objetos de `public`.
- Se restauró directamente en el branch principal con `pg_restore --clean --if-exists --no-owner --no-acl`.
- No se copiaron ni escribieron objetos del control-plane. Los conteos de las cinco tablas de control-plane comprobadas antes y después permanecieron: `businesses` 2, `business_users` 1, `business_modules` 15, `business_owners` 1 y `subscriptions` 1.

## Validación de tablas

| Tenant | Tablas en producción | Tablas en desarrollo | Resultado |
|---|---:|---:|---|
| `tenant_caelum_coffee` | 52 | 52 | Coincide |
| `tenant_comidas_rapidas` | 61 | 61 | Coincide |
| `tenant_odonto_smart` | 39 | 39 | Coincide |
| `tenant_pruebas` | 62 | 62 | Coincide |
| `tenant_ranchobravo_s_a_s` | 62 | 62 | Coincide |
| `tenant_restaurante_de_asados_mileika_2` | 39 | 39 | Coincide |
| `tenant_system_design` | 44 | 44 | Coincide |
| **Total** | **359** | **359** | **Coincide** |

Los conteos de filas de `pos_orders`, `products`, `customers` y `einvoices` coinciden en los siete tenants. Los CSV individuales contienen el detalle.

## Dependencias de `public.users`

Ocho FKs tenant apuntan a `public.users`. Cinco se restauraron validadas. Tres contienen filas históricas cuyo usuario global no existe en el control-plane de desarrollo:

- `tenant_comidas_rapidas.inventory_physical.closed_by_global`: 4 filas huérfanas.
- `tenant_comidas_rapidas.inventory_physical.created_by_global`: 5 filas huérfanas.
- `tenant_ranchobravo_s_a_s.inventory_physical.created_by_global`: 1 fila huérfana.

Para conservar íntegros los datos tenant sin copiar ni inventar filas en `public.users`, esas tres FKs se crearon como `NOT VALID`. Las restricciones existen y validarán futuras escrituras, pero los valores históricos siguen pendientes de reconciliación con usuarios de desarrollo. No se modificaron los datos de esas columnas.

## Visibilidad en la interfaz

No se crearon filas de enlace en `public`. En desarrollo no hay filas de `public.businesses` cuyo `schema_name` sea uno de estos siete tenants. Por ello, los schemas están persistidos y listos para validación de base de datos, pero **no aparecerán todavía en `/admin/businesses`** hasta crear metadatos de control-plane de desarrollo (negocios y, según el flujo de la interfaz, módulos, usuarios/propietarios y suscripciones). No se inventaron usuarios, propietarios ni suscripciones.

## Estado y limpieza

- Los siete schemas están en el branch principal de desarrollo; no se creó ni se usó un branch temporal para la restauración final.
- Se creó un branch temporal antes de recibir la instrucción revisada; se eliminó antes de comenzar la restauración al branch principal.
- Se eliminaron los archivos de dump locales temporales al terminar la validación.
- Producción solo recibió lecturas. No se modificó ningún archivo del proyecto fuera de estos informes.
