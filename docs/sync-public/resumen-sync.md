# Resumen de sincronizacion aditiva de public

Fecha de ejecucion: 2026-12-22T15:09:44.140Z.
Destino validado: Neon project rough-dream-84402529, branch br-steep-snow-bde2aul4, database neondb.
Tablas publicas: produccion 33; desarrollo 30; compartidas 29.
Filas insertadas por esta sincronizacion (incluye pasadas de recuperacion): 380.

## Cobertura

- Tablas compartidas candidatas: 29.
- Tablas solo en produccion, no creadas por la regla de no-DDL: password_resets, template_features, template_modules, templates.
- Tabla exclusiva de desarrollo preservada: subscription_change_history (filas finales: 116).
- public.modules y public.features: excluidas; huellas intactas (24 modulos / 157 funcionalidades en desarrollo).
- El codigo de funcionalidad inventory.recipes existe en produccion pero falta en desarrollo; no hay vinculos productivos que lo referencien, por lo que no se omitieron vinculos por ese codigo.
- Super Admin activo: 1 antes, 2 despues; el existente permanece y se agrego una cuenta admin de produccion por la sincronizacion aditiva.
- Columnas de desarrollo: intactas (verificacion de catalogo).
- Duplicados de PK en desarrollo: 0 detectados.

## Negocios y vinculos

Negocios requeridos encontrados: 7/7.
| Schema | Usuarios | Modulos | Funcionalidades |
|---|---:|---:|---:|
| tenant_caelum_coffee | 1 | 10 | 29 |
| tenant_comidas_rapidas | 1 | 12 | 39 |
| tenant_odonto_smart | 1 | 4 | 14 |
| tenant_pruebas | 1 | 10 | 32 |
| tenant_ranchobravo_s_a_s | 1 | 10 | 31 |
| tenant_restaurante_de_asados_mileika_2 | 1 | 5 | 6 |
| tenant_system_design | 1 | 7 | 20 |

## Excepciones importantes

- subscriptions (7), subscription_line_items (47), billing_history (8), payphone_payment_links (5) y platform_einvoices (6) no se copiaron porque los dos primeros dispararian un trigger que escribe en la tabla exclusiva de desarrollo y las demas dependen de esas filas.
- password_resets (4) y tres tablas de plantillas existen solo en produccion; no se crearon tablas. Las tablas de plantillas no tienen filas.
- idon_news: no se insertaron filas porque el PK es UUID en produccion e int4 en desarrollo; las 7 filas coinciden por columnas comunes y ya estan representadas en desarrollo.
- business_owners: 5 filas nuevas; filas restantes no se sobrescribieron por conflictos de claves unicas.
- refresh_tokens: 15 filas agregadas con timestamp sin zona interpretado en GMT (zona de ambas bases); tokens copiados con aprobacion explicita del usuario.
- admin_users: se agregaron 2 filas, por lo que desarrollo queda con 2 Super Admins activos (habia 1); hashes de autenticacion incluidos con aprobacion explicita.
- El primer INSERT de admin_generated_reports se revirtio por serializacion JSONB; se corrigio y la fila quedo insertada, sin cambio parcial.
- Las filas de desarrollo que causaron conflictos se preservaron; todas las operaciones persistentes fueron INSERT ... ON CONFLICT DO NOTHING.

## Resultados por tabla

Consultar insert-resumen.csv, insert-<tabla>.csv (un CSV por tabla), tablas-prod.csv, tablas-dev.csv, columnas-<tabla>.csv y pk-<tabla>.csv para el inventario completo. Los CSV distinguen filas agregadas de las que quedaron existentes, omitidas por FK/trigger o incompatibles.

## Seguridad y alcance

- Produccion: solo SELECT dentro de una transaccion READ ONLY; sin DDL/DML.
- Desarrollo: solo INSERT y consultas; no se uso UPDATE, DELETE ni TRUNCATE. No se creo ni altero esquema/tabla/columna.
- public.modules y public.features no se modificaron; los esquemas tenant tampoco se tocaron.
- No se modifico codigo de la aplicacion; se generaron unicamente informes en docs/sync-public/

