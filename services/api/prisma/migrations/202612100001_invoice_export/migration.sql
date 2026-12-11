BEGIN;

CREATE FUNCTION guard.begin_invoice_export() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE member_id uuid;
BEGIN
  member_id := guard.lock_reviewer();
  IF member_id IS NULL OR NOT EXISTS (
    SELECT FROM public.memberships
    WHERE tenant_id = guard.tenant() AND id = member_id AND active AND role IN ('owner','admin')
  ) THEN
    RETURN false;
  END IF;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id)
    VALUES (guard.tenant(),guard.issuer(),guard.subject(),'invoice_export_page',guard.tenant());
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION guard.begin_invoice_export() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.begin_invoice_export() TO profitguard_app;

COMMIT;
