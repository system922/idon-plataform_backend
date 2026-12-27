CREATE OR REPLACE FUNCTION tenant_caelum_coffee.next_daily_order_number()
 RETURNS text
 LANGUAGE plpgsql
AS $function$
DECLARE today DATE := CURRENT_DATE; next_num INTEGER;
BEGIN
  INSERT INTO tenant_caelum_coffee.daily_order_counter (order_date,last_number)
  VALUES (today,1)
  ON CONFLICT (order_date)
  DO UPDATE SET last_number = tenant_caelum_coffee.daily_order_counter.last_number + 1
  RETURNING last_number INTO next_num;
  RETURN LPAD(next_num::TEXT,4,'0');
END;
$function$
