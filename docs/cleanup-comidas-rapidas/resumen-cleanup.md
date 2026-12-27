# Resumen de limpieza: DEMO IDON V1

- Entorno: solo desarrollo, `rough-dream-84402529` /
  `br-steep-snow-bde2aul4`.
- Negocio eliminado de `public.businesses`: si.
- Esquema `tenant_comidas_rapidas` eliminado: si; contenia 96 tablas.
- Filas eliminadas: 1 negocio, 1 business_user, 12 business_modules,
  39 business_features, 1 suscripcion, 11 line_items, 2 migration_runs y
  12 filas de historial temporal generadas por triggers.
- No quedan referencias publicas por `business_id`; la solicitud de registro
  historica permanece con `provisioned_business_id = NULL`.
- Perfil global de `business_owners` preservado; no esta asociado por
  `business_id`. Se preservaron 4 filas de `audit_logs`.
- Los cinco negocios reales indicados permanecen intactos; tambien el negocio
  adicional `PRUEBAS` (`tenant_pruebas`).
- `public.modules`, `public.features` y `public.admin_users`: intactas,
  confirmadas por conteo y fingerprint.
- UI `/admin/businesses`: el usuario confirmo manualmente que
  `DEMO IDON V1` ya no aparece al entrar como dueño.
- Produccion: sin conexiones ni escrituras. `TRUNCATE`: no se uso.
