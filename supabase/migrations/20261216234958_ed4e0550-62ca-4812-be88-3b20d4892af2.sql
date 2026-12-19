REVOKE EXECUTE ON FUNCTION public.trip_licensing_record_is_terminal(text, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.capture_trip_licensing_snapshot() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.protect_terminal_trip_licensing_snapshot() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.enforce_trip_booking_retention() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_trip_licensing_details(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_booking_register_filter_options() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_booking_register_export(timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;