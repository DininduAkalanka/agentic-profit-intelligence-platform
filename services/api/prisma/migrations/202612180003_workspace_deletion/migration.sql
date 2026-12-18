-- Deleting a workspace on its owner's request (docs/06, docs/09, DELETE-01). The request locks the workspace at once; an
-- operator later purges its rows and files. Backups keep earlier copies until they are deleted, so nothing promises
-- instant erasure from them.
ALTER TABLE public.organizations ADD COLUMN deletion_requested_at timestamptz(3);

-- What stays after a purge: when it was asked for and done, and how much was removed. No names and no invoice content.
CREATE TABLE public.workspace_deletions (
  tenant_id uuid PRIMARY KEY,
  requested_at timestamptz(3) NOT NULL,
  completed_at timestamptz(3),
  rows_deleted integer CHECK (rows_deleted >= 0),
  files_deleted integer CHECK (files_deleted >= 0),
  CHECK ((completed_at IS NULL) = (rows_deleted IS NULL))
);
ALTER TABLE public.workspace_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_deletions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrations ON public.workspace_deletions TO profitguard_owner USING (true) WITH CHECK (true);
-- The application has no grant on it.

-- False once deletion was requested. Definer rights, because the organizations policy itself depends on memberships.
-- It answers only for the workspace of the current request, so it cannot be used to probe other workspaces.
CREATE FUNCTION guard.workspace_open(workspace uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
  SELECT workspace IS DISTINCT FROM guard.tenant()
    OR NOT EXISTS (SELECT FROM public.organizations WHERE id = workspace AND deletion_requested_at IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION guard.workspace_open(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.workspace_open(uuid) TO profitguard_app;

-- Every role check (guard.member_role), the membership check of each request and every tenant policy read the caller's
-- own membership through this policy, so hiding it locks the whole workspace for everyone.
DROP POLICY own_membership ON public.memberships;
CREATE POLICY own_membership ON public.memberships FOR SELECT TO profitguard_app
  USING (tenant_id = guard.tenant() AND issuer = guard.issuer() AND subject = guard.subject() AND active
    AND guard.workspace_open(tenant_id));

-- The workspace list runs with definer rights, so it checks the same thing itself.
CREATE OR REPLACE FUNCTION guard.list_workspaces(after_id uuid) RETURNS TABLE(id uuid, name text, role public."MemberRole", membership_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.id, o.name::text, m.role, m.id FROM public.organizations o
  JOIN public.memberships m ON m.tenant_id = o.id
  WHERE m.issuer = guard.issuer() AND m.subject = guard.subject() AND m.active AND o.deletion_requested_at IS NULL
    AND (after_id IS NULL OR o.id > after_id)
  ORDER BY o.id LIMIT 101
$$;

-- 202 requested (with its time), 403 not the owner, 422 the name does not match. Open invitations end with the request, so nobody
-- can join a workspace that is about to be deleted.
CREATE FUNCTION guard.request_workspace_deletion(confirm_name text) RETURNS TABLE(outcome integer, requested timestamptz)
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
  INSERT INTO public.audit_events(tenant_id, actor_issuer, actor_subject, action, target_id)
    VALUES (workspace.id, guard.issuer(), guard.subject(), 'workspace_deletion_requested', workspace.id);
  RETURN QUERY SELECT 202, stamp::timestamptz;
END $$;
REVOKE ALL ON FUNCTION guard.request_workspace_deletion(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.request_workspace_deletion(text) TO profitguard_app;

-- The operator's purge: every row of one requested workspace, children before parents, in one transaction.
-- Only the owner login (migrations and operators) may run it; the application has no grant.
CREATE FUNCTION guard.purge_workspace(workspace uuid) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE removed integer := 0; n integer; relation_name text;
BEGIN
  PERFORM FROM public.organizations WHERE id = workspace AND deletion_requested_at IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'workspace % has no pending deletion request', workspace; END IF;
  -- The price marker as it stood: the deletes below replace it, and it goes with the organization (ON DELETE CASCADE).
  SELECT count(*) INTO removed FROM public.price_versions WHERE tenant_id = workspace;
  FOREACH relation_name IN ARRAY ARRAY['alert_decisions','duplicate_decisions','jobs','source_files','manual_receipts','manual_drafts',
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
REVOKE ALL ON FUNCTION guard.purge_workspace(uuid) FROM PUBLIC;
