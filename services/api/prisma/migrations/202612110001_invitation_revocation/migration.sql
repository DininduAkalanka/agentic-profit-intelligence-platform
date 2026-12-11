BEGIN;

ALTER TABLE public.invitations ADD COLUMN invited_by uuid, ADD COLUMN revoked_at timestamptz(3);
ALTER TABLE public.invitations ADD CONSTRAINT invitations_tenant_id_invited_by_fkey
  FOREIGN KEY (tenant_id,invited_by) REFERENCES public.memberships(tenant_id,id) ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE public.invitations ADD CHECK (accepted_at IS NULL OR revoked_at IS NULL);

-- Recover the inviter of existing invitations from the audit trail, then cancel any that can no longer be accepted.
UPDATE public.invitations i SET invited_by = m.id
  FROM public.audit_events e
  JOIN public.memberships m ON m.tenant_id = e.tenant_id AND m.issuer = e.actor_issuer AND m.subject = e.actor_subject
  WHERE e.tenant_id = i.tenant_id AND e.target_id = i.id AND e.action = 'invitation_created';
UPDATE public.invitations i SET revoked_at = clock_timestamp()
  WHERE accepted_at IS NULL AND NOT EXISTS (SELECT FROM public.memberships m
    WHERE m.tenant_id = i.tenant_id AND m.id = i.invited_by AND m.active AND m.role IN ('owner','admin'));

CREATE OR REPLACE FUNCTION guard.issue_invite(recipient text, requested_role public."MemberRole", digest text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE result uuid; inviter uuid;
BEGIN
  PERFORM id FROM public.organizations WHERE id = guard.tenant() FOR UPDATE;
  SELECT id INTO inviter FROM public.memberships WHERE tenant_id = guard.tenant() AND issuer = guard.issuer()
    AND subject = guard.subject() AND active AND role IN ('owner','admin');
  IF inviter IS NULL OR requested_role = 'owner' THEN RETURN NULL; END IF;
  INSERT INTO public.invitations(tenant_id,issuer,email,role,token_hash,expires_at,invited_by)
    VALUES(guard.tenant(),guard.issuer(),recipient,requested_role,digest,statement_timestamp() + interval '24 hours',inviter) RETURNING id INTO result;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id) VALUES(guard.tenant(),guard.issuer(),guard.subject(),'invitation_created',result);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION guard.accept_invite(digest text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE invite public.invitations%ROWTYPE; workspace uuid; result uuid;
BEGIN
  IF guard.subject() IS NULL THEN RETURN NULL; END IF;
  SELECT tenant_id INTO workspace FROM public.invitations WHERE token_hash = digest AND issuer = guard.issuer()
    AND email = nullif(current_setting('profitguard.email', true),'');
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Match membership administration's organization-first lock order, so the inviter cannot lose access midway.
  PERFORM id FROM public.organizations WHERE id = workspace FOR SHARE;
  SELECT * INTO invite FROM public.invitations i WHERE token_hash = digest AND tenant_id = workspace
    AND issuer = guard.issuer() AND email = nullif(current_setting('profitguard.email', true),'')
    AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()
    AND EXISTS (SELECT FROM public.memberships m WHERE m.tenant_id = i.tenant_id AND m.id = i.invited_by
      AND m.active AND m.role IN ('owner','admin'))
    FOR UPDATE;
  IF NOT FOUND OR invite.expires_at <= clock_timestamp() THEN RETURN NULL; END IF;
  INSERT INTO public.memberships(tenant_id,issuer,subject,role,email) VALUES(invite.tenant_id,invite.issuer,guard.subject(),invite.role,invite.email)
    ON CONFLICT (tenant_id,issuer,subject) DO NOTHING RETURNING id INTO result;
  IF result IS NULL THEN RETURN NULL; END IF;
  UPDATE public.invitations SET accepted_at = clock_timestamp() WHERE id = invite.id;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id) VALUES(invite.tenant_id,guard.issuer(),guard.subject(),'invitation_accepted',invite.id);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION guard.change_member(target uuid, new_role public."MemberRole", new_active boolean) RETURNS integer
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
  -- Someone who can no longer invite leaves no usable invitations behind. A removed member cannot return on one either.
  WITH cancelled AS (
    UPDATE public.invitations SET revoked_at = clock_timestamp()
    WHERE tenant_id = guard.tenant() AND accepted_at IS NULL AND revoked_at IS NULL
      AND ((invited_by = target AND NOT (new_active AND new_role IN ('owner','admin')))
        OR (NOT new_active AND issuer = existing.issuer AND email = existing.email))
    RETURNING id
  )
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id,details)
    SELECT guard.tenant(),guard.issuer(),guard.subject(),'invitation_revoked',id,
      jsonb_build_object('cause','member_access_changed') FROM cancelled;
  RETURN 200;
END $$;

CREATE FUNCTION guard.list_invitations(after_id uuid) RETURNS TABLE(id uuid,email text,role public."MemberRole",expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT i.id,i.email::text,i.role,i.expires_at FROM public.invitations i
  WHERE i.tenant_id = guard.tenant() AND guard.member_role() IN ('owner','admin')
    AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > statement_timestamp()
    AND (after_id IS NULL OR i.id > after_id) ORDER BY i.id LIMIT 101
$$;

CREATE FUNCTION guard.revoke_invite(target uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM id FROM public.organizations WHERE id = guard.tenant() FOR UPDATE;
  IF coalesce(guard.member_role()::text,'') NOT IN ('owner','admin') THEN RETURN 403; END IF;
  UPDATE public.invitations SET revoked_at = clock_timestamp()
    WHERE tenant_id = guard.tenant() AND id = target AND accepted_at IS NULL AND revoked_at IS NULL;
  IF NOT FOUND THEN RETURN 404; END IF;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id)
    VALUES(guard.tenant(),guard.issuer(),guard.subject(),'invitation_revoked',target);
  RETURN 200;
END $$;
REVOKE ALL ON FUNCTION guard.list_invitations(uuid), guard.revoke_invite(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.list_invitations(uuid), guard.revoke_invite(uuid) TO profitguard_app;

COMMIT;
