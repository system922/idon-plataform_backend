# Operación de caja en desarrollo

## Secuencia de prueba

1. Abrir una sesión de caja en un negocio de pruebas.
2. Validar la clave del jefe de caja desde el modal.
3. Probar un ingreso extra en efectivo y otro por transferencia; comprobar sus
   métodos y referencias de sesión.
4. Probar retiro para compra; confirmar que queda pendiente y completar una sola
   vez el gasto al regresar. Si se cancela la compra, registrar su cancelación;
   el cierre debe bloquearse mientras el retiro siga pendiente.
5. Cerrar caja y comprobar que el arqueo incluye apertura, ventas, extras y
   egresos de esa sesión.
6. Repetir con usuario distinto y verificar que no pueda usar el movimiento
   pendiente de la primera sesión.
7. Probar la reapertura accidental después del cierre; debe dejar auditoría y
   asociarse al último cierre propio del día, sin reabrir la sesión.

## Estado de ejecución

La inspección de código y pruebas automatizadas locales son válidas para esta
implementación. La migración no se ejecutó y no se escribieron datos en Neon.
Antes de una prueba HTTP se debe identificar una rama de desarrollo cuyo nombre,
estado y configuración no indiquen producción. El proyecto indicado coincide
con el ID de desarrollo comunicado, pero Neon lo identifica como rama primaria
`production`; por seguridad, la validación real queda bloqueada.

No se hizo build. No se modificaron estilos ni navegación del sidebar, no se
ejecutaron operaciones `DELETE`/`TRUNCATE` y no se tocaron tablas públicas de
módulos o funcionalidades.
