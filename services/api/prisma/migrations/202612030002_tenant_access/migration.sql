BEGIN;

CREATE SCHEMA guard;
REVOKE ALL ON SCHEMA guard FROM PUBLIC;
GRANT USAGE ON SCHEMA public, guard TO profitguard_app;

ALTER TABLE public.organizations ADD CHECK (length(btrim(name)) > 0 AND currency IN ('USD','LKR'));
ALTER TABLE public.products ADD CHECK (base_unit IN ('g','kg','mL','L','each'));
ALTER TABLE public.unit_mappings ADD CHECK (base_units_per_pack > 0 AND version > 0 AND base_units_per_pack <> 'NaN'::numeric);
ALTER TABLE public.invoice_revisions ADD CHECK (revision > 0 AND currency IN ('USD','LKR'));
ALTER TABLE public.invoice_lines ADD CHECK (net_cost >= 0 AND base_quantity > 0 AND net_cost <> 'NaN'::numeric AND base_quantity <> 'NaN'::numeric);
ALTER TABLE public.invitations ADD CHECK (role <> 'owner' AND token_hash ~ '^[0-9a-f]{64}$' AND email = lower(btrim(email)));

CREATE FUNCTION guard.tenant() RETURNS uuid LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(current_setting('profitguard.tenant', true), '')::uuid $$;
CREATE FUNCTION guard.subject() RETURNS uuid LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(current_setting('profitguard.subject', true), '')::uuid $$;
CREATE FUNCTION guard.issuer() RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT nullif(current_setting('profitguard.issuer', true), '') $$;
CREATE FUNCTION guard.member_role() RETURNS public."MemberRole" LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT role FROM public.memberships WHERE tenant_id = guard.tenant() AND issuer = guard.issuer()
      AND subject = guard.subject() AND active $$;

