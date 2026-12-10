-- Narrowly scoped historical reconciliation for stale payment_resolution_status
-- on already-settled Revolut incremental-authorisation payment sessions (e.g. MK-261210-001).
--
-- Scope: ONLY rows where provider capture is ALREADY durably confirmed in full:
--   status = 'captured'
--   provider_state IN ('COMPLETED', 'CAPTURED')
--   capture_confirmation_state = 'FULLY_CAPTURED'
--   captured_amount_pence >= total_authorised_amount_pence (and > 0)
--   payment_resolution_status = 'ADDITIONAL_AUTHORISATION_PENDING'
--
-- ZERO provider calls, ZERO wallet/payout ledger entries, ZERO refunds,
-- ZERO invoice modifications. Pure status projection repair backed by
-- authoritative provider evidence already stored on the session row.

UPDATE public.payment_sessions
SET
  payment_resolution_status = 'FINANCIAL_COMPLETION',
  recovery_required = false,
  updated_at = NOW()
WHERE status = 'captured'
  AND provider_state IN ('COMPLETED', 'CAPTURED')
  AND capture_confirmation_state = 'FULLY_CAPTURED'
  AND COALESCE(captured_amount_pence, 0) > 0
  AND COALESCE(captured_amount_pence, 0) >= COALESCE(total_authorised_amount_pence, 0)
  AND payment_resolution_status = 'ADDITIONAL_AUTHORISATION_PENDING';
