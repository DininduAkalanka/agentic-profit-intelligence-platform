-- PostgreSQL runs this file as one implicit transaction. An explicit one would hide the message raised below.
-- Keep who approved an invoice, and the amounts and tax basis behind each cost, with the approved record.
ALTER TABLE public.invoice_revisions
  ADD COLUMN invoice_number varchar(80),
  ADD COLUMN total numeric(16,2),
  ADD COLUMN header_discount numeric(16,2),
  ADD COLUMN fees numeric(16,2),
  ADD COLUMN freight_basis text,
  ADD COLUMN approved_by uuid,
  ADD COLUMN approved_at timestamptz(3),
  ADD COLUMN reason varchar(500);

ALTER TABLE public.invoice_lines
  ADD COLUMN position integer,
  ADD COLUMN quantity numeric(20,6),
  ADD COLUMN unit text,
  ADD COLUMN base_unit text,
  ADD COLUMN subtotal numeric(16,2),
  ADD COLUMN line_discount numeric(16,2),
  ADD COLUMN allocated_discount numeric(16,2),
  ADD COLUMN discount_eligible boolean,
  ADD COLUMN tax numeric(16,2),
  ADD COLUMN tax_treatment text;

-- Existing approvals: the values come from the exact draft that was approved and from its audit event.
UPDATE public.invoice_revisions r SET
    invoice_number = d.payload->>'invoiceNumber', total = (d.payload->>'total')::numeric,
    header_discount = (d.payload->>'headerDiscount')::numeric, fees = (d.payload->>'fees')::numeric,
    freight_basis = d.payload->>'freightBasis', approved_by = m.id, approved_at = e.created_at, reason = e.details->>'reason'
  FROM public.manual_drafts d, public.audit_events e, public.memberships m
  WHERE (d.tenant_id, d.document_id, d.revision, d.id) = (r.tenant_id, r.invoice_id, r.revision, r.id)
    AND (e.tenant_id, e.target_id, e.action) = (r.tenant_id, r.invoice_id, 'manual_approved')
    AND (e.details->>'revision')::integer = r.revision
    AND (m.tenant_id, m.issuer, m.subject) = (e.tenant_id, e.actor_issuer, e.actor_subject);

-- The first two hexadecimal digits of a line ID are its position in the draft.
UPDATE public.invoice_lines l SET
    position = s.position, quantity = (s.line->>'quantity')::numeric, unit = s.line->>'unit', base_unit = p.base_unit,
    subtotal = (s.line->>'subtotal')::numeric, line_discount = (s.line->>'lineDiscount')::numeric,
    discount_eligible = (s.line->>'discountEligible')::boolean, tax = (s.line->>'tax')::numeric, tax_treatment = s.line->>'taxTreatment',
    allocated_discount = (s.line->>'subtotal')::numeric - (s.line->>'lineDiscount')::numeric - l.net_cost
      + CASE s.line->>'taxTreatment' WHEN 'nonrecoverable' THEN (s.line->>'tax')::numeric ELSE 0 END
  FROM (SELECT d.tenant_id, d.id AS draft_id, x.line, (x.n - 1)::integer AS position
        FROM public.manual_drafts d CROSS JOIN LATERAL jsonb_array_elements(d.payload->'lines') WITH ORDINALITY AS x(line, n)) s,
    public.products p
  WHERE (s.tenant_id, s.draft_id) = (l.tenant_id, l.revision_id)
    AND s.position = ('x' || left(l.id::text, 2))::bit(8)::integer AND s.line->>'productId' = l.product_id::text
    AND (p.tenant_id, p.id) = (l.tenant_id, l.product_id);

DO $$
BEGIN
  IF EXISTS (SELECT FROM public.invoice_revisions WHERE approved_by IS NULL OR total IS NULL)
    OR EXISTS (SELECT FROM public.invoice_lines WHERE position IS NULL) THEN
    RAISE EXCEPTION 'An approved invoice does not match its saved draft and audit event. Nothing was changed' USING ERRCODE = '23502';
  END IF;
END $$;

ALTER TABLE public.invoice_revisions
  ALTER COLUMN invoice_number SET NOT NULL,
  ALTER COLUMN total SET NOT NULL,
  ALTER COLUMN header_discount SET NOT NULL,
  ALTER COLUMN fees SET NOT NULL,
  ALTER COLUMN freight_basis SET NOT NULL,
  ALTER COLUMN approved_by SET NOT NULL,
  ALTER COLUMN approved_at SET DEFAULT now(),
  ALTER COLUMN approved_at SET NOT NULL,
  ALTER COLUMN reason SET NOT NULL,
  ADD CONSTRAINT invoice_revisions_amounts CHECK (
    total >= 0 AND header_discount >= 0 AND fees >= 0 AND 'NaN'::numeric NOT IN (total, header_discount, fees)),
  ADD CONSTRAINT invoice_revisions_freight CHECK (freight_basis = 'excluded'),
  ADD CONSTRAINT invoice_revisions_tenant_id_approved_by_fkey FOREIGN KEY (tenant_id, approved_by)
    REFERENCES public.memberships(tenant_id, id) ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE public.invoice_lines
  ALTER COLUMN position SET NOT NULL,
  ALTER COLUMN quantity SET NOT NULL,
  ALTER COLUMN unit SET NOT NULL,
  ALTER COLUMN base_unit SET NOT NULL,
  ALTER COLUMN subtotal SET NOT NULL,
  ALTER COLUMN line_discount SET NOT NULL,
  ALTER COLUMN allocated_discount SET NOT NULL,
  ALTER COLUMN tax SET NOT NULL,
  ALTER COLUMN tax_treatment SET NOT NULL,
  ADD CONSTRAINT invoice_lines_tenant_id_revision_id_position_key UNIQUE (tenant_id, revision_id, position),
  ADD CONSTRAINT invoice_lines_position CHECK (position >= 0),
  ADD CONSTRAINT invoice_lines_quantity CHECK (quantity > 0 AND quantity <> 'NaN'::numeric),
  ADD CONSTRAINT invoice_lines_units CHECK (base_unit IN ('g','kg','mL','L','each')
    AND unit IN ('g','kg','mL','L','each','pack') AND (unit = 'pack') = (mapping_id IS NOT NULL)),
  ADD CONSTRAINT invoice_lines_amounts CHECK (subtotal >= 0 AND line_discount >= 0 AND allocated_discount >= 0 AND tax >= 0
    AND 'NaN'::numeric NOT IN (subtotal, line_discount, allocated_discount, tax)),
  ADD CONSTRAINT invoice_lines_tax CHECK (tax_treatment IN ('recoverable','nonrecoverable')),
  -- The comparable cost must follow from the recorded amounts.
  ADD CONSTRAINT invoice_lines_cost CHECK (net_cost = subtotal - line_discount - allocated_discount
    + CASE tax_treatment WHEN 'nonrecoverable' THEN tax ELSE 0 END);

-- A reviewer can record an approval only under their own membership.
DROP POLICY reviewer_create ON public.invoice_revisions;
CREATE POLICY reviewer_create ON public.invoice_revisions FOR INSERT TO profitguard_app
  WITH CHECK (tenant_id = guard.tenant() AND approved_by = (SELECT guard.lock_reviewer()));
