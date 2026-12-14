-- Durable extraction jobs (docs/16). The API is the only writer: a worker claims a job through the API, which holds
-- the lease for it. A job is claimable only after its file is scanned clean, and no scanner exists yet, so the
-- product never queues one; only the test harness marks synthetic files clean.
ALTER TABLE public.source_files DROP CONSTRAINT source_files_scan_state_check;
ALTER TABLE public.source_files ADD CONSTRAINT source_files_scan_state_check CHECK (scan_state IN ('pending','clean'));

ALTER TABLE public.jobs DROP CONSTRAINT jobs_state_check;
ALTER TABLE public.jobs
  ADD COLUMN attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 2),
  ADD COLUMN lease_version bigint NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
  ADD COLUMN lease_hash char(64) CHECK (lease_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN lease_until timestamptz(3),
  ADD COLUMN available_at timestamptz(3) NOT NULL DEFAULT now(),
  ADD COLUMN base_revision integer CHECK (base_revision > 0),
  ADD COLUMN safe_error text CHECK (safe_error IN ('extraction_failed','timeout','malformed_result','lease_expired',
    'document_changed','source_unavailable','unsupported_document')),
  ADD COLUMN result_operation uuid,
  ADD COLUMN result_digest char(64) CHECK (result_digest ~ '^[0-9a-f]{64}$'),
  ADD COLUMN updated_at timestamptz(3) NOT NULL DEFAULT now(),
  ADD CONSTRAINT jobs_state_check CHECK (state IN ('awaiting_scan','queued','extracting','needs_review','failed')),
  -- Only a running job holds a lease, and only a failed job carries an error.
  ADD CONSTRAINT jobs_lease_check CHECK ((state = 'extracting') = (lease_hash IS NOT NULL AND lease_until IS NOT NULL AND base_revision IS NOT NULL)),
  ADD CONSTRAINT jobs_error_check CHECK ((state = 'failed') = (safe_error IS NOT NULL)),
  ADD CONSTRAINT jobs_result_check CHECK ((result_operation IS NULL) = (result_digest IS NULL));
CREATE INDEX jobs_ready ON public.jobs (available_at, created_at, id) WHERE state = 'queued';
CREATE INDEX jobs_leased ON public.jobs (lease_until, id) WHERE state = 'extracting';

-- The worker is not a workspace member. Its audit events carry this fixed identity.
CREATE FUNCTION guard.worker_event(tenant uuid, target uuid, event_name text, details jsonb) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.audit_events(tenant_id, actor_issuer, actor_subject, action, target_id, details)
  VALUES (tenant, 'urn:profitguard:worker', '00000000-0000-4000-8000-000000000001', event_name, target, details);
$$;
REVOKE ALL ON FUNCTION guard.worker_event(uuid,uuid,text,jsonb) FROM PUBLIC;

-- Lease the next eligible job: a queued job whose time has come, or a running job whose lease expired more than
-- 30 seconds ago. A job past its second attempt, or whose draft a person already edited or decided, fails instead.
-- Returns no row when nothing is ready. The fencing version rises on every claim, so an old lease cannot write.
CREATE FUNCTION guard.claim_job(new_hash char(64), lease_seconds integer)
RETURNS TABLE (job_id uuid, lease_version bigint, lease_until timestamptz, attempt integer, media_type text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  candidate public.jobs%ROWTYPE;
  doc public.manual_documents%ROWTYPE;
  scanned text;
BEGIN
  IF new_hash !~ '^[0-9a-f]{64}$' OR lease_seconds NOT BETWEEN 10 AND 600 THEN
    RAISE EXCEPTION 'invalid lease request' USING ERRCODE = '22023';
  END IF;
  LOOP
    SELECT * INTO candidate FROM public.jobs j
      WHERE (j.state = 'queued' AND j.available_at <= now())
         OR (j.state = 'extracting' AND j.lease_until <= now() - interval '30 seconds')
      ORDER BY coalesce(j.lease_until, j.available_at), j.created_at, j.id
      LIMIT 1 FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT * INTO doc FROM public.manual_documents d
      WHERE d.tenant_id = candidate.tenant_id AND d.id = candidate.document_id FOR UPDATE;
    SELECT f.scan_state INTO scanned FROM public.source_files f
      WHERE f.tenant_id = candidate.tenant_id AND f.document_id = candidate.document_id;
    IF scanned IS DISTINCT FROM 'clean' THEN
      -- A queued job always has a clean file. Anything else is a fault, so the job stops rather than read the file.
      UPDATE public.jobs SET state = 'awaiting_scan', lease_hash = NULL, lease_until = NULL, base_revision = NULL,
        updated_at = now() WHERE id = candidate.id;
    -- A proposal only fills an untouched upload. Once a person has typed into the draft, their work stands.
    ELSIF candidate.attempts >= 2 OR doc.state <> 'needs_review' OR doc.revision <> 1 THEN
      UPDATE public.jobs SET state = 'failed', lease_hash = NULL, lease_until = NULL, base_revision = NULL,
        safe_error = CASE WHEN candidate.attempts >= 2 AND candidate.state = 'extracting' THEN 'lease_expired' ELSE 'document_changed' END,
        updated_at = now() WHERE id = candidate.id;
      PERFORM guard.worker_event(candidate.tenant_id, candidate.document_id, 'extraction_failed',
        jsonb_build_object('jobId', candidate.id, 'error', (SELECT safe_error FROM public.jobs WHERE id = candidate.id)));
    ELSE
      UPDATE public.jobs j SET state = 'extracting', attempts = j.attempts + 1, lease_version = j.lease_version + 1,
          lease_hash = new_hash, lease_until = now() + make_interval(secs => lease_seconds), base_revision = doc.revision,
          result_operation = NULL, result_digest = NULL, updated_at = now()
        WHERE j.id = candidate.id;
      RETURN QUERY SELECT j.id, j.lease_version, j.lease_until::timestamptz, j.attempts, f.media_type
        FROM public.jobs j JOIN public.source_files f ON f.tenant_id = j.tenant_id AND f.document_id = j.document_id
        WHERE j.id = candidate.id;
      RETURN;
    END IF;
  END LOOP;
END $$;

-- The job row for a current lease, locked. NULL when the lease is unknown, stale or expired.
CREATE FUNCTION guard.leased_job(job uuid, version bigint, token_hash char(64)) RETURNS public.jobs
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT * FROM public.jobs WHERE id = job AND state = 'extracting' AND lease_version = version
    AND lease_hash = token_hash AND lease_until > now() FOR UPDATE;
$$;
REVOKE ALL ON FUNCTION guard.leased_job(uuid,bigint,char) FROM PUBLIC;

CREATE FUNCTION guard.renew_job(job uuid, version bigint, token_hash char(64), lease_seconds integer) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE leased public.jobs%ROWTYPE;
BEGIN
  IF lease_seconds NOT BETWEEN 10 AND 600 THEN RAISE EXCEPTION 'invalid lease request' USING ERRCODE = '22023'; END IF;
  leased := guard.leased_job(job, version, token_hash);
  IF leased.id IS NULL THEN RETURN NULL; END IF;
  UPDATE public.jobs SET lease_until = now() + make_interval(secs => lease_seconds), updated_at = now() WHERE id = job;
  RETURN now() + make_interval(secs => lease_seconds);
END $$;

-- Where the leased job's file is. Only the API reads it, and only for a current lease.
CREATE FUNCTION guard.job_source(job uuid, version bigint, token_hash char(64))
RETURNS TABLE (tenant_id uuid, storage_key uuid, media_type text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE leased public.jobs%ROWTYPE;
BEGIN
  leased := guard.leased_job(job, version, token_hash);
  IF leased.id IS NULL THEN RETURN; END IF;
  RETURN QUERY SELECT f.tenant_id, f.storage_key, f.media_type FROM public.source_files f
    WHERE f.tenant_id = leased.tenant_id AND f.document_id = leased.document_id AND f.scan_state = 'clean';
END $$;

-- Finish a leased job once. The same operation and payload replay the stored outcome; another payload conflicts.
-- 'stale' means the lease is not current, 'conflict' that the operation ID was used for another payload.
CREATE FUNCTION guard.finish_check(job uuid, version bigint, token_hash char(64), operation uuid, digest char(64))
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE earlier public.jobs%ROWTYPE;
BEGIN
  SELECT * INTO earlier FROM public.jobs WHERE id = job AND lease_version = version AND result_operation = operation FOR UPDATE;
  IF FOUND THEN RETURN CASE WHEN earlier.result_digest = digest THEN 'replay:' || earlier.state ELSE 'conflict' END; END IF;
  IF (guard.leased_job(job, version, token_hash)).id IS NULL THEN RETURN 'stale'; END IF;
  RETURN 'current';
END $$;
REVOKE ALL ON FUNCTION guard.finish_check(uuid,bigint,char,uuid,char) FROM PUBLIC;

-- Record the worker's proposed draft as the next revision of the document, for a person to review. The worker
-- never approves. If someone changed the document since the claim, the proposal is dropped and the job fails.
CREATE FUNCTION guard.complete_job(job uuid, version bigint, token_hash char(64), operation uuid, digest char(64),
  proposal jsonb, invoice_number varchar(80))
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  check_result text;
  leased public.jobs%ROWTYPE;
  doc public.manual_documents%ROWTYPE;
BEGIN
  IF jsonb_typeof(proposal) <> 'object' THEN RAISE EXCEPTION 'invalid proposal' USING ERRCODE = '22023'; END IF;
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
  INSERT INTO public.manual_drafts(tenant_id, document_id, revision, payload) VALUES (doc.tenant_id, doc.id, doc.revision + 1, proposal);
  UPDATE public.manual_documents SET revision = doc.revision + 1, invoice_number = complete_job.invoice_number WHERE id = doc.id;
  UPDATE public.jobs SET state = 'needs_review', lease_hash = NULL, lease_until = NULL, base_revision = NULL,
    result_operation = operation, result_digest = digest, updated_at = now() WHERE id = job;
  PERFORM guard.worker_event(doc.tenant_id, doc.id, 'extraction_proposed', jsonb_build_object('jobId', job, 'revision', doc.revision + 1));
  RETURN 'needs_review';
END $$;

-- Record a failure. A retryable one goes back to the queue after a delay while an attempt remains.
CREATE FUNCTION guard.fail_job(job uuid, version bigint, token_hash char(64), operation uuid, digest char(64),
  failure_code text, retryable boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  check_result text;
  leased public.jobs%ROWTYPE;
BEGIN
  IF failure_code NOT IN ('extraction_failed','timeout','malformed_result','source_unavailable','unsupported_document') THEN
    RAISE EXCEPTION 'invalid failure' USING ERRCODE = '22023';
  END IF;
  check_result := guard.finish_check(job, version, token_hash, operation, digest);
  IF check_result <> 'current' THEN RETURN check_result; END IF;
  SELECT * INTO leased FROM public.jobs WHERE id = job;
  IF retryable AND leased.attempts < 2 THEN
    UPDATE public.jobs SET state = 'queued', lease_hash = NULL, lease_until = NULL, base_revision = NULL,
      available_at = now() + make_interval(secs => 30 * leased.attempts), result_operation = operation, result_digest = digest,
      updated_at = now() WHERE id = job;
    RETURN 'queued';
  END IF;
  UPDATE public.jobs SET state = 'failed', safe_error = failure_code, lease_hash = NULL, lease_until = NULL, base_revision = NULL,
    result_operation = operation, result_digest = digest, updated_at = now() WHERE id = job;
  PERFORM guard.worker_event(leased.tenant_id, leased.document_id, 'extraction_failed', jsonb_build_object('jobId', job, 'error', failure_code));
  RETURN 'failed';
END $$;

REVOKE ALL ON FUNCTION guard.claim_job(char,integer), guard.renew_job(uuid,bigint,char,integer), guard.job_source(uuid,bigint,char),
  guard.complete_job(uuid,bigint,char,uuid,char,jsonb,varchar), guard.fail_job(uuid,bigint,char,uuid,char,text,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.claim_job(char,integer), guard.renew_job(uuid,bigint,char,integer), guard.job_source(uuid,bigint,char),
  guard.complete_job(uuid,bigint,char,uuid,char,jsonb,varchar), guard.fail_job(uuid,bigint,char,uuid,char,text,boolean) TO profitguard_app;
