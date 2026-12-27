# Water POS: sesión de caja y jornada

## Inspección previa

- `src/app.js:238` monta Water Distribution en `/api/water-distribution`.
- `src/routes/waterDistribution.js:145-155` protege tanto `POST /routes/:routeId/collect` como `POST /sales` con `cashContextMiddleware`.
- `src/middleware/cashContext.js:59-107` busca una sesión abierta de `cash_register_sessions` cuyo `opened_by` sea el usuario autenticado, valida sucursal y punto de emisión activos, devuelve 409 si no existe y publica el contexto en `req`.
- `src/controllers/waterDistributionController.js:3580-3604, 3740-3818` muestra que la liquidación de ruta no crea la orden; `collectRoute` sí crea `pos_orders`, partidas, pagos y `water_pos_sales`. Antes de este cambio, la orden y sus pagos no guardaban la sesión/jornada.
- `src/controllers/waterDistributionController.js:3927-4005, 4588-4728` muestra el flujo propio de `createSale`: resuelve productos, envases, descuentos, crédito y cuentas por cobrar, y hace sus propios INSERTs; no delega la venta en `saleService.createSale`.
- `src/services/saleService.js:266-293, 410-414, 427-525` sirve de referencia: bloquea la sesión abierta del usuario, resuelve sucursal, punto de emisión y jornada, y determina `draft` solo para crédito sin pago inmediato; con pago inmediato usa `paid`.
- `src/db/functions/provision_business_tenant.sql:1340-1362, 1576-1588` define `pos_orders` con sucursal, punto de emisión, `session_id` y `journey_id`, y `pos_payments` con `session_id`. `water_pos_sales` (`:1603-1616`) almacena `branch_id` y `emission_point_id`, pero no `session_id` ni `journey_id`; queda relacionado con la orden por `order_id`.
- `src/routes/cashRegister.js:2558, 2642-2715` es el flujo oficial de apertura: obtiene/crea la jornada y registra apertura, sesión y participante. `POST /api/pos/cash-register/opening` es el endpoint montado en `src/app.js:230`.

`POST /routes/:routeId/settle` solo liquida la ruta; el cobro posterior (`/collect`) es el que crea la venta/orden.

## Causa y corrección

El middleware ya impedía vender sin caja abierta, pero el controlador Water ignoraba el contexto de caja al insertar la orden y el pago. Por eso una orden podía quedar con `session_id` y `journey_id` nulos aunque la solicitud hubiera pasado por la validación de sesión.

Ahora `lockOpenWaterCashSession` vuelve a resolver y bloquea la sesión abierta del usuario dentro de la transacción. Valida que la sucursal y el punto de emisión sigan activos, y devuelve 409 si no hay sesión o si la sesión no tiene jornada. Ambos flujos (`createSale` y `collectRoute`) usan esa sesión como fuente de `branch_id`, `emission_point_id`, `session_id` y `journey_id`; los pagos `pos_payments` también guardan `session_id`.

`createSale` calcula el estado comercial con la semántica de `saleService`: venta normal o crédito con pago inicial positivo => `paid`; crédito sin pago inicial => `draft`. El estado independiente de `water_pos_sales` continúa reflejando si queda saldo por cobrar (`pending`/`paid`). El flujo legacy `standalone` sigue escribiendo en `water_sales`, que no es `pos_orders`; el flujo compartido de PRUEBA FINAL crea `pos_orders`.

Antes del cambio, Water marcaba como `draft` cualquier crédito, incluso si tenía pago inicial; solo lo promovía a `paid` cuando el saldo por cobrar llegaba a cero. Por eso `261225-004` debe revisarse contra sus pagos y factura antes de corregirlo.

## Reparación de `261225-003` y revisión de `261225-004`

No se ejecutó SQL ni se consultó/modificó la base de datos. `261225-003` ya consta como `paid` y con factura autorizada: **no se debe reintentar la venta**. Reintentar puede duplicar orden/factura y volver a procesar inventario/envases. Solo se debe enlazar la orden y sus pagos a la sesión ya existente que corresponda.

Primero identifica y confirma manualmente la sesión de Caja 2 que estuvo abierta para el mismo usuario, sucursal y punto de emisión `2` en el momento de la venta. La consulta lista sesiones candidatas; no elijas simplemente la más reciente:

