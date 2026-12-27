# Modulos activos: `tenant_system_design`

## Fuente y alcance

Consulta de solo lectura al branch temporal `validacion-fase32-20261222-0851` (`br-patient-night-aie1i6e7`), creado desde el branch padre de produccion `br-winter-forest-aifksap7`; PostgreSQL 17.12. La consulta de `public.businesses` se filtro por `schema_name = 'tenant_system_design'` y la relacion de modulos por ese mismo negocio.

El negocio `7d90b4fc-baf0-4af0-8633-886cdcfabb3b` esta activo. Los siete registros de `public.business_modules` asociados estan activos desde `2026-11-04`; no tienen fecha de desactivacion.

## Modulos activos

| Codigo | Nombre |
|---|---|
| `accounting` | Contabilidad |
| `core` | Centro de Control |
| `crm` | CRM Clientes |
| `einvoicing` | Facturacion Electronica |
| `inventory` | Inventario |
| `pos` | Punto de Venta |
| `reports` | Reportes |

La lista ordenada que el provisionador v3 compararia con el manifiesto es:

```text
{accounting,core,crm,einvoicing,inventory,pos,reports}
```

La resolucion de dependencias del provisionador no agrega modulos nuevos a este conjunto: `accounting` ya tiene `einvoicing`, y `einvoicing` ya cuenta con `pos`.

## Estado estructural observado

- Tablas base presentes en el tenant: **44**.
- `tenant_provisioning_manifest`: **ausente**.
- Version del provisionador actual en `provision_business_tenant.sql`: **3**.
- Firma estructural calculada como solo lectura para el schema actual: `82ba8e08504a42b35a2de74a2f52e679` (849 entradas de catalogo). Es solo una linea base del schema incompleto; **no** es la firma objetivo ni debe insertarse en un manifiesto.

`crm`, `reports` y las tablas principales de `accounting` existen, pero esto no implica que sus columnas, constraints e indices esten reconciliados. Los faltantes de estructura se detallan en `tablas-faltantes-por-modulo.md`; la base para la seleccion de modulos es `public.business_modules`, no una inferencia desde las tablas existentes.

## Nota de alcance de la consulta

Durante la revision de FKs se ejecuto una consulta de `pg_constraint` filtrada por nombres de constraint, pero sin filtrar correctamente el schema de la tabla local; devolvio metadatos de constraints homonimos de otros schemas. Esos resultados no se usaron. La conclusion sobre las dos FKs se basa en una consulta posterior limitada a `tenant_system_design`; no se seleccionaron filas de negocio de otros tenants. Se registra como una desviacion del requisito de aislamiento de consultas.
