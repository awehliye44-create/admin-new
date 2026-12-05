-- MK-261205-003 final verification follow-up.
--
-- Evidence-based historical correction:
--   expired offers with no presentation proof (ack_at/delivered_at null) are
--   technical delivery/presentation misses — stamp non_driver_fault and clear
--   any incorrectly set responded_at so acceptance % / ranking / standards
--   trends no longer treat them as driver non-response.
--
-- Does NOT touch:
--   - status=declined (genuine declines)
--   - expired/revoked rows that already have ack_at or delivered_at (presented)
--   - rows already classified non_driver_fault

UPDATE public.ride_offers ro
SET
  delivery_trace = COALESCE(ro.delivery_trace, '{}'::jsonb) || jsonb_build_object(
    'non_driver_fault', true,
    'reassigned_reason', COALESCE(ro.delivery_trace->>'reassigned_reason', 'booking_received_miss'),
    'responded_at_suppressed', true,
    'expired_via', 'historical_backfill_unacked_expiry',
    'backfilled_at', now()
  ),
  responded_at = NULL,
  updated_at = now()
WHERE ro.status = 'expired'
  AND ro.ack_at IS NULL
  AND ro.delivered_at IS NULL
  AND COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'
  AND ro.created_at >= (now() - INTERVAL '180 days');
