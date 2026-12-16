ALTER TABLE public.trips
  ADD COLUMN vehicle_registration_snapshot text,
  ADD COLUMN licensing_council_snapshot text,
  ADD COLUMN licensing_council_verified boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.trips.vehicle_registration_snapshot IS
  'Approved vehicle registration captured when the driver was assigned; terminal-trip snapshots are immutable.';
COMMENT ON COLUMN public.trips.licensing_council_snapshot IS
  'Council Licence copied from driver_internal_profiles.council_licence_authority; no duplicate vehicle council field.';
COMMENT ON COLUMN public.trips.licensing_council_verified IS
  'True when the assigned driver has an approved vehicle registration and a Council Licence; existing backfilled trips remain false.';

CREATE INDEX trips_licensing_council_snapshot_idx
  ON public.trips (licensing_council_snapshot);
CREATE INDEX trips_licensing_register_date_idx
  ON public.trips ((COALESCE(completed_at, cancelled_at, created_at)));

UPDATE public.trips t
SET
  vehicle_registration_snapshot = source.vehicle_registration,
  licensing_council_snapshot = source.licensing_council,
  licensing_council_verified = false
FROM (
  SELECT
    existing.id,
    NULLIF(btrim(vehicle.license_plate), '') AS vehicle_registration,
    NULLIF(btrim(internal_profile.council_licence_authority), '') AS licensing_council
  FROM public.trips existing
  LEFT JOIN public.vehicles vehicle
    ON vehicle.id = public.resolve_current_vehicle_id(existing.driver_id)
   AND vehicle.approval_status = 'approved'
  LEFT JOIN public.driver_internal_profiles internal_profile
    ON internal_profile.driver_id = existing.driver_id
) source
WHERE source.id = t.id;

CREATE OR REPLACE FUNCTION public.trip_licensing_record_is_terminal(
  p_status text,
  p_completed_at timestamptz,
  p_cancelled_at timestamptz
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $function$
  SELECT p_completed_at IS NOT NULL
    OR p_cancelled_at IS NOT NULL
    OR COALESCE(p_status, '') IN (
      'completed', 'cancelled', 'customer_cancelled', 'driver_cancelled',
      'no_show', 'expired', 'rejected', 'failed'
    );
$function$;

CREATE OR REPLACE FUNCTION public.capture_trip_licensing_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_vehicle_registration text;
  v_licensing_council text;
  v_driver_changed boolean;
BEGIN
  IF NEW.driver_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
    AND public.trip_licensing_record_is_terminal(OLD.status, OLD.completed_at, OLD.cancelled_at)
  THEN
    RETURN NEW;
  END IF;

  v_driver_changed := TG_OP = 'INSERT' OR OLD.driver_id IS DISTINCT FROM NEW.driver_id;

  IF NOT v_driver_changed
    AND NEW.vehicle_registration_snapshot IS NOT NULL
    AND NEW.licensing_council_snapshot IS NOT NULL
  THEN
    RETURN NEW;
  END IF;

  SELECT NULLIF(btrim(vehicle.license_plate), '')
    INTO v_vehicle_registration
  FROM public.vehicles vehicle
  WHERE vehicle.id = public.resolve_current_vehicle_id(NEW.driver_id)
    AND vehicle.approval_status = 'approved';

  SELECT NULLIF(btrim(internal_profile.council_licence_authority), '')
    INTO v_licensing_council
  FROM public.driver_internal_profiles internal_profile
  WHERE internal_profile.driver_id = NEW.driver_id;

  IF v_driver_changed THEN
    NEW.vehicle_registration_snapshot := v_vehicle_registration;
    NEW.licensing_council_snapshot := v_licensing_council;
  ELSE
    NEW.vehicle_registration_snapshot := COALESCE(NEW.vehicle_registration_snapshot, v_vehicle_registration);
    NEW.licensing_council_snapshot := COALESCE(NEW.licensing_council_snapshot, v_licensing_council);
  END IF;

  NEW.licensing_council_verified := NEW.vehicle_registration_snapshot IS NOT NULL
    AND NEW.licensing_council_snapshot IS NOT NULL;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER tr_capture_trip_licensing_snapshot
  BEFORE INSERT OR UPDATE OF driver_id ON public.trips
  FOR EACH ROW
  EXECUTE FUNCTION public.capture_trip_licensing_snapshot();

CREATE OR REPLACE FUNCTION public.protect_terminal_trip_licensing_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF public.trip_licensing_record_is_terminal(OLD.status, OLD.completed_at, OLD.cancelled_at)
    AND (
      NEW.vehicle_registration_snapshot IS DISTINCT FROM OLD.vehicle_registration_snapshot
      OR NEW.licensing_council_snapshot IS DISTINCT FROM OLD.licensing_council_snapshot
      OR NEW.licensing_council_verified IS DISTINCT FROM OLD.licensing_council_verified
    )
  THEN
    RAISE EXCEPTION 'Historical trip licensing evidence cannot be changed'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER tr_protect_terminal_trip_licensing_snapshot
  BEFORE UPDATE OF
    vehicle_registration_snapshot,
    licensing_council_snapshot,
    licensing_council_verified
  ON public.trips
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_terminal_trip_licensing_snapshot();

CREATE OR REPLACE FUNCTION public.enforce_trip_booking_retention()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF OLD.created_at > now() - interval '12 months' THEN
    RAISE EXCEPTION 'Booking records must be retained for at least 12 months'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$function$;

CREATE TRIGGER tr_enforce_trip_booking_retention
  BEFORE DELETE ON public.trips
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_trip_booking_retention();

CREATE OR REPLACE FUNCTION public.admin_trip_licensing_details(p_trip_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT public.staff_has_page_access('trip-history') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Not authorised');
  END IF;

  RETURN (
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
    FROM public.trips trip
    WHERE trip.id = p_trip_id
  ) || CASE WHEN EXISTS (SELECT 1 FROM public.trips WHERE id = p_trip_id)
    THEN '{}'::jsonb
    ELSE jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'error', 'Booking not found')
  END;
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
  IF auth.uid() IS NULL OR NOT public.staff_has_page_access('trip-history') THEN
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
  IF auth.uid() IS NULL OR NOT public.staff_has_page_access('trip-history') THEN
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

REVOKE EXECUTE ON FUNCTION public.trip_licensing_record_is_terminal(text, timestamptz, timestamptz) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.capture_trip_licensing_snapshot() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.protect_terminal_trip_licensing_snapshot() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.enforce_trip_booking_retention() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.admin_trip_licensing_details(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.admin_booking_register_filter_options() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.admin_booking_register_export(timestamptz, timestamptz, text) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.trip_licensing_record_is_terminal(text, timestamptz, timestamptz) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.capture_trip_licensing_snapshot() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.protect_terminal_trip_licensing_snapshot() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.enforce_trip_booking_retention() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_trip_licensing_details(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_booking_register_filter_options() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_booking_register_export(timestamptz, timestamptz, text) TO authenticated, service_role;
