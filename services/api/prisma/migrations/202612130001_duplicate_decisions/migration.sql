-- A reviewer's decision that two invoices are different, although their supplier, number, currency and total match.
-- It covers the exact draft revision, the exact approval it was compared with and the rule that matched them.
CREATE TABLE public.duplicate_decisions (
  tenant_id uuid NOT NULL,
  document_id uuid NOT NULL,
  revision integer NOT NULL,
  other_id uuid NOT NULL,
  other_revision integer NOT NULL,
  rule_version integer NOT NULL CHECK (rule_version > 0),
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) > 0),
  decided_by uuid NOT NULL,
  decided_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, document_id, revision, other_id, other_revision, rule_version),
  CHECK (document_id <> other_id),
  FOREIGN KEY (tenant_id, document_id, revision) REFERENCES public.manual_drafts(tenant_id, document_id, revision)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY (tenant_id, other_id, other_revision) REFERENCES public.invoice_revisions(tenant_id, invoice_id, revision)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY (tenant_id, decided_by) REFERENCES public.memberships(tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE public.duplicate_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.duplicate_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrations ON public.duplicate_decisions TO profitguard_owner USING (true) WITH CHECK (true);
CREATE POLICY reviewer_read ON public.duplicate_decisions FOR SELECT TO profitguard_app
  USING (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN ('owner','admin','reviewer'));
-- A reviewer can record a decision only under their own membership, and nobody can change one.
CREATE POLICY reviewer_create ON public.duplicate_decisions FOR INSERT TO profitguard_app
  WITH CHECK (tenant_id = guard.tenant() AND decided_by = (SELECT guard.lock_reviewer()));
GRANT SELECT, INSERT ON public.duplicate_decisions TO profitguard_app;

ALTER TABLE public.manual_receipts DROP CONSTRAINT manual_receipts_operation_check;
ALTER TABLE public.manual_receipts ADD CONSTRAINT manual_receipts_operation_check
  CHECK (operation IN ('create','approve','reject','amend','import','distinct'));

-- Unchanged except for the new 'manual_marked_distinct' event.
CREATE OR REPLACE FUNCTION guard.record_manual_event(target uuid, event_name text, version integer, explanation text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF guard.lock_reviewer() IS NULL OR event_name NOT IN
      ('manual_created','manual_edited','manual_approved','manual_rejected','manual_amended','manual_marked_distinct')
    OR NOT EXISTS (SELECT FROM public.manual_documents
      WHERE tenant_id = guard.tenant() AND id = target AND revision = version)
    OR coalesce(length(explanation), 0) > 500 THEN
    RAISE EXCEPTION 'manual audit scope denied' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id,details)
    VALUES(guard.tenant(),guard.issuer(),guard.subject(),event_name,target,
      jsonb_strip_nulls(jsonb_build_object('revision',version,'reason',explanation)));
END $$;
