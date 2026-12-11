-- Price alerts are calculated from approved invoices. Only what a reviewer decided about one is stored.
-- A line belongs to one approved revision, so a decision ends when either invoice is amended.
CREATE TABLE public.alert_decisions (
  tenant_id uuid NOT NULL,
  line_id uuid NOT NULL,
  baseline_line_id uuid NOT NULL,
  rule_version integer NOT NULL CHECK (rule_version > 0),
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL CHECK (status IN ('acknowledged','dismissed')),
  reason varchar(500) NOT NULL CHECK (length(btrim(reason)) > 0),
  decided_by uuid NOT NULL,
  decided_at timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, line_id, baseline_line_id, rule_version, version),
  CHECK (line_id <> baseline_line_id),
  FOREIGN KEY (tenant_id, line_id) REFERENCES public.invoice_lines(tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY (tenant_id, baseline_line_id) REFERENCES public.invoice_lines(tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY (tenant_id, decided_by) REFERENCES public.memberships(tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE public.alert_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alert_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY migrations ON public.alert_decisions TO profitguard_owner USING (true) WITH CHECK (true);
CREATE POLICY tenant_read ON public.alert_decisions FOR SELECT TO profitguard_app
  USING (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IS NOT NULL);
GRANT SELECT ON public.alert_decisions TO profitguard_app;

-- The application has no INSERT grant. Every decision goes through this check and its audit event.
CREATE FUNCTION guard.decide_alert(line uuid, baseline uuid, rule integer, expected integer, new_status text, explanation text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE reviewer uuid; latest integer;
BEGIN
  reviewer := guard.lock_reviewer();
  IF reviewer IS NULL THEN RETURN 403; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('alert/' || guard.tenant() || '/' || line || '/' || baseline, 0));
  SELECT coalesce(max(d.version), 0) INTO latest FROM public.alert_decisions d
    WHERE (d.tenant_id, d.line_id, d.baseline_line_id, d.rule_version) = (guard.tenant(), line, baseline, rule);
  IF latest <> expected THEN RETURN 409; END IF;
  INSERT INTO public.alert_decisions(tenant_id, line_id, baseline_line_id, rule_version, version, status, reason, decided_by)
    VALUES (guard.tenant(), line, baseline, rule, latest + 1, new_status, explanation, reviewer);
  INSERT INTO public.audit_events(tenant_id, actor_issuer, actor_subject, action, target_id, details)
    VALUES (guard.tenant(), guard.issuer(), guard.subject(), 'alert_' || new_status, line,
      jsonb_build_object('baselineLineId', baseline, 'version', latest + 1, 'reason', explanation));
  RETURN 200;
END $$;
REVOKE ALL ON FUNCTION guard.decide_alert(uuid, uuid, integer, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.decide_alert(uuid, uuid, integer, integer, text, text) TO profitguard_app;
