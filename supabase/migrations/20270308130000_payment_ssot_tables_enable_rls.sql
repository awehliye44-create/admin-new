-- Harden payment SSOT ledger tables: enable RLS.
-- Tables were created with REVOKE from anon/authenticated (service_role only),
-- but RLS was left off — Supabase security email rls_disabled_in_public (2026-11-28).
-- service_role bypasses RLS; no client policies intentionally (deny-by-default).

ALTER TABLE public.payment_financial_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_financial_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_payable_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_ssot_cutover ENABLE ROW LEVEL SECURITY;

-- Belt-and-suspenders: keep client roles locked out even if GRANT drifts.
REVOKE ALL ON TABLE public.payment_financial_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.payment_financial_operations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.payment_payable_snapshots FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.payment_ssot_cutover FROM PUBLIC, anon, authenticated;
