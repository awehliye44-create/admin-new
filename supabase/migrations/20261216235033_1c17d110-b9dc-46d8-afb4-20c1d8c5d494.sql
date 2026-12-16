CREATE OR REPLACE FUNCTION public.admin_trip_licensing_details(p_trip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  IF auth.role() <> 'service_role'
    AND (auth.uid() IS NULL OR NOT public.staff_has_page_access('trip-history'))
  THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Not authorised');
  END IF;

  SELECT jsonb_build_object(
    'ok', true,
    'trip_id', trip.id,
    'vehicle_registration', trip.vehicle_registration_snapshot,
    'licensing_council', trip.licensing_council_snapshot,
    'council_verification', CASE
      WHEN trip.licensing_council_verified THEN 'Verified'
      ELSE 'Not verified'
    END
  )
    INTO v_result
  FROM public.trips trip
  WHERE trip.id = p_trip_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'error', 'Booking not found');
  END IF;
  RETURN v_result;
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_booking_register_filter_options()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF auth.role() <> 'service_role'
    AND (auth.uid() IS NULL OR NOT public.staff_has_page_access('trip-history'))
  THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Not authorised');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'councils', COALESCE((
      SELECT jsonb_agg(council ORDER BY council)
      FROM (
        SELECT DISTINCT trip.licensing_council_snapshot AS council
        FROM public.trips trip
        WHERE trip.licensing_council_snapshot IS NOT NULL
      ) councils
    ), '[]'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.admin_booking_register_export(
  p_start timestamptz,
  p_end timestamptz,
  p_council text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_council text := NULLIF(btrim(p_council), '');
BEGIN
  IF auth.role() <> 'service_role'
    AND (auth.uid() IS NULL OR NOT public.staff_has_page_access('trip-history'))
  THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Not authorised');
  END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_start > p_end THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_DATE_RANGE', 'error', 'Choose a valid date range');
  END IF;

  RETURN (
    SELECT jsonb_build_object(
      'ok', true,
      'count', count(*),
      'rows', COALESCE(jsonb_agg(
        jsonb_build_object(
          'trip_id', trip.id,
          'booking_reference', COALESCE(trip.trip_number, trip.trip_code, trip.id::text),
          'record_date', COALESCE(trip.completed_at, trip.cancelled_at, trip.created_at),
          'booking_created_at', trip.created_at,
          'accepted_at', COALESCE(trip.assigned_at, trip.scheduled_accepted_at),
          'completed_at', trip.completed_at,
          'cancelled_at', trip.cancelled_at,
          'status', trip.status,
          'financial_outcome', trip.financial_outcome,
          'passenger_name', trip.passenger_name,
          'passenger_phone', trip.passenger_phone,
          'pickup_address', trip.pickup_address,
          'destination_address', trip.dropoff_address,
          'driver_code', driver.driver_code,
          'driver_name', NULLIF(btrim(concat_ws(' ', driver.first_name, driver.last_name)), ''),
          'vehicle_registration', trip.vehicle_registration_snapshot,
          'licensing_council', trip.licensing_council_snapshot,
          'council_verification', CASE
            WHEN trip.licensing_council_verified THEN 'Verified'
            ELSE 'Not verified'
          END,
          'service_area', service_area.name,
          'dispatch_status', trip.dispatch_status,
          'dispatch_mode', trip.dispatch_mode
        )
        ORDER BY COALESCE(trip.completed_at, trip.cancelled_at, trip.created_at) DESC, trip.id
      ), '[]'::jsonb)
    )
    FROM public.trips trip
    LEFT JOIN public.drivers driver ON driver.id = trip.driver_id
    LEFT JOIN public.service_areas service_area ON service_area.id = trip.service_area_id
    WHERE COALESCE(trip.completed_at, trip.cancelled_at, trip.created_at) >= p_start
      AND COALESCE(trip.completed_at, trip.cancelled_at, trip.created_at) <= p_end
      AND (
        v_council IS NULL
        OR lower(trip.licensing_council_snapshot) = lower(v_council)
      )
  );
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.admin_trip_licensing_details(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_booking_register_filter_options() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_booking_register_export(timestamptz, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_trip_licensing_details(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_booking_register_filter_options() TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_booking_register_export(timestamptz, timestamptz, text) TO service_role;
