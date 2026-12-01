-- Restore authenticated EXECUTE for Edge functions that call RPCs with the
-- caller's user JWT (anon key + Authorization bearer) — not service_role.
--
-- Cause: 20270308150000 classified these as EDGE_SERVICE_ONLY and revoked
-- authenticated. Lovable correctly flagged passenger/driver detail lookups.
--
-- Confirmed userClient.rpc callers:
--   customer-trip-driver-details → get_my_last_trip_driver_details()
--   driver-trip-passenger-details → get_trip_passenger_details(uuid)
--   get-driver-offer-snapshot → validate_driver_offer(uuid, uuid)
--   driver-pending-offers → record_booking_delivery(...)
--
-- Keep PUBLIC/anon revoked. Retain service_role.
-- get_trip_driver_details(uuid) was never revoked (still authenticated).

BEGIN;

REVOKE ALL ON FUNCTION public.get_my_last_trip_driver_details() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_my_last_trip_driver_details() FROM anon;
GRANT EXECUTE ON FUNCTION public.get_my_last_trip_driver_details() TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_last_trip_driver_details() TO service_role;

REVOKE ALL ON FUNCTION public.get_trip_passenger_details(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_trip_passenger_details(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.get_trip_passenger_details(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_trip_passenger_details(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.validate_driver_offer(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.validate_driver_offer(uuid, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.validate_driver_offer(uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.validate_driver_offer(uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) FROM anon;
GRANT EXECUTE ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) TO service_role;

COMMIT;
