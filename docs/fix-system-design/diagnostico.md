# Diagnostico: SYSTEM DESIGN no visible para Jefferson de desarrollo

Fecha: 2026-12-22T15:23:39.629Z.
Destino validado: proyecto rough-dream-84402529, branch br-steep-snow-bde2aul4, base neondb.

## Causa
- En produccion, SYSTEM DESIGN (slug system-design, schema tenant_system_design) estaba relacionado en public.business_users con p03983067@gmail.com.
- El usuario de desarrollo system.design.ec@gmail.com tiene un UUID distinto. La lista de clientes agrupa negocios por business_users.user_id y solo incluye enlaces is_owner=true; faltaba el enlace de desarrollo.
- El perfil de system.design.ec@gmail.com ya existe en public.business_owners; esa tabla es un perfil global por user_id, no tiene business_id.
- public.businesses no tiene columna owner_user_id; por tanto, ese UPDATE no aplica.
- El endpoint GET /api/admin/clients usa public.business_users.is_owner para asociar negocios a los perfiles de public.business_owners.

## Estado antes del cambio
- El usuario de desarrollo tenia tres negocios vinculados: DEMO IDON V1, ODONTO SMART y PRUEBA FINAL.
- SYSTEM DESIGN tenia su enlace de propietario hacia el usuario de produccion p03983067@gmail.com.
- No se detectaron cambios necesarios en esquemas tenant, modules ni features.
