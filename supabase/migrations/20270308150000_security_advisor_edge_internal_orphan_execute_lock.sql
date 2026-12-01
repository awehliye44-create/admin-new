-- ============================================================
-- Security Advisor WARN cleanup — safe ACL pass (2026-12-01).
--
-- ACL only. No bodies, owners, SECURITY mode, volatility, or
-- search_path changes. Does not invoke any function.
--
-- EDGE_SERVICE_ONLY (revoke PUBLIC/anon/authenticated; keep service_role):
--   admin_driver_financial_repair_lock(uuid, boolean)
--   admin_scheduled_emergency_mutate(text, uuid, uuid, text, jsonb, jsonb)
--   claim_document_storage_cleanup_batch(integer)
--   complete_document_storage_cleanup(uuid, boolean, text)
--   get_my_last_trip_driver_details()
--   get_trip_passenger_details(uuid)
--   record_booking_delivery(uuid, text, uuid, uuid, text, jsonb)
--   resolve_current_vehicle_id(uuid)
--   validate_driver_offer(uuid, uuid)
--   decline_scheduled_ride(uuid, uuid, text)
--   process_document_storage_cleanup_batch(integer)
--
-- POSTGRES_INTERNAL (revoke PUBLIC/anon/authenticated/service_role;
-- postgres owner retains EXECUTE):
--   admin_assert_staff_page(text)
--   admin_assert_staff_any_page(text[])
--   admin_get_user_email(uuid)
--   document_storage_path_is_current_reference(text)
--   enqueue_document_storage_cleanup(text, text)
--   resolve_driver_tier_commission_percent(uuid, uuid)
--   resolve_trip_active_vehicle_id(uuid)
--   resolve_vehicle_document_target(uuid)
--   driver_has_eligible_trip_vehicle(uuid)
--   is_commission_wallet_reserve_enabled(uuid)
--
-- ORPHAN (same full revoke; types/tests only, no prod caller):
--   can_corporate_user_view_driver(uuid, uuid)
--   finance_write_off_shortfall_exception(uuid, text)
--   touch_driver_offer_realtime_seen()
--   admin_remove_corporate_request(uuid)
--   admin_restore_corporate_request(uuid)
--
-- Explicitly excluded (AUTHENTICATED_REQUIRED): client/Admin/Driver/
-- Corporate RPCs, RLS helpers, presence/GPS, vehicle lifecycle Admin,
-- corporate trip activate/discard, passenger_map_nearby_drivers, etc.
-- ============================================================

BEGIN;

