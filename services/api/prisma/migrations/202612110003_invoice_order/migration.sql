-- Invoices were listed by random ID. Record when each was created so the newest can come first.
ALTER TABLE public.manual_documents ADD COLUMN created_at timestamptz(3);

UPDATE public.manual_documents document SET created_at = draft.created_at
  FROM public.manual_drafts draft
  WHERE draft.tenant_id = document.tenant_id AND draft.document_id = document.id AND draft.revision = 1;

ALTER TABLE public.manual_documents ALTER COLUMN created_at SET DEFAULT now(), ALTER COLUMN created_at SET NOT NULL;

CREATE INDEX manual_documents_tenant_id_created_at_id_idx ON public.manual_documents(tenant_id, created_at, id);
