# Resumen de limpieza: ODONTO SMART

- Entorno: solo desarrollo, `rough-dream-84402529` / `br-steep-snow-bde2aul4`.
- Negocio eliminado de `public.businesses`: si.
- Esquema `tenant_odonto_smart` eliminado: si; contenia 85 tablas.
- Filas eliminadas: 1 negocio, 1 business_user, 4 business_modules,
  14 business_features, 1 suscripcion, 4 line_items y 5 filas de historial
  generadas por triggers dentro de la transaccion.
- `migration_runs`: se eliminaron 3 filas de ODONTO SMART con autorizacion
  explicita; las 14 filas de los otros negocios quedaron intactas.
- `business_owners`: el perfil global del usuario se preservo; la tabla no tiene
  relacion por `business_id`.
- Otros seis tenants copiados intactos. Tambien se preservo el negocio adicional
  `PRUEBAS` (`tenant_pruebas`).
- `public.modules`, `public.features` y `public.admin_users`: intactas,
  confirmadas por conteo y fingerprint.
- Error de barra lateral del dueño: no se pudo confirmar en una sesion
  autenticada del navegador. La relacion de negocio fue eliminada, pero falta
  validar la pantalla con una cuenta de dueño.
- Produccion: sin conexiones ni escrituras.
- `TRUNCATE`: no se uso.
