-- The lines of the uploaded file behind a worker's proposed draft (FR-03, docs/06). Only a worker's proposal has them:
-- a draft that a person typed or imported has none. Like the draft itself, they are never edited.
ALTER TABLE public.manual_drafts ADD COLUMN evidence jsonb
  CONSTRAINT manual_drafts_evidence_check CHECK (evidence IS NULL OR (jsonb_typeof(evidence) = 'array' AND payload IS NOT NULL));

-- The same transition as before, now with evidence. The old form is removed, so no proposal can arrive without it.
DROP FUNCTION guard.complete_job(uuid,bigint,char,uuid,char,jsonb,varchar);
CREATE FUNCTION guard.complete_job(job uuid, version bigint, token_hash char(64), operation uuid, digest char(64),
  proposal jsonb, invoice_number varchar(80), evidence jsonb)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  check_result text;
  leased public.jobs%ROWTYPE;
  doc public.manual_documents%ROWTYPE;
BEGIN
  IF jsonb_typeof(proposal) IS DISTINCT FROM 'object' OR jsonb_typeof(evidence) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'invalid proposal' USING ERRCODE = '22023'; END IF;
  check_result := guard.finish_check(job, version, token_hash, operation, digest);
  IF check_result <> 'current' THEN RETURN check_result; END IF;
  SELECT * INTO leased FROM public.jobs WHERE id = job;
  SELECT * INTO doc FROM public.manual_documents WHERE tenant_id = leased.tenant_id AND id = leased.document_id FOR UPDATE;
  IF doc.state <> 'needs_review' OR doc.revision <> leased.base_revision OR doc.revision = 2147483647 THEN
    UPDATE public.jobs SET state = 'failed', safe_error = 'document_changed', lease_hash = NULL, lease_until = NULL,
      base_revision = NULL, result_operation = operation, result_digest = digest, updated_at = now() WHERE id = job;
    PERFORM guard.worker_event(leased.tenant_id, doc.id, 'extraction_failed', jsonb_build_object('jobId', job, 'error', 'document_changed'));
    RETURN 'failed';
  END IF;
  INSERT INTO public.manual_drafts(tenant_id, document_id, revision, payload, evidence)
    VALUES (doc.tenant_id, doc.id, doc.revision + 1, proposal, complete_job.evidence);
  UPDATE public.manual_documents SET revision = doc.revision + 1, invoice_number = complete_job.invoice_number WHERE id = doc.id;
  UPDATE public.jobs SET state = 'needs_review', lease_hash = NULL, lease_until = NULL, base_revision = NULL,
    result_operation = operation, result_digest = digest, updated_at = now() WHERE id = job;
  PERFORM guard.worker_event(doc.tenant_id, doc.id, 'extraction_proposed', jsonb_build_object('jobId', job, 'revision', doc.revision + 1));
  RETURN 'needs_review';
END $$;
REVOKE ALL ON FUNCTION guard.complete_job(uuid,bigint,char,uuid,char,jsonb,varchar,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.complete_job(uuid,bigint,char,uuid,char,jsonb,varchar,jsonb) TO profitguard_app;
