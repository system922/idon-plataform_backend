CREATE OR REPLACE FUNCTION public.provision_business_tenant_structure(
  p_business_id UUID,
  p_schema_name TEXT,
  p_modules TEXT[]
) RETURNS TABLE(success BOOLEAN, message TEXT) AS $$
DECLARE
  v_request_id UUID;
  v_result JSONB;
BEGIN
  IF p_schema_name IS NULL
     OR p_schema_name !~ '^tenant_[A-Za-z0-9_]{1,56}$'
  THEN
    RETURN QUERY SELECT FALSE, 'Invalid tenant schema name';
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.businesses b
    WHERE b.id = p_business_id AND b.schema_name = p_schema_name
  ) THEN
    RETURN QUERY SELECT FALSE, 'Business and tenant schema do not match';
    RETURN;
  END IF;

  SELECT br.id
    INTO v_request_id
  FROM public.business_registration_requests br
  WHERE br.provisioned_business_id = p_business_id
     OR br.schema_name = p_schema_name
  ORDER BY br.requested_at DESC NULLS LAST
  LIMIT 1;

  IF v_request_id IS NULL
     AND current_setting('idon.migration_reconcile', TRUE) IS DISTINCT FROM 'on'
  THEN
    RETURN QUERY SELECT FALSE, 'Approved registration request not found';
    RETURN;
  END IF;

  v_result := public.provision_business_tenant_legacy(
    v_request_id,
    p_schema_name::VARCHAR,
    p_modules::VARCHAR[]
  );

  IF COALESCE((v_result->>'success')::BOOLEAN, FALSE) THEN
    RETURN QUERY SELECT TRUE, 'Tenant structure provisioned';
  ELSE
    RETURN QUERY SELECT FALSE, COALESCE(v_result->>'error', 'Structure provision failed');
  END IF;
END;
$$ LANGUAGE plpgsql;
