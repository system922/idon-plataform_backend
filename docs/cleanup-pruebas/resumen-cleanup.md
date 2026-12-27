# Resumen de limpieza: PRUEBAS

- Entorno: solo desarrollo, `rough-dream-84402529` /
  `br-steep-snow-bde2aul4` / `neondb`.
- Negocio eliminado de `public.businesses`: si.
- Esquema `tenant_pruebas` eliminado: si; contenia 62 tablas.
- Filas eliminadas: 1 negocio, 1 usuario, 1 business_user,
  1 business_owner, 10 business_modules, 32 business_features,
  1 suscripcion, 10 line items, 1 solicitud de registro y 1 refresh token.
- `migration_runs` de PRUEBAS: 0 filas; las 12 filas de otros negocios se
  preservaron.
- Usuario `manualusuarioprueba@gmail.com`: eliminado; solo tenia vinculo con
  PRUEBAS y no aparecia en `public.admin_users`.
- Otros cinco negocios y sus esquemas: intactos, verificados por conteos y
  snapshots dentro de la transaccion.
- `public.modules`, `public.features` y `public.admin_users`: intactas,
  confirmadas por conteos y fingerprints iguales.
- UI `/admin/businesses`: no verificada visualmente; no se abrio un host que
  no se pudo identificar como desarrollo. La fila ya no existe en la base
  `idon-control-dev`.
- No se uso `TRUNCATE`; la transaccion final se confirmo.

No se modifico nada en produccion. La limpieza se ejecuto solo en
`idon-control-dev`. Los otros negocios reales y sus esquemas permanecen
intactos. `public.modules`, `public.features` y `public.admin_users` no fueron
modificadas.
