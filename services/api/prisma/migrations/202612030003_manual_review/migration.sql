BEGIN;

CREATE TABLE public.manual_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  state text NOT NULL DEFAULT 'needs_review' CHECK (state IN ('needs_review','approved','rejected')),
  invoice_number varchar(80),
  approved_revision integer CHECK (approved_revision > 0 AND approved_revision <= revision),
  approved_key char(64) CHECK (approved_key ~ '^[0-9a-f]{64}$'),
  CHECK ((approved_revision IS NULL) = (approved_key IS NULL)),
  CHECK (state <> 'approved' OR approved_revision IS NOT DISTINCT FROM revision),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,id,approved_revision),
  UNIQUE (tenant_id,approved_key),
  FOREIGN KEY (tenant_id,id,approved_revision) REFERENCES public.invoice_revisions(tenant_id,invoice_id,revision)
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE public.manual_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  document_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  payload jsonb CHECK (payload IS NULL OR jsonb_typeof(payload) = 'object'),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (tenant_id,document_id,revision),
  FOREIGN KEY (tenant_id,document_id) REFERENCES public.manual_documents(tenant_id,id) ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE public.manual_documents ADD CONSTRAINT manual_current_draft
  FOREIGN KEY (tenant_id,id,revision) REFERENCES public.manual_drafts(tenant_id,document_id,revision)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE public.manual_receipts (
  tenant_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('create','approve','reject','amend')),
  key uuid NOT NULL,
  membership_id uuid NOT NULL,
  request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  response jsonb NOT NULL CHECK (jsonb_typeof(response) = 'object'),
  PRIMARY KEY (tenant_id,operation,key),
  FOREIGN KEY (tenant_id,membership_id) REFERENCES public.memberships(tenant_id,id) ON DELETE RESTRICT ON UPDATE CASCADE
);

DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['manual_documents','manual_drafts','manual_receipts']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('CREATE POLICY migrations ON public.%I TO profitguard_owner USING (true) WITH CHECK (true)', relation_name);
    EXECUTE format('CREATE POLICY reviewer_read ON public.%I FOR SELECT TO profitguard_app
      USING (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN (''owner'',''admin'',''reviewer''))', relation_name);
    EXECUTE format('CREATE POLICY reviewer_create ON public.%I FOR INSERT TO profitguard_app
      WITH CHECK (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN (''owner'',''admin'',''reviewer''))', relation_name);
  END LOOP;
  FOREACH relation_name IN ARRAY ARRAY['products','invoices','invoice_revisions','invoice_lines']
  LOOP
    EXECUTE format('CREATE POLICY reviewer_create ON public.%I FOR INSERT TO profitguard_app
      WITH CHECK (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN (''owner'',''admin'',''reviewer''))', relation_name);
  END LOOP;
END $$;

CREATE POLICY reviewer_change ON public.manual_documents FOR UPDATE TO profitguard_app
  USING (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN ('owner','admin','reviewer'))
  WITH CHECK (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN ('owner','admin','reviewer'));
GRANT SELECT, INSERT ON public.manual_documents, public.manual_drafts, public.manual_receipts TO profitguard_app;
GRANT UPDATE (state, revision, invoice_number, approved_revision, approved_key) ON public.manual_documents TO profitguard_app;
GRANT INSERT ON public.products, public.invoices, public.invoice_revisions, public.invoice_lines TO profitguard_app;

-- Lock only this actor's membership so a concurrent role change serializes with a write.
CREATE FUNCTION guard.lock_reviewer() RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE reviewer uuid;
BEGIN
  -- Match membership administration's organization-then-membership lock order.
  PERFORM id FROM public.organizations WHERE id = guard.tenant() FOR KEY SHARE;
  SELECT id INTO reviewer FROM public.memberships
    WHERE tenant_id = guard.tenant() AND issuer = guard.issuer() AND subject = guard.subject()
      AND active AND role IN ('owner','admin','reviewer') FOR SHARE;
  RETURN reviewer;
END $$;

CREATE FUNCTION guard.record_manual_event(target uuid, event_name text, version integer, explanation text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF guard.lock_reviewer() IS NULL OR event_name NOT IN
      ('manual_created','manual_edited','manual_approved','manual_rejected','manual_amended')
    OR NOT EXISTS (SELECT FROM public.manual_documents
      WHERE tenant_id = guard.tenant() AND id = target AND revision = version)
    OR coalesce(length(explanation), 0) > 500 THEN
    RAISE EXCEPTION 'manual audit scope denied' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id,details)
    VALUES(guard.tenant(),guard.issuer(),guard.subject(),event_name,target,
      jsonb_strip_nulls(jsonb_build_object('revision',version,'reason',explanation)));
END $$;
REVOKE ALL ON FUNCTION guard.lock_reviewer(), guard.record_manual_event(uuid,text,integer,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.lock_reviewer(), guard.record_manual_event(uuid,text,integer,text) TO profitguard_app;

COMMIT;