-- ----- EDGE_SERVICE_ONLY -----
REVOKE ALL ON FUNCTION public.admin_driver_financial_repair_lock(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_driver_financial_repair_lock(uuid, boolean) FROM anon;
REVOKE ALL ON FUNCTION public.admin_driver_financial_repair_lock(uuid, boolean) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.admin_driver_financial_repair_lock(uuid, boolean) TO service_role;

REVOKE ALL ON FUNCTION public.admin_scheduled_emergency_mutate(text, uuid, uuid, text, jsonb, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_scheduled_emergency_mutate(text, uuid, uuid, text, jsonb, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.admin_scheduled_emergency_mutate(text, uuid, uuid, text, jsonb, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.admin_scheduled_emergency_mutate(text, uuid, uuid, text, jsonb, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.claim_document_storage_cleanup_batch(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_document_storage_cleanup_batch(integer) FROM anon;
REVOKE ALL ON FUNCTION public.claim_document_storage_cleanup_batch(integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.claim_document_storage_cleanup_batch(integer) TO service_role;

REVOKE ALL ON FUNCTION public.complete_document_storage_cleanup(uuid, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_document_storage_cleanup(uuid, boolean, text) FROM anon;
REVOKE ALL ON FUNCTION public.complete_document_storage_cleanup(uuid, boolean, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.complete_document_storage_cleanup(uuid, boolean, text) TO service_role;

REVOKE ALL ON FUNCTION public.get_my_last_trip_driver_details() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_my_last_trip_driver_details() FROM anon;
REVOKE ALL ON FUNCTION public.get_my_last_trip_driver_details() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_last_trip_driver_details() TO service_role;

REVOKE ALL ON FUNCTION public.get_trip_passenger_details(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_trip_passenger_details(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.get_trip_passenger_details(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.get_trip_passenger_details(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.record_booking_delivery(uuid, text, uuid, uuid, text, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_current_vehicle_id(uuid) TO service_role;

REVOKE ALL ON FUNCTION public.validate_driver_offer(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.validate_driver_offer(uuid, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.validate_driver_offer(uuid, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.validate_driver_offer(uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION public.decline_scheduled_ride(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.decline_scheduled_ride(uuid, uuid, text) FROM anon;
REVOKE ALL ON FUNCTION public.decline_scheduled_ride(uuid, uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.decline_scheduled_ride(uuid, uuid, text) TO service_role;

REVOKE ALL ON FUNCTION public.process_document_storage_cleanup_batch(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.process_document_storage_cleanup_batch(integer) FROM anon;
REVOKE ALL ON FUNCTION public.process_document_storage_cleanup_batch(integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.process_document_storage_cleanup_batch(integer) TO service_role;

-- ----- POSTGRES_INTERNAL -----
REVOKE ALL ON FUNCTION public.admin_assert_staff_page(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_assert_staff_page(text) FROM anon;
REVOKE ALL ON FUNCTION public.admin_assert_staff_page(text) FROM authenticated;
REVOKE ALL ON FUNCTION public.admin_assert_staff_page(text) FROM service_role;

REVOKE ALL ON FUNCTION public.admin_assert_staff_any_page(text[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_assert_staff_any_page(text[]) FROM anon;
REVOKE ALL ON FUNCTION public.admin_assert_staff_any_page(text[]) FROM authenticated;
REVOKE ALL ON FUNCTION public.admin_assert_staff_any_page(text[]) FROM service_role;

REVOKE ALL ON FUNCTION public.admin_get_user_email(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_get_user_email(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.admin_get_user_email(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.admin_get_user_email(uuid) FROM service_role;

REVOKE ALL ON FUNCTION public.document_storage_path_is_current_reference(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.document_storage_path_is_current_reference(text) FROM anon;
REVOKE ALL ON FUNCTION public.document_storage_path_is_current_reference(text) FROM authenticated;
REVOKE ALL ON FUNCTION public.document_storage_path_is_current_reference(text) FROM service_role;

REVOKE ALL ON FUNCTION public.enqueue_document_storage_cleanup(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.enqueue_document_storage_cleanup(text, text) FROM anon;
REVOKE ALL ON FUNCTION public.enqueue_document_storage_cleanup(text, text) FROM authenticated;
REVOKE ALL ON FUNCTION public.enqueue_document_storage_cleanup(text, text) FROM service_role;

REVOKE ALL ON FUNCTION public.resolve_driver_tier_commission_percent(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_driver_tier_commission_percent(uuid, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_driver_tier_commission_percent(uuid, uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.resolve_driver_tier_commission_percent(uuid, uuid) FROM service_role;

REVOKE ALL ON FUNCTION public.resolve_trip_active_vehicle_id(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_trip_active_vehicle_id(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_trip_active_vehicle_id(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.resolve_trip_active_vehicle_id(uuid) FROM service_role;

REVOKE ALL ON FUNCTION public.resolve_vehicle_document_target(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_vehicle_document_target(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_vehicle_document_target(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.resolve_vehicle_document_target(uuid) FROM service_role;

REVOKE ALL ON FUNCTION public.driver_has_eligible_trip_vehicle(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.driver_has_eligible_trip_vehicle(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.driver_has_eligible_trip_vehicle(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.driver_has_eligible_trip_vehicle(uuid) FROM service_role;

REVOKE ALL ON FUNCTION public.is_commission_wallet_reserve_enabled(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_commission_wallet_reserve_enabled(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.is_commission_wallet_reserve_enabled(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.is_commission_wallet_reserve_enabled(uuid) FROM service_role;

-- ----- ORPHAN -----
REVOKE ALL ON FUNCTION public.can_corporate_user_view_driver(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.can_corporate_user_view_driver(uuid, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.can_corporate_user_view_driver(uuid, uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.can_corporate_user_view_driver(uuid, uuid) FROM service_role;

REVOKE ALL ON FUNCTION public.finance_write_off_shortfall_exception(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_write_off_shortfall_exception(uuid, text) FROM anon;
REVOKE ALL ON FUNCTION public.finance_write_off_shortfall_exception(uuid, text) FROM authenticated;
REVOKE ALL ON FUNCTION public.finance_write_off_shortfall_exception(uuid, text) FROM service_role;

REVOKE ALL ON FUNCTION public.touch_driver_offer_realtime_seen() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.touch_driver_offer_realtime_seen() FROM anon;
REVOKE ALL ON FUNCTION public.touch_driver_offer_realtime_seen() FROM authenticated;
REVOKE ALL ON FUNCTION public.touch_driver_offer_realtime_seen() FROM service_role;

REVOKE ALL ON FUNCTION public.admin_remove_corporate_request(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_remove_corporate_request(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.admin_remove_corporate_request(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.admin_remove_corporate_request(uuid) FROM service_role;

REVOKE ALL ON FUNCTION public.admin_restore_corporate_request(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_restore_corporate_request(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.admin_restore_corporate_request(uuid) FROM authenticated;
REVOKE ALL ON FUNCTION public.admin_restore_corporate_request(uuid) FROM service_role;

COMMIT;
