-- Virus scanning of uploaded files (FR-02, docs/09). The API is the only writer: it leases a pending file, streams its
-- bytes to an isolated ClamAV daemon and records the verdict here. A clean file queues its extraction job. An infected
-- file is never read again, and a file that cannot be scanned after three attempts goes to manual entry.
ALTER TABLE public.source_files DROP CONSTRAINT source_files_scan_state_check;
ALTER TABLE public.source_files
  ADD COLUMN scan_attempts integer NOT NULL DEFAULT 0 CHECK (scan_attempts BETWEEN 0 AND 3),
  ADD COLUMN scan_version bigint NOT NULL DEFAULT 0 CHECK (scan_version >= 0),
  ADD COLUMN scan_until timestamptz(3),
  ADD COLUMN scan_after timestamptz(3) NOT NULL DEFAULT now(),
  ADD COLUMN scanned_at timestamptz(3),
  -- The engine and signature versions that gave the verdict, e.g. 'ClamAV 1.5.5/27850'.
  ADD COLUMN scan_engine text CHECK (scan_engine ~ '^[ -~]{1,120}$'),
  ADD CONSTRAINT source_files_scan_state_check CHECK (scan_state IN ('pending','clean','infected','failed')),
  ADD CONSTRAINT source_files_scan_done_check CHECK ((scan_state = 'pending') = (scanned_at IS NULL)),
  ADD CONSTRAINT source_files_scan_lease_check CHECK (scan_until IS NULL OR scan_state = 'pending'),
  ADD CONSTRAINT source_files_scan_verdict_check CHECK (scan_state NOT IN ('clean','infected') OR scan_engine IS NOT NULL);
CREATE INDEX source_files_scan_ready ON public.source_files (scan_after, created_at) WHERE scan_state = 'pending';

ALTER TABLE public.jobs DROP CONSTRAINT jobs_safe_error_check;
ALTER TABLE public.jobs ADD CONSTRAINT jobs_safe_error_check CHECK (safe_error IN ('extraction_failed','timeout','malformed_result',
  'lease_expired','document_changed','source_unavailable','unsupported_document','source_infected','scan_failed'));

-- The scanner is not a workspace member. Its audit events carry this fixed identity.
CREATE FUNCTION guard.scanner_event(tenant uuid, target uuid, event_name text, details jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.audit_events(tenant_id, actor_issuer, actor_subject, action, target_id, details)
  VALUES (tenant, 'urn:profitguard:scanner', '00000000-0000-4000-8000-000000000002', event_name, target, details);
$$;
REVOKE ALL ON FUNCTION guard.scanner_event(uuid,uuid,text,jsonb) FROM PUBLIC;

-- A file that will never be read: its job fails with this reason, and the draft stays for manual entry.
CREATE FUNCTION guard.end_scan(file public.source_files, final_state text, failure_code text, details jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE public.source_files SET scan_state = final_state, scan_until = NULL, scanned_at = now(),
    scan_engine = coalesce(details->>'engine', scan_engine)
    WHERE tenant_id = file.tenant_id AND document_id = file.document_id;
  UPDATE public.jobs SET state = 'failed', safe_error = failure_code, updated_at = now()
    WHERE tenant_id = file.tenant_id AND document_id = file.document_id AND kind = 'extract' AND state = 'awaiting_scan';
  PERFORM guard.scanner_event(file.tenant_id, file.document_id,
    CASE final_state WHEN 'infected' THEN 'source_blocked' ELSE 'source_scan_failed' END, details);
END $$;
REVOKE ALL ON FUNCTION guard.end_scan(public.source_files,text,text,jsonb) FROM PUBLIC;

-- Lease the next pending file, or one whose scan lease ran out (the API stopped mid-scan). Each claim counts as an
-- attempt; a file past its third goes to manual entry. The version rises on every claim, so an old lease cannot write.
CREATE FUNCTION guard.claim_scan(lease_seconds integer)
RETURNS TABLE (tenant_id uuid, document_id uuid, storage_key uuid, scan_version bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE candidate public.source_files%ROWTYPE;
BEGIN
  IF lease_seconds NOT BETWEEN 10 AND 600 THEN RAISE EXCEPTION 'invalid lease request' USING ERRCODE = '22023'; END IF;
  LOOP
    SELECT * INTO candidate FROM public.source_files f
      WHERE f.scan_state = 'pending' AND f.scan_after <= now() AND (f.scan_until IS NULL OR f.scan_until <= now())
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

-- Record the verdict for a current scan lease. 'stale' when the lease is unknown, old or expired.
-- clean: the extraction job is queued. infected: the file is blocked for good. error: retried later, three attempts in all.
CREATE FUNCTION guard.record_scan(tenant uuid, document uuid, version bigint, verdict text, engine text, signature text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE leased public.source_files%ROWTYPE;
BEGIN
  IF verdict NOT IN ('clean','infected','error') OR (verdict <> 'error' AND (engine IS NULL OR engine !~ '^[ -~]{1,120}$'))
     OR (verdict = 'infected') <> (signature IS NOT NULL) OR signature !~ '^[ -~]{1,200}$' THEN
    RAISE EXCEPTION 'invalid scan verdict' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO leased FROM public.source_files WHERE tenant_id = tenant AND document_id = document AND scan_version = version
    AND scan_state = 'pending' AND scan_until > now() FOR UPDATE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  IF verdict = 'clean' THEN
    UPDATE public.source_files SET scan_state = 'clean', scan_until = NULL, scanned_at = now(), scan_engine = engine
      WHERE tenant_id = tenant AND document_id = document;
    UPDATE public.jobs SET state = 'queued', available_at = now(), updated_at = now()
      WHERE tenant_id = tenant AND document_id = document AND kind = 'extract' AND state = 'awaiting_scan';
    PERFORM guard.scanner_event(tenant, document, 'source_scanned', jsonb_build_object('engine', engine));
    RETURN 'clean';
  ELSIF verdict = 'infected' THEN
    PERFORM guard.end_scan(leased, 'infected', 'source_infected', jsonb_build_object('engine', engine, 'signature', signature));
    RETURN 'infected';
  ELSIF leased.scan_attempts >= 3 THEN
    PERFORM guard.end_scan(leased, 'failed', 'scan_failed', jsonb_build_object('attempts', leased.scan_attempts));
    RETURN 'failed';
  END IF;
  UPDATE public.source_files SET scan_until = NULL, scan_after = now() + make_interval(secs => 30 * leased.scan_attempts)
    WHERE tenant_id = tenant AND document_id = document;
  RETURN 'retry';
END $$;

REVOKE ALL ON FUNCTION guard.claim_scan(integer), guard.record_scan(uuid,uuid,bigint,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.claim_scan(integer), guard.record_scan(uuid,uuid,bigint,text,text,text) TO profitguard_app;
