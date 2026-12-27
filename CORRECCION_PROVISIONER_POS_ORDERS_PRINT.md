# Corrección del provisioner — ciclo de impresión

## Causa raíz

La posición reportada por PostgreSQL correspondió al bloque agregado para crear la FK de `pos_orders.print_attempt_id`.

La expresión PL/pgSQL contenía:

```sql
p_schema_name || ''.pos_orders''
```

Ese texto es válido como contenido de una cadena SQL que necesita dobles comillas internas, pero no como expresión PL/pgSQL fuera de una cadena. En ese contexto, `''` inicia/termina literales y el punto aparece antes de un identificador válido, produciendo `syntax error at or near "."`.

La expresión correcta es:

```sql
p_schema_name || '.pos_orders'
```

## Corrección

Se modificó únicamente:

- `src/db/functions/provision_business_tenant.sql`
- línea 1262:
  - antes: `p_schema_name || ''.pos_orders''`
  - después: `p_schema_name || '.pos_orders'`

No se modificaron tablas, índices, restricciones, permisos, módulos ni procesos tributarios/financieros.

## Verificación estática

- El archivo tiene 197599 caracteres.
- Los tags dollar-quote aparecen balanceados.
- No queda `|| ''.` en el provisioner.
- La línea afectada contiene la concatenación correcta.
- Se conservó el bloque multitenant dinámico.

Una prueba dinámica no se ejecutó por restricción.

## Validación posterior segura

Antes de iniciar el backend:

1. Registrar un backup o diff autorizado.
2. Validar el archivo contra una base de desarrollo autorizada sin ejecutar migraciones control-plane.
3. Ejecutar la carga del provisioner en una sesión PostgreSQL aislada y autorizada.
4. Confirmar que el objeto `public.provision_business_tenant` se creó sin errores.
5. Confirmar que no se modificó `public` ni tenants existentes accidentalmente.
6. Probar el aprovisionamiento únicamente si existe autorización explícita para un tenant nuevo o entorno aislado.
7. Iniciar el backend y confirmar que el registro de la función ya no falla.
