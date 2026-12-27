# Diff contra el provisionador completo — tenant_system_design

## 1. Tablas

### Tablas faltantes en tenant_system_design

El provisionador declara estructuras que no existen en el tenant real:

- `branches`
- `warehouses`
- `emission_points`
- `sri_sequences`
- `user_branch_assignments`
- `cash_register_sessions`
- `product_stock`
- `tenant_provisioning_manifest`

También falta la capa de tablas nueva dependiente de módulos que no están en el tenant real, entre ellas:

- caja avanzada: `cash_register_journals`, `cash_register_journal_participants`
- compras: `purchase_orders`, `purchase_receipts`, `purchase_order_items_*`, `purchase_receipt_items_*`, `purchase_receipt_requests`
- inventario avanzado: `fifo_lots`, `stock_transfers`, `stock_transfer_items`, `raw_material_*`, `production_batches`, `production_batch_items`
- nómina: `employee_branch_assignments`, `employee_leaves`, `employee_payrolls`, `employee_payroll_details`, `employee_schedules`
- facturación avanzada: credit/debit notes, voids, remissions, reports, retentions
- agua: todas las tablas `water_*`
- módulos opcionales: delivery, tracking, appointments, reservations, ecommerce, notifications, retail, loyalty, queue

### Tablas producción-only

No se encontraron tablas comunes reales que no estén declaradas nominalmente por el provisionador entre las 44 tablas existentes. Debe validarse por diff exacto porque el provisionador puede usar nombres equivalentes con diferencias de estructura.

## 2. Columnas críticas

Las tablas críticas reales requieren las columnas nuevas siguientes:

| Tabla real | Columnas exigidas por provisionador | Estado |
|---|---|---|
| pos_orders | branch_id, emission_point_id, session_id, journey_id | Pendiente de diff columna por columna |
| cash_register_sessions | no existe en tenant | Tabla faltante completa |
| cash_register_openings | tabla existente | Validar branch_id/emission_point_id |
| cash_register_closing | tabla existente | Validar branch_id/emission_point_id |
| product_stock | no existe | Tabla faltante completa |
| warehouses | no existe | Tabla faltante completa |
| emission_points | no existe | Tabla faltante completa |
| sri_sequences | no existe | Tabla faltante completa |
| user_branch_assignments | no existe | Tabla faltante completa |

El CSV crítico existe y confirmó índices/constraints para productos, clientes, POS y caja. El diff exacto de todas las columnas no está cerrado por límite de salida.

## 3. Constraints

Tenant real tiene 104 constraints en el catálogo.

Faltantes confirmados por tabla ausente:

- todas las PK/FK/UNIQUE/CHECK de branches, warehouses, emission_points, sri_sequences, user_branch_assignments;
- constraints de cash_register_sessions;
- constraints de product_stock;
- UNIQES, FKs y CHECK del manifiesto no aplica al tenant real.

Nuevos candidatos del provisionador:

- `customers.document_number UNIQUE`;
- `products.code UNIQUE`;
- `cash_register_openings(date,user_id) UNIQUE`;
- CHECK de warehouses tipo/central;
- CHECK de locations product_stock;
- FK nuevas hacia branches/emission_points/sessions.

Duplicados candidatos en tenant_system_design: no hubo duplicados en la validación previa de las tres claves de la sesión E.

## 4. Índices

Tenant real tiene 145 índices en el catálogo.

CSV crítico de índices confirma 52 índices críticos. No se encontraron índices PARTIAL/EXPRESSION en las tablas críticas exportadas.

Índices faltantes por tablas ausentes:

- branches code;
- warehouses code CENTRAL;
- emission_points unique branch/code;
- sri_sequences emission/document;
- user_branch_assignments branch;
- cash_register_sessions user/open emission;
- product_stock product/warehouse/branch.

## 5. Triggers

Tenant real tiene 1 trigger:

- `daily_order_counter.update_daily_order_counter_updated_at`.

El provisionador declara triggers adicionales para:

- warehouse guard identity;
- active warehouse reference;
- central receipt warehouse;
- active transfer warehouses;
- product_stock warehouse guard.

Por tanto existen triggers faltantes en el tenant real.

## 6. Funciones

Tenant real tiene 2 funciones observadas:

- `get_next_order_number`;
- `update_updated_at_column`.

El provisionador crea funciones adicionales de warehouse guard y de provisioning. Debe verificarse que los nombres/overloads coincidan.

No se detectaron funciones SECURITY DEFINER en las funciones tenant.

## 7. Secuencias

Tenant real tiene 22 secuencias.

Resultado C3:

- 5 aligned;
- 17 never_used;
- 0 misaligned.

Secuencias faltantes frente al provisionador pueden incluir las de tablas ausentes, como branches, emission_points, sri_sequences y user_branch_assignments no usa secuencia propia. Se requiere validar por owner.

## 8. Datos base

| Elemento | Tenant real | Provisionador dividido |
|---|---|---|
| MATRIZ | Ausente | Debe crearse |
| 001 | Ausente | Debe crearse |
| CENTRAL | Ausente | Debe crearse |
| sri_sequences | Ausente | Debe inicializarse |
| manager | Ausente/no confirmado | Debe crearse |
| owner | No confirmado | Debe vincularse |
| creator in user_branch_assignments | Ausente | Debe crearse |
| schema_migrations | 3 versiones | Seed puede complementarse |

## 9. Estado de cierre

El diff nominal está cerrado con listas confirmadas, pero el diff exacto por columna/constraint/índice queda parcial por volumen. No se puede afirmar equivalencia estructural completa.
