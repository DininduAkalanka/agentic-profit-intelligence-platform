-- Raw invoice files are kept for a set number of days, then deleted (docs/06: proposed 90 days for pilot files,
-- configurable after legal and customer review). The period is SOURCE_RETENTION_DAYS; unset, nothing is deleted.
-- The row stays as a record that the file existed (type, size, checksum), and so does everything people typed or
-- approved. Only the API removes files, through the two functions below.
ALTER TABLE public.source_files ADD COLUMN removed_at timestamptz(3);
CREATE INDEX source_files_expiry ON public.source_files (created_at) WHERE removed_at IS NULL;

-- Files past the period, oldest first. A file whose job is queued or being read waits for the next pass.
CREATE FUNCTION guard.expiring_sources(days integer, max_files integer)
RETURNS TABLE (tenant_id uuid, document_id uuid, storage_key uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF days NOT BETWEEN 1 AND 3650 OR max_files NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid retention request' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY SELECT f.tenant_id, f.document_id, f.storage_key FROM public.source_files f
    WHERE f.removed_at IS NULL AND f.created_at < now() - make_interval(days => days)
      AND NOT EXISTS (SELECT FROM public.jobs j WHERE j.tenant_id = f.tenant_id AND j.document_id = f.document_id
        AND j.state IN ('queued', 'extracting'))
    ORDER BY f.created_at, f.document_id
    LIMIT max_files;
END $$;
REVOKE ALL ON FUNCTION guard.expiring_sources(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.expiring_sources(integer, integer) TO profitguard_app;

-- Called after the file itself was deleted, so the record never claims a file is gone while it is still stored.
-- A job still waiting for a scan can never run now, so it fails; the reviewer types the invoice in.
CREATE FUNCTION guard.record_source_removed(tenant uuid, document uuid, key uuid, days integer) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.source_files SET removed_at = now(), scan_until = NULL
    WHERE tenant_id = tenant AND document_id = document AND storage_key = key AND removed_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.jobs SET state = 'failed', safe_error = 'source_unavailable', lease_hash = NULL, lease_until = NULL,
      base_revision = NULL, updated_at = now()
    WHERE tenant_id = tenant AND document_id = document AND state IN ('awaiting_scan', 'queued');
  INSERT INTO public.audit_events(tenant_id, actor_issuer, actor_subject, action, target_id, details)
    VALUES (tenant, 'urn:profitguard:retention', '00000000-0000-4000-8000-000000000003', 'source_file_expired', document,
      jsonb_build_object('days', days));
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION guard.record_source_removed(uuid, uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.record_source_removed(uuid, uuid, uuid, integer) TO profitguard_app;

-- A deleted file is never scanned or handed to the worker again.
CREATE OR REPLACE FUNCTION guard.claim_scan(lease_seconds integer)
RETURNS TABLE (tenant_id uuid, document_id uuid, storage_key uuid, scan_version bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE candidate public.source_files%ROWTYPE;
BEGIN
  IF lease_seconds NOT BETWEEN 10 AND 600 THEN RAISE EXCEPTION 'invalid lease request' USING ERRCODE = '22023'; END IF;
  LOOP
    SELECT * INTO candidate FROM public.source_files f
      WHERE f.scan_state = 'pending' AND f.removed_at IS NULL AND f.scan_after <= now() AND (f.scan_until IS NULL OR f.scan_until <= now())
      ORDER BY f.scan_after, f.created_at, f.document_id
      LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    IF candidate.scan_attempts >= 3 THEN
      PERFORM guard.end_scan(candidate, 'failed', 'scan_failed', jsonb_build_object('attempts', candidate.scan_attempts));
    ELSE
      UPDATE public.source_files f SET scan_attempts = f.scan_attempts + 1, scan_version = f.scan_version + 1,
          scan_until = now() + make_interval(secs => lease_seconds)
        WHERE f.tenant_id = candidate.tenant_id AND f.document_id = candidate.document_id;
      RETURN QUERY SELECT f.tenant_id, f.document_id, f.storage_key, f.scan_version FROM public.source_files f
        WHERE f.tenant_id = candidate.tenant_id AND f.document_id = candidate.document_id;
      RETURN;
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION guard.job_source(job uuid, version bigint, token_hash char(64))
RETURNS TABLE (tenant_id uuid, storage_key uuid, media_type text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE leased public.jobs%ROWTYPE;
BEGIN
  leased := guard.leased_job(job, version, token_hash);
  IF leased.id IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT f.tenant_id, f.storage_key, f.media_type FROM public.source_files f
    WHERE f.tenant_id = leased.tenant_id AND f.document_id = leased.document_id AND f.scan_state = 'clean' AND f.removed_at IS NULL;
END $$;