```sql
SELECT o.id AS order_id, o.order_number, o.created_by, o.branch_id,
       o.emission_point_id, o.status AS order_status, o.created_at,
       s.id AS session_id, s.journey_id, s.opened_by, s.status AS session_status,
       s.branch_id AS session_branch_id, s.emission_point_id AS session_emission_point_id,
       s.opened_at, s.closed_at
FROM tenant_prueba_final.pos_orders o
LEFT JOIN tenant_prueba_final.cash_register_sessions s
  ON s.opened_by = o.created_by
 AND s.branch_id = o.branch_id
 AND s.emission_point_id = 2
WHERE o.order_number = '261225-003'
ORDER BY s.opened_at;
```

Después de confirmar que el UUID elegido corresponde a la sesión correcta, reemplaza el UUID cero del siguiente bloque. Es idempotente: vuelve a ejecutarlo sin duplicar registros ni alterar importes o estado comercial. Valida usuario, sucursal, punto de emisión y jornada antes de actualizar.

```sql
BEGIN;

DO $repair$
DECLARE
  v_order RECORD;
  v_session RECORD;
  v_session_id UUID := '00000000-0000-0000-0000-000000000000'; -- reemplazar por la sesión confirmada
BEGIN
  SELECT id, created_by, branch_id, emission_point_id, status
    INTO v_order
  FROM tenant_prueba_final.pos_orders
  WHERE order_number = '261225-003'
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No existe la orden 261225-003';
  END IF;
  IF v_order.status <> 'paid' THEN
    RAISE EXCEPTION 'La orden 261225-003 no está paid; revisar pagos antes de reparar';
  END IF;
  IF v_order.created_by IS NULL OR v_order.branch_id IS NULL
     OR v_order.emission_point_id IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'La orden no tiene el usuario/sucursal/punto de emisión esperados';
  END IF;

  SELECT id, journey_id, opened_by, branch_id, emission_point_id, status
    INTO v_session
  FROM tenant_prueba_final.cash_register_sessions
  WHERE id = v_session_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No existe la sesión indicada; no se cambió la orden';
  END IF;
  IF v_session.opened_by IS DISTINCT FROM v_order.created_by
     OR v_session.branch_id IS DISTINCT FROM v_order.branch_id
     OR v_session.emission_point_id IS DISTINCT FROM v_order.emission_point_id
     OR v_session.journey_id IS NULL THEN
    RAISE EXCEPTION 'La sesión no corresponde a la orden o no tiene jornada';
  END IF;

  UPDATE tenant_prueba_final.pos_orders
  SET session_id = v_session.id,
      journey_id = v_session.journey_id,
      branch_id = v_session.branch_id,
      emission_point_id = v_session.emission_point_id,
      updated_at = NOW()
  WHERE id = v_order.id
    AND (session_id IS DISTINCT FROM v_session.id
      OR journey_id IS DISTINCT FROM v_session.journey_id
      OR branch_id IS DISTINCT FROM v_session.branch_id
      OR emission_point_id IS DISTINCT FROM v_session.emission_point_id);

  UPDATE tenant_prueba_final.pos_payments
  SET session_id = v_session.id
  WHERE order_id = v_order.id
    AND session_id IS DISTINCT FROM v_session.id;

  UPDATE tenant_prueba_final.water_pos_sales
  SET branch_id = v_session.branch_id,
      emission_point_id = v_session.emission_point_id
  WHERE order_id = v_order.id
    AND (branch_id IS DISTINCT FROM v_session.branch_id
      OR emission_point_id IS DISTINCT FROM v_session.emission_point_id);
END
$repair$;

COMMIT;
```

Si no existe sesión candidata, abre Caja 2 mediante el flujo normal de caja para el usuario/sucursal/punto de emisión correctos (`POST /api/pos/cash-register/opening`) con el monto inicial y fecha de negocio confirmados. Ese flujo crea la jornada, el registro de apertura, la sesión y la participación de caja; no insertes una sesión directamente por SQL. Luego confirma su UUID y ejecuta el bloque de reparación. Si la apertura histórica no puede hacerse por las reglas de caja cerrada, escálalo para una reparación auditada; no enlaces la venta a una sesión arbitraria.

Para `261225-004`, conservar `pos_orders.status = 'draft'`: es una venta a crédito y la factura autorizada no significa que se haya cobrado. Verifica que exista una cuenta por cobrar pendiente por $6 con el `due_date` acordado. Si no existe, créala con el plazo confirmado; no inventes una fecha ni marques la orden como `paid`. Al cobrar el 100% por el flujo normal de CT-01A, la lógica de cobros puede promover la orden a `paid`.

