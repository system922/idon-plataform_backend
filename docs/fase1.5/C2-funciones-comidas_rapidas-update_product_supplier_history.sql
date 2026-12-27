CREATE OR REPLACE FUNCTION tenant_comidas_rapidas.update_product_supplier_history()
 RETURNS trigger LANGUAGE plpgsql
AS $function$
BEGIN
  INSERT INTO tenant_comidas_rapidas.product_supplier_history (product_id,supplier_id,last_unit_cost,last_order_date,total_orders,updated_at)
  VALUES (NEW.product_id,(SELECT supplier_id FROM tenant_comidas_rapidas.purchase_receipts WHERE id=NEW.receipt_id),NEW.unit_cost,CURRENT_TIMESTAMP,1,CURRENT_TIMESTAMP)
  ON CONFLICT (product_id,supplier_id) DO UPDATE SET
    last_unit_cost=EXCLUDED.last_unit_cost,last_order_date=EXCLUDED.last_order_date,
    total_orders=product_supplier_history.total_orders+1,updated_at=CURRENT_TIMESTAMP;
  RETURN NEW;
END;
$function$
