# Cambios aplicados: SYSTEM DESIGN

- Insercion puntual de una fila en public.business_users para business_id SYSTEM DESIGN y user_id system.design.ec@gmail.com.
- role_id resuelto en desarrollo por roles.code = owner; is_owner=true e is_active=true para satisfacer la consulta de la lista de clientes.
- INSERT ... ON CONFLICT (business_id, user_id) DO NOTHING; 1 fila insertada.
- public.business_owners: sin cambios; el perfil del usuario de desarrollo ya existia y la tabla no tiene business_id.
- public.businesses: sin cambios; no existe owner_user_id en su esquema actual.
- Se preservo el enlace existente de p03983067@gmail.com y no se modificaron otros usuarios/negocios.
- No se modificaron tablas, columnas, esquemas tenant, modules ni features.

## Alcance verificado
Las huellas de business_owners, businesses, los enlaces business_users de otros negocios y los demas enlaces de SYSTEM DESIGN permanecieron iguales durante la transaccion. Las huellas de modules/features y el catalogo de columnas publicas tambien permanecieron iguales.
