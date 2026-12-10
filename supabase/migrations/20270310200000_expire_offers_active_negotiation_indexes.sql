-- P0 expire-offers permanent optimisation:
-- Eliminate repeated scans and seq-scans of historical revoked/terminal ride_offers
-- while preserving 100% of historical offer records for financial, negotiation,
-- and dispatch audit evidence (ZERO rows deleted).
--
-- Companion Edge Function repair (expire-offers/index.ts) filters all three
-- negotiation timeout queries to status IN ('pending', 'countered'), matching
-- public.expire_offers_sweep_has_work() 1:1.

CREATE INDEX IF NOT EXISTS idx_ride_offers_active_waiting_customer
  ON public.ride_offers (customer_respond_by)
  WHERE status IN ('pending', 'countered')
    AND negotiation_status = 'waiting_customer'
    AND customer_respond_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ride_offers_active_driver_respond_by
  ON public.ride_offers (driver_respond_by)
  WHERE status IN ('pending', 'countered')
    AND negotiation_status = 'waiting_driver_final'
    AND driver_respond_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ride_offers_active_grace_window_expires_at
  ON public.ride_offers (grace_window_expires_at)
  WHERE status IN ('pending', 'countered')
    AND negotiation_status = 'declined_customer_awaiting_driver'
    AND grace_window_expires_at IS NOT NULL;
