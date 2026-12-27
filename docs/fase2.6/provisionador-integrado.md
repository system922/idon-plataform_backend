# Integración y validación del provisionador — Fase 2.6

**Branch temporal:** `br-crimson-river-bdjsznyx` (`validacion-fase26-20261222-0758`)  
**Proyecto:** `idon-control-dev`  
**Estado:** parcial.

## Código integrado

Se modificó `src/db/functions/provision_business_tenant.sql` para:

- asegurar roles base;
- sembrar MATRIZ;
- sembrar punto 001;
- sembrar CENTRAL;
- inicializar secuencias SRI;
- crear `schema_migrations`;
- copiar el usuario creador al tenant;
- asignarlo a MATRIZ;
- vincularlo en `public.business_users`;
- contar tablas reales al crear el manifiesto.

Los nombres de schema se pasan mediante `format('%I')`.

## Validación del branch temporal

Se provisionó un tenant subset en el branch temporal con módulos:

`core`, `pos`, `inventory`, `purchases`, `suppliers`, `accounting`, `einvoicing`, `employees`, `crm`, `reports`, `tables`, `kitchen`, `activos_retornables`.

Resultados:

- tablas base reales: 102 antes de crear `schema_migrations`;
- con `schema_migrations` creado: 103;
- manifiesto base previo al parche mostró `tables_created=97`;
- seeds ad hoc validaron MATRIZ, 001, CENTRAL, manager y migraciones;
- public business_users owner y tenant assignment se validaron;
- sri_sequences 01/04/05/06/07 se validaron.

## Limitación

No se pudo cargar el archivo completo de 4000+ líneas de la función modificada al SQL API de Neon desde esta sesión. Por tanto no se confirmó la ejecución end-to-end de la función modificada en el branch temporal. El tenant fue creado con la función original del branch y los seeds se aplicaron de forma aditiva equivalente.

## Bloqueadores

- Validar sintaxis completa de la función integrada.
- Confirmar que el conteo dinámico produce 103 en el subconjunto objetivo.
- Confirmar que `tenant_provisioning_manifest.tables_created` coincide con el catálogo real.
- Confirmar que `public.business_users ON CONFLICT` existe y no requiere columnas adicionales.
- Confirmar que el tenant `users` tiene password_hash y role owner.

## Recomendación

No declarar la función integrada como cerrada hasta cargarla y ejecutar provision_business_tenant en un branch temporal. Primero resolver la carga/sintaxis completa, luego correr una validación end-to-end.

**No se modificó ningún otro archivo del proyecto ni se ejecutaron escrituras en producción.**
