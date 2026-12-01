-- ============================================================
-- Security Advisor WARN hardening (2026-12-01).
--
-- 1) function_search_path_mutable (5 INVOKER helpers / triggers):
--    ALTER FUNCTION … SET search_path TO pg_catalog only.
--    Bodies use builtins or schema-qualified public.* refs.
--
-- 2) authenticated_security_definer_function_executable:
--    REVOKE client EXECUTE on 11 SECURITY DEFINER trigger functions
--    (POSTGRES_INTERNAL — fire via triggers; owner retains EXECUTE).
--
-- 3) ACL drift: resolve_stacked_active_remaining_minutes was
--    service_role-only by design; also revoke on INVOKER trigger
--    helpers and internal _admin_page_table_allowed (called only from
--    other SQL DEFINER parents).
--
-- Does NOT touch intentional authenticated SECURITY DEFINER RPCs
-- (Admin / Driver / Customer). Those WARNs remain by design.
-- ============================================================

BEGIN;

-- ----- search_path pins -----
ALTER FUNCTION public._admin_page_table_allowed(text, text)
  SET search_path TO pg_catalog;

ALTER FUNCTION public.payment_financial_events_sanitize_detail()
  SET search_path TO pg_catalog;

-- CI pg_harness baseline (through 20270222140000) omits this helper even though
-- 20261120214810 created it before the cut — guard so ALTER does not abort bootstrap.
DO $pin_no_show$
BEGIN
  IF to_regprocedure(
    'public.resolve_pickup_no_show_eligibility(timestamp with time zone, timestamp with time zone, boolean, integer, integer, boolean, timestamp with time zone)'
  ) IS NOT NULL THEN
    EXECUTE $q$
      ALTER FUNCTION public.resolve_pickup_no_show_eligibility(
        timestamp with time zone,
        timestamp with time zone,
        boolean,
        integer,
        integer,
        boolean,
        timestamp with time zone
      ) SET search_path TO pg_catalog
    $q$;
  END IF;
END
$pin_no_show$;

ALTER FUNCTION public.resolve_stacked_active_remaining_minutes(
  timestamp with time zone,
  timestamp with time zone,
  numeric,
  numeric,
  timestamp with time zone
) SET search_path TO pg_catalog;

ALTER FUNCTION public.trips_capture_amount_confirmed_only()
  SET search_path TO pg_catalog;

-- ----- trigger SECURITY DEFINER: no client RPC surface -----
REVOKE ALL ON FUNCTION public.trg_dt1_driver_tip_credit_notify_intent() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_dt1_driver_tip_credit_notify_intent() FROM anon;
REVOKE ALL ON FUNCTION public.trg_dt1_driver_tip_credit_notify_intent() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_dt1_driver_tip_credit_notify_intent() FROM service_role;

REVOKE ALL ON FUNCTION public.trg_service_area_preauth_settings_version() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_service_area_preauth_settings_version() FROM anon;
REVOKE ALL ON FUNCTION public.trg_service_area_preauth_settings_version() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_service_area_preauth_settings_version() FROM service_role;

REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_booking_confirm_intent() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_booking_confirm_intent() FROM anon;
REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_booking_confirm_intent() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_booking_confirm_intent() FROM service_role;

REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_converted_intent() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_converted_intent() FROM anon;
REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_converted_intent() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_sn1_scheduled_converted_intent() FROM service_role;

REVOKE ALL ON FUNCTION public.trg_trips_mirror_booking_financial_policy() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_trips_mirror_booking_financial_policy() FROM anon;
REVOKE ALL ON FUNCTION public.trg_trips_mirror_booking_financial_policy() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_trips_mirror_booking_financial_policy() FROM service_role;

REVOKE ALL ON FUNCTION public.trg_vehicles_block_update_during_active_trip() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_vehicles_block_update_during_active_trip() FROM anon;
REVOKE ALL ON FUNCTION public.trg_vehicles_block_update_during_active_trip() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_vehicles_block_update_during_active_trip() FROM service_role;

REVOKE ALL ON FUNCTION public.trg_vehicles_max_saved_per_driver() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_vehicles_max_saved_per_driver() FROM anon;
REVOKE ALL ON FUNCTION public.trg_vehicles_max_saved_per_driver() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_vehicles_max_saved_per_driver() FROM service_role;

REVOKE ALL ON FUNCTION public.trg_vehicles_single_current_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_vehicles_single_current_guard() FROM anon;
REVOKE ALL ON FUNCTION public.trg_vehicles_single_current_guard() FROM authenticated;
REVOKE ALL ON FUNCTION public.trg_vehicles_single_current_guard() FROM service_role;

REVOKE ALL ON FUNCTION public.trips_clear_driver_current_trip_on_terminal() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trips_clear_driver_current_trip_on_terminal() FROM anon;
REVOKE ALL ON FUNCTION public.trips_clear_driver_current_trip_on_terminal() FROM authenticated;
REVOKE ALL ON FUNCTION public.trips_clear_driver_current_trip_on_terminal() FROM service_role;

REVOKE ALL ON FUNCTION public.trips_reconcile_stale_current_trip_on_search() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trips_reconcile_stale_current_trip_on_search() FROM anon;
REVOKE ALL ON FUNCTION public.trips_reconcile_stale_current_trip_on_search() FROM authenticated;
REVOKE ALL ON FUNCTION public.trips_reconcile_stale_current_trip_on_search() FROM service_role;

REVOKE ALL ON FUNCTION public.trips_sync_vehicle_type_slug_from_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trips_sync_vehicle_type_slug_from_id() FROM anon;
REVOKE ALL ON FUNCTION public.trips_sync_vehicle_type_slug_from_id() FROM authenticated;
REVOKE ALL ON FUNCTION public.trips_sync_vehicle_type_slug_from_id() FROM service_role;

-- ----- INVOKER helpers / triggers: no client RPC surface -----
REVOKE ALL ON FUNCTION public._admin_page_table_allowed(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public._admin_page_table_allowed(text, text) FROM anon;
REVOKE ALL ON FUNCTION public._admin_page_table_allowed(text, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public._admin_page_table_allowed(text, text) TO service_role;

REVOKE ALL ON FUNCTION public.payment_financial_events_sanitize_detail() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_financial_events_sanitize_detail() FROM anon;
REVOKE ALL ON FUNCTION public.payment_financial_events_sanitize_detail() FROM authenticated;
REVOKE ALL ON FUNCTION public.payment_financial_events_sanitize_detail() FROM service_role;

REVOKE ALL ON FUNCTION public.trips_capture_amount_confirmed_only() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trips_capture_amount_confirmed_only() FROM anon;
REVOKE ALL ON FUNCTION public.trips_capture_amount_confirmed_only() FROM authenticated;
REVOKE ALL ON FUNCTION public.trips_capture_amount_confirmed_only() FROM service_role;

REVOKE ALL ON FUNCTION public.resolve_stacked_active_remaining_minutes(
  timestamp with time zone,
  timestamp with time zone,
  numeric,
  numeric,
  timestamp with time zone
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.resolve_stacked_active_remaining_minutes(
  timestamp with time zone,
  timestamp with time zone,
  numeric,
  numeric,
  timestamp with time zone
) FROM anon;
REVOKE ALL ON FUNCTION public.resolve_stacked_active_remaining_minutes(
  timestamp with time zone,
  timestamp with time zone,
  numeric,
  numeric,
  timestamp with time zone
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_stacked_active_remaining_minutes(
  timestamp with time zone,
  timestamp with time zone,
  numeric,
  numeric,
  timestamp with time zone
) TO service_role;

COMMIT;
