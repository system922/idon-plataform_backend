CREATE OR REPLACE FUNCTION tenant_comidas_rapidas.generate_order_number()
 RETURNS character varying LANGUAGE plpgsql
AS $function$
DECLARE v_order_number VARCHAR; v_year VARCHAR; v_month VARCHAR; v_day VARCHAR; v_counter INTEGER;
BEGIN
  v_year := TO_CHAR(CURRENT_DATE,'YYYY'); v_month := TO_CHAR(CURRENT_DATE,'MM'); v_day := TO_CHAR(CURRENT_DATE,'DD');
  SELECT COALESCE(MAX(CAST(SUBSTRING(order_number FROM '-([0-9]{4})$') AS INTEGER)),0)+1
  INTO v_counter FROM tenant_comidas_rapidas.purchase_orders
  WHERE order_number LIKE 'OC-' || v_year || v_month || v_day || '-%';
  v_order_number := 'OC-' || v_year || v_month || v_day || '-' || LPAD(v_counter::TEXT,4,'0');
  RETURN v_order_number;
END;
$function$
