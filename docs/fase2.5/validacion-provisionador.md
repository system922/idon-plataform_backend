# Validación dinámica del provisionador — Fase 2.5

**Branch temporal:** `validacion-fase2-20261222-0754` (`br-green-cake-bdk7mlns`)  
**Proyecto:** `idon-control-dev` (`rough-dream-84402529`)  
**Nota:** Auditoría dinámica autorizada únicamente en branch temporal. No se ejecutaron escrituras en producción.

## Resultado

**Resultado: PARCIAL/VALIDADO CON AJUSTES DE EJECUCIÓN.**

Se creó `tenant_prueba_fase2_subset` mediante `provision_business_tenant` y se aplicaron seeds equivalentes al SQL aditivo. El tenant quedó con 103 tablas base.

Importante: el SQL aditivo de Fase 2 no estaba listo para ejecución directa por contener placeholders y ejemplos no vinculados al tenant real. Se aplicaron los seeds equivalentes de forma explícita en el branch temporal, no se modificó el archivo del repositorio ni se reemplazó la función.

## Datos base verificados

| Elemento | Resultado |
|---|---|
| branches/MATRIZ | Sí |
| emission_points/001 | Sí |
| warehouses/CENTRAL | Sí |
| sri_sequences | Sí, 01/04/05/06/07 en 0 |
| public.business_users creador owner | Sí |
| tenant user_branch_assignments | Sí |
| rol tenant manager | Sí |
| schema_migrations | Sí, 3 versiones |
| tenant_provisioning_manifest | Sí |

## Tablas

Conteo confirmado: 103 tablas base.

El provisionamiento con todos los módulos produjo 110 tablas y no fue usado para la hipótesis de 103. El subconjunto correspondiente a módulos de la referencia produjo 103.

## Bloqueadores / ajustes

1. El SQL aditivo de Fase 2 usa placeholders (`tenant_target`, `$creator_user_id`) y no es ejecutable tal cual.
2. Debe integrarse dentro de `provision_business_tenant.sql`, no como script externo genérico.
3. `schema_migrations` no se crea por la función y debe integrarse.
4. MATRIZ/001/CENTRAL/SRI/asignaciones/seeds no se crean por la función base.
5. `business_users` del creador owner requiere integración y business/role reales.
6. El manifiesto declara `tables_created=97` aunque el catálogo verificó 103 en el subconjunto; la variable puede no representar tablas reales exactas.

## Validación

Consultas de catálogo y datos fueron ejecutadas en el branch temporal. No se ejecutó ANALYZE/VACUUM/REINDEX/CLUSTER.

## Limpieza

El branch temporal `br-green-cake-bdk7mlns` fue destruido al finalizar.

## Confirmación

**No se modificó ningún otro archivo del proyecto ni se ejecutaron escrituras en producción.**