-- The migration login owns these tables. Forced RLS also applies inside its
-- narrow SECURITY DEFINER operations. The application cannot assume that role.
DO $$
DECLARE relation_name text;
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['organizations','memberships','invitations','suppliers','products',
                                       'unit_mappings','invoices','invoice_revisions','invoice_lines','audit_events']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation_name);
    EXECUTE format('CREATE POLICY migrations ON public.%I TO profitguard_owner USING (true) WITH CHECK (true)', relation_name);
  END LOOP;
  FOREACH relation_name IN ARRAY ARRAY['suppliers','products','unit_mappings','invoices','invoice_revisions','invoice_lines']
  LOOP
    EXECUTE format('CREATE POLICY tenant_read ON public.%I FOR SELECT TO profitguard_app
      USING (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IS NOT NULL)', relation_name);
  END LOOP;
END $$;

CREATE POLICY own_membership ON public.memberships FOR SELECT TO profitguard_app
  USING (tenant_id = guard.tenant() AND issuer = guard.issuer() AND subject = guard.subject() AND active);
CREATE POLICY workspace_read ON public.organizations FOR SELECT TO profitguard_app
  USING (id = guard.tenant() AND (SELECT guard.member_role()) IS NOT NULL);
CREATE POLICY supplier_create ON public.suppliers FOR INSERT TO profitguard_app
  WITH CHECK (tenant_id = guard.tenant() AND (SELECT guard.member_role()) IN ('owner','admin','reviewer'));
GRANT SELECT ON public.organizations, public.memberships, public.suppliers, public.products,
  public.unit_mappings, public.invoices, public.invoice_revisions, public.invoice_lines TO profitguard_app;
GRANT INSERT (tenant_id,name) ON public.suppliers TO profitguard_app;

CREATE FUNCTION guard.list_workspaces(after_id uuid) RETURNS TABLE(id uuid, name text, role public."MemberRole", membership_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT o.id, o.name::text, m.role, m.id FROM public.organizations o
  JOIN public.memberships m ON m.tenant_id = o.id
  WHERE m.issuer = guard.issuer() AND m.subject = guard.subject() AND m.active
    AND (after_id IS NULL OR o.id > after_id)
  ORDER BY o.id LIMIT 101
$$;

CREATE FUNCTION guard.create_workspace(workspace_name text, zone text, iso_currency text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE result uuid;
BEGIN
  IF guard.issuer() IS NULL OR guard.subject() IS NULL THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_timezone_names WHERE name = zone) THEN RETURN NULL; END IF;
  INSERT INTO public.organizations(name,timezone,currency) VALUES (workspace_name,zone,iso_currency) RETURNING id INTO result;
  INSERT INTO public.memberships(tenant_id,issuer,subject,role,email) VALUES(result,guard.issuer(),guard.subject(),'owner',nullif(current_setting('profitguard.email',true),''));
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id) VALUES(result,guard.issuer(),guard.subject(),'workspace_created',result);
  RETURN result;
END $$;

CREATE FUNCTION guard.issue_invite(recipient text, requested_role public."MemberRole", digest text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE result uuid;
BEGIN
  PERFORM id FROM public.organizations WHERE id = guard.tenant() FOR UPDATE;
  IF coalesce(guard.member_role()::text,'') NOT IN ('owner','admin') OR requested_role = 'owner' THEN RETURN NULL; END IF;
  INSERT INTO public.invitations(tenant_id,issuer,email,role,token_hash,expires_at)
    VALUES(guard.tenant(),guard.issuer(),recipient,requested_role,digest,statement_timestamp() + interval '24 hours') RETURNING id INTO result;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id) VALUES(guard.tenant(),guard.issuer(),guard.subject(),'invitation_created',result);
  RETURN result;
END $$;

CREATE FUNCTION guard.accept_invite(digest text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE invite public.invitations%ROWTYPE; result uuid;
BEGIN
  SELECT * INTO invite FROM public.invitations WHERE token_hash = digest AND issuer = guard.issuer()
    AND email = nullif(current_setting('profitguard.email', true),'') AND accepted_at IS NULL
    AND expires_at > clock_timestamp() FOR UPDATE;
  IF NOT FOUND OR guard.subject() IS NULL OR invite.expires_at <= clock_timestamp() THEN RETURN NULL; END IF;
  INSERT INTO public.memberships(tenant_id,issuer,subject,role,email) VALUES(invite.tenant_id,invite.issuer,guard.subject(),invite.role,invite.email)
    ON CONFLICT (tenant_id,issuer,subject) DO NOTHING RETURNING id INTO result;
  IF result IS NULL THEN RETURN NULL; END IF;
  UPDATE public.invitations SET accepted_at = clock_timestamp() WHERE id = invite.id;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id) VALUES(invite.tenant_id,guard.issuer(),guard.subject(),'invitation_accepted',invite.id);
  RETURN result;
END $$;

CREATE FUNCTION guard.change_member(target uuid, new_role public."MemberRole", new_active boolean) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor public."MemberRole"; existing public.memberships%ROWTYPE;
BEGIN
  -- All owner-changing calls take this same lock before counting active owners.
  PERFORM id FROM public.organizations WHERE id = guard.tenant() FOR UPDATE;
  actor := guard.member_role();
  IF actor IS NULL THEN RETURN 404; END IF;
  IF actor NOT IN ('owner','admin') THEN RETURN 403; END IF;
  SELECT * INTO existing FROM public.memberships WHERE tenant_id = guard.tenant() AND id = target;
  IF NOT FOUND THEN RETURN 404; END IF;
  IF actor <> 'owner' AND (existing.role = 'owner' OR new_role = 'owner') THEN RETURN 403; END IF;
  IF existing.active AND existing.role = 'owner' AND (new_role <> 'owner' OR NOT new_active)
    AND NOT EXISTS (SELECT FROM public.memberships WHERE tenant_id = guard.tenant() AND id <> target AND active AND role = 'owner')
    THEN RETURN 409; END IF;
  UPDATE public.memberships SET role = new_role, active = new_active WHERE id = target AND tenant_id = guard.tenant();
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id,details)
    VALUES(guard.tenant(),guard.issuer(),guard.subject(),'membership_changed',target,
      jsonb_build_object('oldRole',existing.role,'oldActive',existing.active,'newRole',new_role,'newActive',new_active));
  RETURN 200;
END $$;

CREATE FUNCTION guard.list_members(after_id uuid) RETURNS TABLE(id uuid,email text,role public."MemberRole",active boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.id,m.email::text,m.role,m.active FROM public.memberships m
  WHERE m.tenant_id = guard.tenant() AND guard.member_role() IN ('owner','admin')
    AND (after_id IS NULL OR m.id > after_id) ORDER BY m.id LIMIT 101
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA guard FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.tenant(), guard.subject(), guard.issuer(), guard.member_role(),
  guard.list_members(uuid), guard.list_workspaces(uuid), guard.create_workspace(text,text,text), guard.issue_invite(text,public."MemberRole",text),
  guard.accept_invite(text), guard.change_member(uuid,public."MemberRole",boolean) TO profitguard_app;
COMMIT;
