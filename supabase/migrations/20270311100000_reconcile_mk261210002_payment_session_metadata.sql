-- Stage 2: Narrowly scoped one-row metadata reconciliation for genuine
-- completed scheduled trip MK-261210-002 (`payment_sessions.id = 5e262a23-da92-4b2c-9817-969432c6d2c2`).
--
-- Preconditions verified read-only prior to apply:
--   - Revolut order 6b1adda0-c919-aeea-b003-ce2e808e4754: provider_state = COMPLETED,
--     captured_amount_pence = 3250 === final_fare_pence = 3250, fee_status = ACTUAL (52p).
--   - Wallet ledger reconciled: PENDING +2762p, PENDING_RELEASE -2762p, NET +2762p.
--   - Open customer_receivables: 0 rows; refunded_amount_pence = 0; recovery_required = false.
--   - Root cause fixed permanently in sweep-revolut-stale-holds (Stage 1).
--
-- Zero new captures, refunds, authorisations, wallet credits, payout movements,
-- or invoice changes. Strictly guarded to this exact single row.

UPDATE public.payment_sessions
SET
  capture_confirmed_pence = 3250,
  capture_confirmation_state = 'FULLY_CAPTURED',
  payment_resolution_status = 'FINANCIAL_COMPLETION',
  updated_at = now()
WHERE id = '5e262a23-da92-4b2c-9817-969432c6d2c2'
  AND trip_id = '0df65e45-dcb0-4be1-b492-21ceb1f258b8'
  AND status = 'captured'
  AND provider_state = 'COMPLETED'
  AND captured_amount_pence = 3250
  AND COALESCE(refunded_amount_pence, 0) = 0
  AND recovery_required = false
  AND (
    capture_confirmed_pence IS NULL
    OR capture_confirmation_state IS NULL
    OR payment_resolution_status IS NULL
  );