```sql
SELECT o.id AS order_id, o.order_number, o.status AS order_status,
       o.customer_id, o.customer_name, o.total, o.branch_id,
       o.emission_point_id, o.session_id, o.journey_id,
       w.id AS water_sale_id, i.status AS invoice_status,
       ar.id AS receivable_id, ar.amount, ar.paid_amount, ar.balance,
       ar.due_date, ar.status AS receivable_status
FROM tenant_prueba_final.pos_orders o
JOIN tenant_prueba_final.water_pos_sales w ON w.order_id = o.id
LEFT JOIN tenant_prueba_final.einvoices i ON i.order_id = o.id
LEFT JOIN tenant_prueba_final.accounts_receivable ar
  ON ar.source_type = 'water_pos_sale' AND ar.source_id = w.id
WHERE o.order_number = '261225-004';
```

Si la consulta confirma que no existe cuenta por cobrar, reemplaza `NULL` por el `due_date` confirmado en `v_due_date` y ejecuta el bloque. El bloque es idempotente: inserta una cuenta pendiente de $6 si falta; si ya existe, solo completa el plazo cuando los importes siguen íntegros y pendientes. Se detiene para revisión si encuentra importes, pagos o estados distintos. No cambia el estado de la orden ni altera facturas o pagos.

```sql
BEGIN;

DO $repair$
DECLARE
  v_order RECORD;
  v_water_sale RECORD;
  v_receivable RECORD;
  v_due_date DATE := NULL; -- reemplazar por el due_date confirmado
BEGIN
  IF v_due_date IS NULL THEN
    RAISE EXCEPTION 'Confirma el due_date contractual antes de reparar 261225-004';
  END IF;

  SELECT id, order_number, status, customer_name, total, branch_id,
         emission_point_id, session_id
    INTO v_order
  FROM tenant_prueba_final.pos_orders
  WHERE order_number = '261225-004'
  FOR UPDATE;

  IF NOT FOUND OR v_order.status <> 'draft' THEN
    RAISE EXCEPTION 'La orden no existe o ya no está draft; revisar antes de reparar';
  END IF;
  IF v_order.total IS DISTINCT FROM 6 THEN
    RAISE EXCEPTION 'El total de 261225-004 no es $6; confirmar el saldo antes de reparar';
  END IF;

  SELECT id, customer_id
    INTO v_water_sale
  FROM tenant_prueba_final.water_pos_sales
  WHERE order_id = v_order.id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No existe water_pos_sales para la orden 261225-004';
  END IF;

  SELECT id, amount, paid_amount, balance, status
    INTO v_receivable
  FROM tenant_prueba_final.accounts_receivable
  WHERE source_type = 'water_pos_sale' AND source_id = v_water_sale.id
  FOR UPDATE;

  IF FOUND THEN
    IF v_receivable.amount <> 6 OR v_receivable.paid_amount <> 0
       OR v_receivable.balance <> 6 OR v_receivable.status <> 'pending' THEN
      RAISE EXCEPTION 'La cuenta existente no es una deuda íntegra de $6; revisar pagos y saldo';
    END IF;

    UPDATE tenant_prueba_final.accounts_receivable
    SET due_date = v_due_date,
        updated_at = NOW()
    WHERE id = v_receivable.id
      AND due_date IS DISTINCT FROM v_due_date;
  ELSE
    INSERT INTO tenant_prueba_final.accounts_receivable
      (order_number, customer_id, customer_name, amount, paid_amount, balance,
       issue_date, due_date, status, description, branch_id, emission_point_id,
       session_id, source_type, source_id)
    VALUES
      (v_order.order_number, v_water_sale.customer_id, v_order.customer_name,
       6, 0, 6, CURRENT_DATE, v_due_date, 'pending',
       'Venta distribución de agua', v_order.branch_id, v_order.emission_point_id,
       v_order.session_id, 'water_pos_sale', v_water_sale.id);
  END IF;
END
$repair$;

COMMIT;
```

## Validación

- `node --check` pasó para `waterDistributionController.js`, `waterSaleContext.js`, `waterSaleContext.test.js` y `water-agua.test.js`.
- Pasaron las pruebas focalizadas de sesión/estado (`waterSaleContext.test.js`, 4/4) y la aserción de integración de Water POS (`water-agua.test.js`, 1/1).
- En la ejecución completa de `water-agua.test.js` hubo un fallo preexistente en el mock de `water debt uses createReceivable and payment uses CT-01A`: no contempla la consulta a `cash_central_boxes`. No está relacionado con los cambios de Water POS y no se modificó esa prueba/código.
