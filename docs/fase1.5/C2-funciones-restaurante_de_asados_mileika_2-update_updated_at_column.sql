CREATE OR REPLACE FUNCTION tenant_restaurante_de_asados_mileika_2.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN NEW.updated_at=CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil'; RETURN NEW; END;
$function$
