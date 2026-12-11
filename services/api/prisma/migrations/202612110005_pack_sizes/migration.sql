-- A pack size is never edited. A correction adds the next version, so approved invoices keep the size they used.
ALTER TABLE public.unit_mappings
  ADD COLUMN label varchar(120) NOT NULL DEFAULT 'Pack' CHECK (length(btrim(label)) > 0),
  ADD COLUMN evidence varchar(500);

CREATE UNIQUE INDEX unit_mappings_tenant_id_supplier_id_product_id_label_version_key
  ON public.unit_mappings (tenant_id, supplier_id, product_id, guard.catalog_key(label), version);

-- The application has no INSERT grant on this table. Every size goes through this check and its audit event.
CREATE FUNCTION guard.approve_pack(supplier uuid, product uuid, pack text, factor numeric, source text)
RETURNS TABLE(outcome integer, mapping_id uuid, mapping_version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE reviewer uuid; latest public.unit_mappings%ROWTYPE;
BEGIN
  reviewer := guard.lock_reviewer();
  IF reviewer IS NULL THEN RETURN QUERY SELECT 403, NULL::uuid, NULL::integer; RETURN; END IF;
  -- Locking the product puts competing versions in order.
  PERFORM p.id FROM public.products p WHERE p.tenant_id = guard.tenant() AND p.id = product FOR NO KEY UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.suppliers s WHERE s.tenant_id = guard.tenant() AND s.id = supplier) THEN
    RETURN QUERY SELECT 404, NULL::uuid, NULL::integer; RETURN;
  END IF;
  SELECT * INTO latest FROM public.unit_mappings m WHERE m.tenant_id = guard.tenant() AND m.supplier_id = supplier
    AND m.product_id = product AND guard.catalog_key(m.label) = guard.catalog_key(pack) ORDER BY m.version DESC LIMIT 1;
  IF latest.base_units_per_pack = factor THEN RETURN QUERY SELECT 409, latest.id, latest.version; RETURN; END IF;
  mapping_version := coalesce(latest.version, 0) + 1;
  INSERT INTO public.unit_mappings(tenant_id,supplier_id,product_id,approved_by,base_units_per_pack,version,label,evidence)
    VALUES(guard.tenant(),supplier,product,reviewer,factor,mapping_version,pack,source) RETURNING id INTO mapping_id;
  INSERT INTO public.audit_events(tenant_id,actor_issuer,actor_subject,action,target_id,details)
    VALUES(guard.tenant(),guard.issuer(),guard.subject(),'pack_size_approved',mapping_id,
      jsonb_build_object('label',pack,'baseUnitsPerPack',factor::text,'version',mapping_version,'evidence',source));
  outcome := 201;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION guard.approve_pack(uuid,uuid,text,numeric,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.approve_pack(uuid,uuid,text,numeric,text) TO profitguard_app;
