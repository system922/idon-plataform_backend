CREATE OR REPLACE FUNCTION tenant_caelum_coffee.get_next_order_number(p_date date)
 RETURNS integer
 LANGUAGE plpgsql
AS $function$
DECLARE v_number INTEGER;
BEGIN
  INSERT INTO tenant_caelum_coffee.daily_order_counter (order_date,last_number)
  VALUES (p_date,1)
  ON CONFLICT (order_date)
  DO UPDATE SET last_number = tenant_caelum_coffee.daily_order_counter.last_number + 1
  RETURNING last_number INTO v_number;
  RETURN v_number;
END;
$function$
