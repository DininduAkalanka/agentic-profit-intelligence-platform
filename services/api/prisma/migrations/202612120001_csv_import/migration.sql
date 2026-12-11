-- A CSV import is replayed by key like the other invoice operations.
ALTER TABLE public.manual_receipts DROP CONSTRAINT manual_receipts_operation_check;
ALTER TABLE public.manual_receipts ADD CONSTRAINT manual_receipts_operation_check
  CHECK (operation IN ('create','approve','reject','amend','import'));
