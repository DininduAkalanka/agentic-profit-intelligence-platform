-- PostgreSQL runs this file as one implicit transaction. An explicit one would hide the message raised below.
-- Compare names without case, width, spacing or invisible characters. The digest keeps long names within the index row limit.
CREATE FUNCTION guard.catalog_key(label text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT sha256(convert_to(btrim(regexp_replace(regexp_replace(
    lower(normalize(label, NFKC) COLLATE "und-x-icu"),
    '[\u00ad\u200b-\u200f\u2060\ufeff]', '', 'g'), '\s+', ' ', 'g')), 'UTF8'))
$$;
REVOKE ALL ON FUNCTION guard.catalog_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION guard.catalog_key(text) TO profitguard_app;

-- Merging records would rewrite approved history, so a person has to resolve existing repeats.
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.suppliers GROUP BY tenant_id, guard.catalog_key(name) HAVING count(*) > 1)
    OR EXISTS (SELECT FROM public.products GROUP BY tenant_id, guard.catalog_key(name) HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'Rename repeated supplier and product names before applying this migration' USING ERRCODE = '23505';
  END IF;
END $$;

CREATE UNIQUE INDEX suppliers_tenant_id_name_key ON public.suppliers (tenant_id, guard.catalog_key(name));
CREATE UNIQUE INDEX products_tenant_id_name_key ON public.products (tenant_id, guard.catalog_key(name));
