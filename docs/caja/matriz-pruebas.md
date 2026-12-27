# Matriz de pruebas del cajón

## Automatizadas

Ejecutar desde el backend:

```powershell
node --test test/cash-drawer-authorization.test.js test/cash-journal-context.test.js
```

La prueba de autorización verifica el propósito del token, la firma y que no
pueda trasladarse entre usuarios o negocios. Las pruebas del contexto de caja
cubren selección de sesión, contexto de sucursal/punto y rechazo sin sesión.
La prueba de integración con base tenant no se ejecutó por la discrepancia del
destino Neon descrita en `operacion-dev.md`.

## Validación manual en desarrollo

Realizar con cuentas de prueba y datos reversibles:

| Rol | Con sesión abierta | Sin sesión abierta |
|---|---|---|
| Cajero | Abrir cajón, crear ingreso extra y completar un retiro | Solo puede registrar reapertura accidental si cerró caja ese día |
| Administrador del negocio | Solo registra movimientos en su propia sesión | No puede asociar ingresos/retiros a la sesión de otro usuario |
| Propietario | Mismo alcance de sesión para movimientos; no se permite sobrescribir sucursal/punto desde el cliente | Reapertura solo contra una sesión propia cerrada ese día |

Para cada rol, comprobar que el movimiento, el gasto/ingreso, la auditoría y el
cierre coincidan por sesión, sucursal y punto. Repetir el envío del mismo retiro
y de la misma autorización; ambos deben rechazarse sin duplicar registros.
Intentar cerrar la caja con un retiro pendiente: debe rechazarse hasta completar
el gasto o cancelarlo explícitamente.

No se ejecutaron pruebas HTTP con cuentas/tenant reales porque el destino Neon
de desarrollo sigue sin identificarse inequívocamente. No usar credenciales de
producción para desbloquear esta validación.
