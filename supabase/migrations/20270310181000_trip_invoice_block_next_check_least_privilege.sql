-- Least privilege for trip_invoice_block_next_check(integer, timestamptz) (introduced 20270310180000).
--
-- Caller audit 2026-12-07 07:40 UTC: no references in admin-new/src, admin-new Edge
-- functions, Driver or Customer native sources. The only consumers are the
-- service-role invoice pipeline (trip-invoice-process / sweep-pending-trip-invoices
-- compute the same schedule in TypeScript) and Admin SQL parity. Supabase default
-- privileges had granted EXECUTE to authenticated via ALTER DEFAULT PRIVILEGES; the
-- 180000 REVOKE ... FROM PUBLIC did not remove that explicit grant.
--
-- Pure IMMUTABLE arithmetic — no data access — so exposure is not a data risk, but
-- there is no legitimate client-side caller and the sibling cron / ops functions are
-- postgres (+ service_role) only. Align.

REVOKE EXECUTE ON FUNCTION public.trip_invoice_block_next_check(integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trip_invoice_block_next_check(integer, timestamptz)
  TO service_role;
