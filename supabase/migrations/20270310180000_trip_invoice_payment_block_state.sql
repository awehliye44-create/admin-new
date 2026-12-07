-- Approved 2026-12-07 06:48 UTC (invoice payment-block architecture).
--
-- Invoice-specific payment-gate block state with bounded revalidation.
-- Replaces the implicit "re-invoke every 5 minutes forever" behaviour of
-- sweep-pending-trip-invoices for trips the payment gate keeps blocking.
--
--   • Not terminal: next_check_at is always set (15 m → 1 h → 6 h → 24 h cap).
--   • Not invoice_email_status: that column describes email delivery only.
--   • Cleared by trip-invoice-process the moment the payment state becomes
--     invoice-eligible (targeted recovery), so refunds / re-captures / fare
--     corrections unblock automatically on the next bounded check.

ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS invoice_payment_block_state text
    CHECK (invoice_payment_block_state IS NULL OR invoice_payment_block_state IN ('payment_gate')),
  ADD COLUMN IF NOT EXISTS invoice_payment_block_reason text,
  ADD COLUMN IF NOT EXISTS invoice_payment_block_first_at timestamptz,
  ADD COLUMN IF NOT EXISTS invoice_payment_block_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS invoice_payment_block_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS invoice_payment_block_next_check_at timestamptz;

COMMENT ON COLUMN public.trips.invoice_payment_block_state IS
  'Invoice payment-gate block (payment_gate) — bounded revalidation via invoice_payment_block_next_check_at; never terminal; cleared on eligibility.';
COMMENT ON COLUMN public.trips.invoice_payment_block_next_check_at IS
  'sweep-pending-trip-invoices skips the trip until this instant (15m/1h/6h/24h cap).';

-- Sweep predicate support: completed, no PDF yet, due for (re)check.
CREATE INDEX IF NOT EXISTS trips_invoice_sweep_due_idx
  ON public.trips (completed_at)
  WHERE status = 'completed'
    AND invoice_email_sent = false
    AND invoice_generated_at IS NULL
    AND invoice_pdf_url IS NULL;

-- Bounded backoff in SQL for admin / RPC parity with _shared/tripInvoiceBlockState.ts
CREATE OR REPLACE FUNCTION public.trip_invoice_block_next_check(p_attempts integer, p_now timestamptz DEFAULT now())
RETURNS timestamptz
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_now + CASE
    WHEN p_attempts <= 1 THEN interval '15 minutes'
    WHEN p_attempts = 2 THEN interval '1 hour'
    WHEN p_attempts = 3 THEN interval '6 hours'
    ELSE interval '24 hours'
  END;
$$;

REVOKE ALL ON FUNCTION public.trip_invoice_block_next_check(integer, timestamptz) FROM PUBLIC;
