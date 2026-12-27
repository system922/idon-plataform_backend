# Flujo seguro del cajón

## Alcance

Las acciones de apertura física, retiro para compras e ingreso extra quedan
asociadas a la identidad autenticada y a una sesión de caja del mismo negocio.
El cliente ya no declara el usuario, la sucursal ni el punto de emisión como
fuentes de autoridad.

## Autorización

`POST /auth/validate-jefe-caja` valida la clave dentro del tenant autenticado,
limita intentos y emite una autorización JWT de corta duración. El permiso se
vincula al usuario y negocio autenticados, tiene un identificador de un solo uso
y no acepta un nombre de esquema enviado por el cliente.

`POST /pos/cash-register/drawer-action` usa la sesión abierta del usuario para
retiros e ingresos. Si la caja ya fue cerrada, una reapertura accidental puede
quedar registrada contra la sesión cerrada del mismo usuario y día. La acción
no abre una sesión de caja nueva.

El retiro se registra primero como `withdrawal_pending`. Al regresar, el gasto
valida que la autorización pendiente pertenezca al mismo usuario y sesión,
crea el gasto y completa ese movimiento en una transacción. Un segundo intento
no puede completar el mismo retiro. Si la compra se cancela, la burbuja permite
resolver explícitamente el movimiento como `withdrawal_cancelled`; no se borra
el registro.

Los ingresos extra, el movimiento, su auditoría y el contexto de caja se guardan
en una transacción. El endpoint genérico de auditoría no puede crear egresos,
ingresos ni reaperturas del cajón.

## Arqueo

El cierre del servidor recalcula ventas, apertura, ingresos extra y gastos desde
la sesión; no usa los totales enviados por el navegador como autoridad. El
efectivo esperado incorpora apertura en efectivo, ventas e ingresos en efectivo
y resta los gastos; transferencia incorpora el saldo bancario inicial y los
ingresos/ventas por transferencia.

## Código relacionado

- Validación y grant temporal: [`src/routes/auth.js`](../../src/routes/auth.js).
- Registro transaccional y cierre: [`src/routes/cashRegister.js`](../../src/routes/cashRegister.js).
- Validación de grant: [`src/services/cashDrawerAuthorization.js`](../../src/services/cashDrawerAuthorization.js).
- Captura en el POS: [`OpenDrawerButton.js`](../../../idon-plataform/src/components/OpenDrawerButton.js)
  y [`GlobalExpenseBubble.js`](../../../idon-plataform/src/components/GlobalExpenseBubble.js)
  (repositorio frontend).
