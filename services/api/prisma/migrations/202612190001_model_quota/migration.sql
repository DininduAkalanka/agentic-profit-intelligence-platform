-- Paying for model calls before they happen (docs/16 reserve route, docs/09 runaway cost, QUOTA-01). Each call
-- reserves at most 8000 tokens; a document gets at most two calls across all retries; a workspace gets a daily
-- allowance set by the operator. A refused reservation ends the lease and parks the job in quota_blocked, so no
-- inference follows, and the document stays open for a person to enter by hand.
ALTER TABLE public.jobs DROP CONSTRAINT jobs_state_check;
ALTER TABLE public.jobs ADD CONSTRAINT jobs_state_check
  CHECK (state IN ('awaiting_scan','queued','extracting','needs_review','failed','quota_blocked'));

-- One row per workspace and UTC day. The upsert below is the single point every reservation passes through.
CREATE TABLE public.quota_windows (
  tenant_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
  day date NOT NULL,
  reserved integer NOT NULL CHECK (reserved >= 0),
  PRIMARY KEY (tenant_id, day)
);

-- Every reservation, granted or not. Usage is charged as reserved: the conservative figure when actual use is unknown.
CREATE TABLE public.model_reservations (
  tenant_id uuid NOT NULL,
  job_id uuid NOT NULL,
  operation_id uuid NOT NULL,
  lease_version bigint NOT NULL CHECK (lease_version > 0),
  tokens integer NOT NULL CHECK (tokens BETWEEN 1 AND 8000),
  granted boolean NOT NULL,
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, operation_id),
  FOREIGN KEY (tenant_id, job_id) REFERENCES public.jobs(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX model_reservations_job ON public.model_reservations (job_id) WHERE granted;

ALTER TABLE public.quota_windows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quota_windows FORCE ROW LEVEL SECURITY;
ALTER TABLE public.model_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.model_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY migrations ON public.quota_windows TO profitguard_owner USING (true) WITH CHECK (true);
CREATE POLICY migrations ON public.model_reservations TO profitguard_owner USING (true) WITH CHECK (true);
-- The application has no grant on either table: only the function below writes them.

-- 'granted' or 'blocked', 'replay:' plus either for a repeated operation, 'conflict' for an operation ID reused with
-- other input, 'stale' when the lease is not current. daily_cap 0 blocks everything: an unset limit fails closed.
CREATE FUNCTION guard.reserve_tokens(job uuid, version bigint, token_hash char(64), operation uuid, tokens integer, daily_cap integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  earlier public.model_reservations%ROWTYPE;
  leased public.jobs%ROWTYPE;
  calls integer;
  allowed boolean := false;
BEGIN
  IF tokens NOT BETWEEN 1 AND 8000 OR daily_cap < 0 THEN RAISE EXCEPTION 'invalid reservation' USING ERRCODE = '22023'; END IF;
  SELECT * INTO earlier FROM public.model_reservations r WHERE r.job_id = job AND r.operation_id = operation;
  IF FOUND THEN
    RETURN CASE WHEN earlier.tokens = tokens AND earlier.lease_version = version
      THEN 'replay:' || CASE WHEN earlier.granted THEN 'granted' ELSE 'blocked' END ELSE 'conflict' END;
  END IF;
  -- Locks the job row, so reservations for one document run one at a time.
  leased := guard.leased_job(job, version, token_hash);
  IF leased.id IS NULL THEN RETURN 'stale'; END IF;
  SELECT count(*) INTO calls FROM public.model_reservations r WHERE r.job_id = job AND r.granted;
  IF calls < 2 AND tokens <= daily_cap THEN
    -- The row lock taken by the upsert serializes reservations of one workspace; the WHERE refuses going over.
    INSERT INTO public.quota_windows AS w (tenant_id, day, reserved)
      VALUES (leased.tenant_id, (now() AT TIME ZONE 'UTC')::date, tokens)
      ON CONFLICT (tenant_id, day) DO UPDATE SET reserved = w.reserved + EXCLUDED.reserved
      WHERE w.reserved + EXCLUDED.reserved <= daily_cap
      RETURNING true INTO allowed;
    allowed := coalesce(allowed, false);
  END IF;
  INSERT INTO public.model_reservations (tenant_id, job_id, operation_id, lease_version, tokens, granted)
    VALUES (leased.tenant_id, job, operation, version, tokens, allowed);
  IF allowed THEN RETURN 'granted'; END IF;
  UPDATE public.jobs SET state = 'quota_blocked', lease_hash = NULL, lease_until = NULL, base_revision = NULL, updated_at = now()
    WHERE id = job;
  PERFORM guard.worker_event(leased.tenant_id, leased.document_id, 'extraction_quota_blocked',
    jsonb_build_object('jobId', job, 'reason', CASE WHEN calls >= 2 THEN 'document_calls' ELSE 'workspace_day' END));
  RETURN 'blocked';
END $$;
REVOKE ALL ON FUNCTION guard.reserve_tokens(uuid,bigint,char,uuid,integer,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.reserve_tokens(uuid,bigint,char,uuid,integer,integer) TO profitguard_app;

-- Workspace deletion removes the quota records too, before the jobs they point to.
CREATE OR REPLACE FUNCTION guard.purge_workspace(workspace uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE removed integer := 0; n integer; relation_name text;
BEGIN
  PERFORM FROM public.organizations WHERE id = workspace AND deletion_requested_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'workspace % has no pending deletion request', workspace; END IF;
  -- The price marker as it stood: the deletes below replace it, and it goes with the organization (ON DELETE CASCADE).
  SELECT count(*) INTO removed FROM public.price_versions WHERE tenant_id = workspace;
  FOREACH relation_name IN ARRAY ARRAY['model_reservations','quota_windows','alert_decisions','duplicate_decisions','jobs','source_files','manual_receipts','manual_drafts',
    'manual_documents','invoice_lines','invoice_revisions','invoices','unit_mappings','products','suppliers','invitations',
    'audit_events','memberships']
  LOOP
    EXECUTE format('DELETE FROM public.%I WHERE tenant_id = $1', relation_name) USING workspace;
    GET DIAGNOSTICS n = ROW_COUNT;
    removed := removed + n;
  END LOOP;
  -- A table added later but missing above would keep rows: stop instead of reporting a deletion that did not happen.
  FOR relation_name IN SELECT c.table_name FROM information_schema.columns c
      JOIN information_schema.tables t ON (t.table_schema, t.table_name) = (c.table_schema, c.table_name) AND t.table_type = 'BASE TABLE'
      WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND c.table_name NOT IN ('workspace_deletions', 'price_versions')
  LOOP
    EXECUTE format('SELECT count(*) FROM public.%I WHERE tenant_id = $1', relation_name) INTO n USING workspace;
    IF n > 0 THEN RAISE EXCEPTION 'purge left % rows in %', n, relation_name; END IF;
  END LOOP;
  DELETE FROM public.organizations WHERE id = workspace;
  removed := removed + 1;
  UPDATE public.workspace_deletions SET completed_at = clock_timestamp(), rows_deleted = removed WHERE tenant_id = workspace;
  RETURN removed;
END $$;

-- A deletion request also stops the workspace's open extraction jobs.
CREATE OR REPLACE FUNCTION guard.request_workspace_deletion(confirm_name text) RETURNS TABLE(outcome integer, requested timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE workspace public.organizations%ROWTYPE; stamp timestamptz(3) := clock_timestamp();
BEGIN
  SELECT * INTO workspace FROM public.organizations o WHERE o.id = guard.tenant() AND o.deletion_requested_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 404, NULL::timestamptz; RETURN; END IF;
  IF guard.member_role() IS DISTINCT FROM 'owner' THEN RETURN QUERY SELECT 403, NULL::timestamptz; RETURN; END IF;
  IF confirm_name IS DISTINCT FROM workspace.name THEN RETURN QUERY SELECT 422, NULL::timestamptz; RETURN; END IF;
  UPDATE public.organizations o SET deletion_requested_at = stamp WHERE o.id = workspace.id;
  UPDATE public.invitations i SET revoked_at = stamp WHERE i.tenant_id = workspace.id AND i.accepted_at IS NULL AND i.revoked_at IS NULL;
  INSERT INTO public.workspace_deletions(tenant_id, requested_at) VALUES (workspace.id, stamp);
  -- No job of a locked workspace is claimed, read or scanned onward again; the scanner only advances awaiting_scan.
  UPDATE public.jobs j SET state = 'failed', safe_error = 'document_changed', lease_hash = NULL, lease_until = NULL,
    base_revision = NULL, updated_at = stamp
    WHERE j.tenant_id = workspace.id AND j.state IN ('awaiting_scan', 'queued', 'extracting');
  INSERT INTO public.audit_events(tenant_id, actor_issuer, actor_subject, action, target_id)
    VALUES (workspace.id, guard.issuer(), guard.subject(), 'workspace_deletion_requested', workspace.id);
  RETURN QUERY SELECT 202, stamp::timestamptz;
END $$;
