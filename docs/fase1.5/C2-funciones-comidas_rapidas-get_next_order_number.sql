CREATE OR REPLACE FUNCTION tenant_comidas_rapidas.get_next_order_number()
 RETURNS integer LANGUAGE plpgsql
AS $function$
DECLARE v_number INTEGER; v_today DATE;
BEGIN
  v_today := (CURRENT_TIMESTAMP AT TIME ZONE 'America/Guayaquil')::DATE;
  INSERT INTO tenant_comidas_rapidas.daily_order_counter (order_date,last_number)
  VALUES (v_today,1)
  ON CONFLICT (order_date)
  DO UPDATE SET last_number = tenant_comidas_rapidas.daily_order_counter.last_number + 1
  RETURNING last_number INTO v_number;
  RETURN v_number;
END;
$function$
