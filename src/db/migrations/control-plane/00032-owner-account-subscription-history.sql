-- Record subscription and contracted-module changes for the owner account.
-- Existing rows are not backfilled; this begins capturing changes after migration.
CREATE TABLE IF NOT EXISTS public.subscription_change_history (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     UUID,
  subscription_id UUID NOT NULL,
  entity_type     VARCHAR(30) NOT NULL,
  entity_id       UUID,
  event_type      VARCHAR(30) NOT NULL,
  previous_data   JSONB,
  current_data    JSONB,
  created_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscription_change_history_business_time
  ON public.subscription_change_history (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_subscription_change_history_subscription_time
  ON public.subscription_change_history (subscription_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.record_subscription_row_change()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.subscription_change_history
      (business_id, subscription_id, entity_type, entity_id, event_type, current_data)
    VALUES
      (NEW.business_id, NEW.id, 'subscription', NEW.id, 'created', to_jsonb(NEW));
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF to_jsonb(OLD) IS NOT DISTINCT FROM to_jsonb(NEW) THEN
      RETURN NEW;
    END IF;
    INSERT INTO public.subscription_change_history
      (business_id, subscription_id, entity_type, entity_id, event_type, previous_data, current_data)
    VALUES
      (NEW.business_id, NEW.id, 'subscription', NEW.id, 'updated', to_jsonb(OLD), to_jsonb(NEW));
    RETURN NEW;
  END IF;

  INSERT INTO public.subscription_change_history
    (business_id, subscription_id, entity_type, entity_id, event_type, previous_data)
  VALUES
    (OLD.business_id, OLD.id, 'subscription', OLD.id, 'deleted', to_jsonb(OLD));
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_subscription_module_change()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_subscription_id UUID;
  v_business_id UUID;
  v_module_id UUID;
  v_module_code TEXT;
  v_module_name TEXT;
  v_event_type VARCHAR(30);
  v_previous_data JSONB;
  v_current_data JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_subscription_id := NEW.subscription_id;
    v_module_id := NEW.module_id;
    v_event_type := 'module_added';
    v_current_data := to_jsonb(NEW);
  ELSIF TG_OP = 'UPDATE' THEN
    IF to_jsonb(OLD) IS NOT DISTINCT FROM to_jsonb(NEW) THEN
      RETURN NEW;
    END IF;
    v_subscription_id := NEW.subscription_id;
    v_module_id := NEW.module_id;
    v_event_type := 'module_updated';
    v_previous_data := to_jsonb(OLD);
    v_current_data := to_jsonb(NEW);
  ELSE
    v_subscription_id := OLD.subscription_id;
    v_module_id := OLD.module_id;
    v_event_type := 'module_removed';
    v_previous_data := to_jsonb(OLD);
  END IF;

  SELECT business_id
    INTO v_business_id
    FROM public.subscriptions
   WHERE id = v_subscription_id;

  SELECT code, name
    INTO v_module_code, v_module_name
    FROM public.modules
   WHERE id = v_module_id;

  IF v_previous_data IS NOT NULL THEN
    v_previous_data := v_previous_data || jsonb_build_object(
      'module_code', v_module_code,
      'module_name', v_module_name
    );
  END IF;
  IF v_current_data IS NOT NULL THEN
    v_current_data := v_current_data || jsonb_build_object(
      'module_code', v_module_code,
      'module_name', v_module_name
    );
  END IF;

  INSERT INTO public.subscription_change_history
    (business_id, subscription_id, entity_type, entity_id, event_type, previous_data, current_data)
  VALUES
    (v_business_id, v_subscription_id, 'module', v_module_id, v_event_type, v_previous_data, v_current_data);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_subscription_row_change_history ON public.subscriptions;
CREATE TRIGGER trg_subscription_row_change_history
AFTER INSERT OR UPDATE OR DELETE ON public.subscriptions
FOR EACH ROW EXECUTE FUNCTION public.record_subscription_row_change();

DROP TRIGGER IF EXISTS trg_subscription_module_change_history ON public.subscription_line_items;
CREATE TRIGGER trg_subscription_module_change_history
AFTER INSERT OR UPDATE OR DELETE ON public.subscription_line_items
FOR EACH ROW EXECUTE FUNCTION public.record_subscription_module_change();
