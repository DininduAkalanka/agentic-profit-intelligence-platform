-- A marker of everything the price pages read, per workspace (docs/18). Every change to an approved revision,
-- an invoice line, an alert decision, a supplier or a product replaces it with a new random value, in the same
-- transaction as the change. The API reuses a computed price page only while the marker it read is unchanged, so a
-- reused page is never older than the data. Random values never repeat, even after a restore.
CREATE TABLE public.price_versions (
  tenant_id uuid PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE ON UPDATE CASCADE,
  token uuid NOT NULL
);

ALTER TABLE public.price_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrations ON public.price_versions TO profitguard_owner USING (true) WITH CHECK (true);
CREATE POLICY tenant_read ON public.price_versions FOR SELECT TO profitguard_app
  USING (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IS NOT NULL);
-- The application only reads the marker. The triggers below are the only writers.
GRANT SELECT ON public.price_versions TO profitguard_app;

CREATE FUNCTION guard.touch_prices() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    UPDATE public.price_versions SET token = gen_random_uuid();
  ELSE
    INSERT INTO public.price_versions(tenant_id, token)
      SELECT tenant_id, gen_random_uuid() FROM (SELECT DISTINCT tenant_id FROM changed) workspaces
      -- A workspace being deleted takes its marker with it; it needs no new one.
      WHERE EXISTS (SELECT FROM public.organizations o WHERE o.id = workspaces.tenant_id)
    ON CONFLICT (tenant_id) DO UPDATE SET token = excluded.token;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION guard.touch_prices() FROM PUBLIC;

-- One statement-level trigger per table and event: a whole import or approval replaces the marker once.
DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['invoice_revisions','invoice_lines','alert_decisions','suppliers','products']
  LOOP
    EXECUTE format('CREATE TRIGGER prices_inserted AFTER INSERT ON public.%I REFERENCING NEW TABLE AS changed
      FOR EACH STATEMENT EXECUTE FUNCTION guard.touch_prices()', relation_name);
    EXECUTE format('CREATE TRIGGER prices_updated AFTER UPDATE ON public.%I REFERENCING NEW TABLE AS changed
      FOR EACH STATEMENT EXECUTE FUNCTION guard.touch_prices()', relation_name);
    EXECUTE format('CREATE TRIGGER prices_deleted AFTER DELETE ON public.%I REFERENCING OLD TABLE AS changed
      FOR EACH STATEMENT EXECUTE FUNCTION guard.touch_prices()', relation_name);
    EXECUTE format('CREATE TRIGGER prices_truncated AFTER TRUNCATE ON public.%I
      FOR EACH STATEMENT EXECUTE FUNCTION guard.touch_prices()', relation_name);
  END LOOP;
END $$;

INSERT INTO public.price_versions(tenant_id, token) SELECT id, gen_random_uuid() FROM public.organizations;
