# Bloqueadores exhaustivos — `tenant_system_design` (parcial)

## Decisión

**No está listo para aplicar el provisionador; la sesión queda parcial.** No se pudo consultar el tenant en el branch permitido: `tenant_system_design` no existe en `idon-control-dev` / `br-steep-snow-bde2aul4`. No se consultó producción ni se creó o modificó un branch. La evidencia existente es un snapshot histórico incompleto.

## Bloqueadores y verificaciones

1. **Estructura POS divergente:** en el CSV histórico de columnas, `pos_orders` no contiene 17 columnas declaradas por el provisionador, incluidas `branch_id`, `emission_point_id`, `session_id` y campos de recuperación de impresión. Tres FKs y tres CHECK relacionados tampoco constan en el CSV histórico de constraints.
2. **Tablas base ausentes en el inventario histórico:** `branches`, `warehouses`, `emission_points`, `sri_sequences`, `user_branch_assignments`, `cash_register_sessions`, `product_stock` y `tenant_provisioning_manifest`. Confirmar módulo/condición efectiva antes de determinar el alcance exacto de la aplicación.
3. **NOT NULL sin default:** las dos columnas ausentes identificadas en `pos_orders` con NOT NULL (`print_status`, `print_retry_count`) tienen defaults en el provisionador. No son bloqueadores de backfill por sí solas. No se puede evaluar exhaustivamente tablas/columnas no cubiertas por el CSV crítico.
4. **CHECK:** los CHECK de estado/consistencia de impresión y contador de reintentos no están en el snapshot. Sin lectura de datos actuales no se puede confirmar si los históricos cumplen.
5. **FK y huérfanos:** el CSV histórico reporta cero huérfanos para cuatro verificaciones, pero no cubre las nuevas FKs hacia sucursales, puntos de emisión, empleados o sesiones. Esas validaciones siguen pendientes.
6. **UNIQUE:** el snapshot histórico muestra constraints UNIQUE para clientes/documento, productos/código y apertura de caja; el informe previo indicó cero duplicados en tres candidatos. `E-duplicados-system_design.csv` está vacío salvo encabezado, así que el resultado no se puede revalidar desde los artefactos actuales.
7. **Cobertura incompleta de constraints e índices:** los CSV disponibles contienen 32 constraints y 52 índices frente a los totales históricos reportados de 104 y 145. No es posible cerrar faltantes, producción-only ni diferencias globales.
8. **Migraciones:** el snapshot contiene tres versiones, iguales a las tres versiones insertadas por el seed actual: `core_00001-add-pos-order-inventory-processed-at`, `core_00002-create-receivable-payments`, `einvoicing_00001-add-p12-base64`. No se ha certificado compatibilidad de esquema/efectos ni el inventario actual del tenant.
9. **Secuencias:** el CSV C3 histórico reporta 5 alineadas, 17 nunca usadas y 0 desalineadas. Es una evidencia histórica; no se pudo revalidar en el branch disponible.
10. **Funciones y contratos:** los metadatos históricos reportan `get_next_order_number` y `update_updated_at_column`, ambas `SECURITY DEFINER = false`; el inventario no demuestra equivalencia de cuerpos ni cubre todas las funciones del provisionador.

## Siguiente paso necesario

Solicitar o preparar explícitamente un branch de Neon autorizado que contenga únicamente el estado de referencia de `tenant_system_design`. Sin crear/cambiar branches en esta sesión, exportar desde allí columnas completas, constraints, índices, funciones, secuencias y las consultas de validación de datos necesarias. Después completar el diff y repetir validaciones de CHECK, UNIQUE y huérfanos antes de decidir una aplicación piloto.
