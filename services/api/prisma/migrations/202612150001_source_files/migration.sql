-- An uploaded invoice file. Its bytes are in private storage under an opaque key; the database keeps only the reference.
-- A file waits for a virus scan before anything reads it, and no scanner is set up yet, so 'pending' is the only state.
CREATE TABLE public.source_files (
  tenant_id uuid NOT NULL,
  document_id uuid NOT NULL,
  storage_key uuid NOT NULL UNIQUE,
  media_type text NOT NULL CHECK (media_type IN ('application/pdf','image/png','image/jpeg')),
  bytes integer NOT NULL CHECK (bytes BETWEEN 1 AND 10485760),
  sha256 char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  scan_state text NOT NULL DEFAULT 'pending' CHECK (scan_state IN ('pending')),
  uploaded_by uuid NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, document_id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES public.manual_documents(tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY (tenant_id, uploaded_by) REFERENCES public.memberships(tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE
);
-- The same file may be uploaded twice on purpose, so the hash is indexed, not unique (docs/06).
CREATE INDEX source_files_hash ON public.source_files(tenant_id, sha256);

-- The job that will read the file. T08 adds leases and the worker; until a scanner clears the file it cannot run.
CREATE TABLE public.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  document_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('extract')),
  state text NOT NULL DEFAULT 'awaiting_scan' CHECK (state IN ('awaiting_scan')),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, document_id, kind),
  FOREIGN KEY (tenant_id, document_id) REFERENCES public.source_files(tenant_id, document_id) ON DELETE RESTRICT ON UPDATE CASCADE
);

DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['source_files','jobs']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('CREATE POLICY migrations ON public.%I TO profitguard_owner USING (true) WITH CHECK (true)', relation_name);
    EXECUTE format('CREATE POLICY reviewer_read ON public.%I FOR SELECT TO profitguard_app
      USING (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN (''owner'',''admin'',''reviewer''))', relation_name);
  END LOOP;
END $$;
-- A reviewer records a file only under their own membership. Nobody can change or delete one.
CREATE POLICY reviewer_create ON public.source_files FOR INSERT TO profitguard_app
  WITH CHECK (tenant_id = guard.tenant() AND uploaded_by = (SELECT guard.lock_reviewer()));
CREATE POLICY reviewer_create ON public.jobs FOR INSERT TO profitguard_app
  WITH CHECK (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN ('owner','admin','reviewer'));
GRANT SELECT, INSERT ON public.source_files, public.jobs TO profitguard_app;

ALTER TABLE public.manual_receipts DROP CONSTRAINT manual_receipts_operation_check;
ALTER TABLE public.manual_receipts ADD CONSTRAINT manual_receipts_operation_check
  CHECK (operation IN ('create','approve','reject','amend','import','distinct','upload'));

-- Unchanged except for the new 'manual_uploaded' event.
CREATE OR REPLACE FUNCTION guard.record_manual_event(target uuid, event_name text, version integer, explanation text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF guard.lock_reviewer() IS NULL OR event_name NOT IN
      ('manual_created','manual_edited','manual_approved','manual_rejected','manual_amended','manual_marked_distinct','manual_uploaded')
    OR NOT EXISTS (SELECT FROM public.manual_documents
      WHERE tenant_id = guard.tenant() AND id = target AND revision = version)
    OR coalesce(length(explanation), 0) > 500 THEN
    RAISE EXCEPTION 'manual audit scope denied' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id,details)
    VALUES(guard.tenant(),guard.issuer(),guard.subject(),event_name,target,
      jsonb_strip_nulls(jsonb_build_object('revision',version,'reason',explanation)));
END $$;
