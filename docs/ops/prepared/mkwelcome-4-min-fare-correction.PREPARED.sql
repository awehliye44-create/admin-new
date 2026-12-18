-- =============================================================================
-- PREPARED ONLY — DO NOT APPLY until owner explicitly approves.
-- MKWELCOME 4 configuration correction (future bookings only).
-- =============================================================================
--
-- Intended promotion:
--   Fixed discount: £5.00   → discount_value = 5.00
--   Minimum ride fare: £15.00 → min_fare_pence = 1500
--   Maximum discount: £5.00 → max_discount_pence = 500
--
-- Live bug (audit): min_fare_pence was stored as 15 (15 pence / £0.15) instead
-- of 1500 (£15.00). This statement corrects ONLY the MKWELCOME row matched below.
-- Does NOT rewrite historical trips, redemptions, settlements, or other campaigns.
--
-- Before apply: confirm the target row id/code in production.
-- After apply: Admin reload should show Minimum ride fare £15.00; Customer banner
-- subtitle / terms sync from structured fields on next Admin save (or update
-- banner_subtitle / terms here to match).

BEGIN;

-- Preview target (run SELECT first in production console):
-- SELECT id, code, discount_value, min_fare_pence, max_discount_pence,
--        banner_title, banner_subtitle, terms, status, is_enabled
-- FROM public.offers
-- WHERE upper(code) = 'MKWELCOME'
-- ORDER BY updated_at DESC NULLS LAST, created_at DESC;

-- Production row (verified 2026-12-18): code = 'MKWELCOME  4' (two spaces),
-- id = cb535bc5-39a7-4150-91ff-70feaede4dff, min_fare_pence currently 15 (bug).
UPDATE public.offers
SET
  discount_value = 5.00,
  min_fare_pence = 1500,
  max_discount_pence = 500,
  banner_subtitle = '£5.00 off your ride. Minimum ride fare: £15.00',
  terms = '£5.00 off the ride fare. minimum ride fare £15.00 (airport charges, scheduled booking fees, waiting, tips and other extras excluded). ONECAB-funded promotion — driver earnings unchanged.',
  updated_at = now()
WHERE id = 'cb535bc5-39a7-4150-91ff-70feaede4dff'
  AND code = 'MKWELCOME  4'
  AND min_fare_pence IS DISTINCT FROM 1500;

-- Verify:
-- SELECT id, code, discount_value, min_fare_pence, max_discount_pence,
--        banner_subtitle, terms
-- FROM public.offers
-- WHERE id = 'cb535bc5-39a7-4150-91ff-70feaede4dff';

COMMIT;
