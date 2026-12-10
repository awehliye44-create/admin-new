-- Narrowly scoped historical reconciliation for stale payment_resolution_status
-- on already-settled Revolut incremental-authorisation payment sessions (5 verified rows).
--
-- Scope: ONLY rows where provider capture is ALREADY durably confirmed in full,
-- confirmed capture covers the trip's authoritative payable (final_fare_pence + tip_amount_pence),
-- and zero open customer_receivables exist for the trip:
--   status = 'captured'
--   provider_state IN ('COMPLETED', 'CAPTURED')
--   capture_confirmation_state = 'FULLY_CAPTURED'
--   COALESCE(capture_confirmed_pence, captured_amount_pence, 0) >= GREATEST(
--     COALESCE(total_authorised_amount_pence, 0),
--     COALESCE(t.final_fare_pence, 0) + COALESCE(t.tip_amount_pence, 0)
--   )
--   payment_resolution_status = 'ADDITIONAL_AUTHORISATION_PENDING'
--   NO open customer_receivables for the trip
--
-- ZERO provider calls, ZERO wallet/payout ledger entries, ZERO refunds,
-- ZERO invoice modifications.

UPDATE public.payment_sessions AS ps
SET
  payment_resolution_status = 'FINANCIAL_COMPLETION',
  recovery_required = false,
  updated_at = NOW()
FROM public.trips AS t
WHERE t.id = ps.trip_id
  AND ps.status = 'captured'
  AND ps.provider_state IN ('COMPLETED', 'CAPTURED')
  AND ps.capture_confirmation_state = 'FULLY_CAPTURED'
  AND COALESCE(ps.capture_confirmed_pence, ps.captured_amount_pence, 0) > 0
  AND COALESCE(ps.capture_confirmed_pence, ps.captured_amount_pence, 0) >= GREATEST(
    COALESCE(ps.total_authorised_amount_pence, 0),
    COALESCE(t.final_fare_pence, 0) + COALESCE(t.tip_amount_pence, 0)
  )
  AND ps.payment_resolution_status = 'ADDITIONAL_AUTHORISATION_PENDING'
  AND NOT EXISTS (
    SELECT 1
    FROM public.customer_receivables cr
    WHERE cr.source_trip_id = ps.trip_id
      AND cr.status NOT IN ('SETTLED', 'WAIVED', 'CANCELLED')
  );
