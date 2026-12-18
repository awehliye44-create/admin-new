-- Recovered from production schema_migrations 20261218064757 (f9b444ca-b9e3-4d62-88fd-87ac9d3f6cde).
-- Already applied on the live project. Do not re-apply blindly.
-- Trip History record keeping: 24-month retention, finished-record protection,
-- correction audit log, driver identity snapshot and logged, filterable exports.
-- Non-destructive: adds columns/tables/triggers only; no booking is deleted or rewritten.
SET lock_timeout = '10s';

-- ---------------------------------------------------------------------------
-- 1. Retention anchor: the later of the journey and record dates
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trip_record_retention_anchor(
  p_created_at timestamptz,
  p_scheduled_at timestamptz,
  p_started_at timestamptz,
  p_completed_at timestamptz,
  p_cancelled_at timestamptz
) RETURNS timestamptz
LANGUAGE sql IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT GREATEST(p_created_at, p_scheduled_at, p_started_at, p_completed_at, p_cancelled_at);
$$;

-- Replaces the 12-month rule. Applies to every role, the owner and backend included.
CREATE OR REPLACE FUNCTION public.enforce_trip_booking_retention()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  -- An unpaid draft that never became a booking (existing corporate discard flow).
  IF OLD.status = 'pending_payment'
     AND OLD.driver_id IS NULL
     AND OLD.started_at IS NULL
     AND OLD.completed_at IS NULL
     AND OLD.cancelled_at IS NULL THEN
    RETURN OLD;
  END IF;

  IF public.trip_record_retention_anchor(
       OLD.created_at, OLD.scheduled_at, OLD.started_at, OLD.completed_at, OLD.cancelled_at
     ) > now() - interval '24 months' THEN
    RAISE EXCEPTION 'Booking records must be retained for at least 24 months'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;

-- Assignment (ride_offers) and status (audit_logs) history follow the booking's retention.
CREATE OR REPLACE FUNCTION public.enforce_trip_history_retention()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF OLD.trip_id IS NULL THEN
    RETURN OLD;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.trips trip
    WHERE trip.id = OLD.trip_id
      AND public.trip_record_retention_anchor(
            trip.created_at, trip.scheduled_at, trip.started_at, trip.completed_at, trip.cancelled_at
          ) > now() - interval '24 months'
  ) THEN
    RAISE EXCEPTION 'Booking history must be retained for at least 24 months'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS tr_enforce_ride_offer_history_retention ON public.ride_offers;
CREATE TRIGGER tr_enforce_ride_offer_history_retention
  BEFORE DELETE ON public.ride_offers
  FOR EACH ROW EXECUTE FUNCTION public.enforce_trip_history_retention();

DROP TRIGGER IF EXISTS tr_enforce_audit_log_trip_history_retention ON public.audit_logs;
CREATE TRIGGER tr_enforce_audit_log_trip_history_retention
  BEFORE DELETE ON public.audit_logs
  FOR EACH ROW WHEN (OLD.trip_id IS NOT NULL)
  EXECUTE FUNCTION public.enforce_trip_history_retention();

-- The daily cleanup keeps its 90-day rule for everything except booking history.
CREATE OR REPLACE FUNCTION public.audit_logs_retention_cleanup(p_keep_days integer DEFAULT 90)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_deleted integer;
BEGIN
  DELETE FROM public.audit_logs log
  WHERE log.created_at < now() - make_interval(days => GREATEST(p_keep_days, 30))
    AND (
      log.trip_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM public.trips trip
        WHERE trip.id = log.trip_id
          AND public.trip_record_retention_anchor(
                trip.created_at, trip.scheduled_at, trip.started_at, trip.completed_at, trip.cancelled_at
              ) > now() - interval '24 months'
      )
    );
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Driver identity preserved on the booking
-- ---------------------------------------------------------------------------
ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS driver_name_snapshot text,
  ADD COLUMN IF NOT EXISTS driver_code_snapshot text;

CREATE OR REPLACE FUNCTION public.capture_trip_driver_identity_snapshot()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_name text;
  v_code text;
BEGIN
  IF NEW.driver_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.driver_id IS NOT DISTINCT FROM NEW.driver_id AND NEW.driver_code_snapshot IS NOT NULL THEN
      RETURN NEW;
    END IF;
    IF COALESCE(OLD.status, '') IN (
         'completed', 'cancelled', 'customer_cancelled', 'driver_cancelled',
         'no_show', 'expired', 'rejected', 'failed') THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT NULLIF(btrim(concat_ws(' ', driver.first_name, driver.last_name)), ''),
         NULLIF(btrim(driver.driver_code), '')
    INTO v_name, v_code
  FROM public.drivers driver
  WHERE driver.id = NEW.driver_id;

  NEW.driver_name_snapshot := v_name;
  NEW.driver_code_snapshot := v_code;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS tr_capture_trip_driver_identity_snapshot ON public.trips;
CREATE TRIGGER tr_capture_trip_driver_identity_snapshot
  BEFORE INSERT OR UPDATE OF driver_id ON public.trips
  FOR EACH ROW EXECUTE FUNCTION public.capture_trip_driver_identity_snapshot();

-- One-off copy for existing bookings from the driver last assigned. Names of drivers whose
-- accounts were already deleted are left empty rather than recorded as "Deleted".
DO $$
BEGIN
  ALTER TABLE public.trips DISABLE TRIGGER USER;
  UPDATE public.trips trip
  SET driver_code_snapshot = NULLIF(btrim(driver.driver_code), ''),
      driver_name_snapshot = CASE
        WHEN driver.deleted_at IS NULL
          THEN NULLIF(btrim(concat_ws(' ', driver.first_name, driver.last_name)), '')
      END
  FROM public.drivers driver
  WHERE driver.id = COALESCE(trip.driver_id, trip.previous_driver_id)
    AND trip.driver_code_snapshot IS NULL
    AND trip.driver_name_snapshot IS NULL;
  ALTER TABLE public.trips ENABLE TRIGGER USER;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Finished-record protection and correction audit log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.trip_record_corrections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL,
  trip_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  changed_by uuid,
  changed_by_name text,
  actor_role text,
  reason text NOT NULL,
  previous_values jsonb NOT NULL,
  new_values jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS trip_record_corrections_trip_idx
  ON public.trip_record_corrections (trip_id, created_at DESC);
GRANT SELECT ON public.trip_record_corrections TO authenticated;
GRANT SELECT, INSERT ON public.trip_record_corrections TO service_role;
ALTER TABLE public.trip_record_corrections ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Trip History staff can read record corrections" ON public.trip_record_corrections;
CREATE POLICY "Trip History staff can read record corrections"
  ON public.trip_record_corrections FOR SELECT TO authenticated
  USING (public.staff_has_page_access('trip-history'));

CREATE TABLE IF NOT EXISTS public.trip_record_export_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  actor_user_id uuid,
  actor_name text,
  format text NOT NULL,
  filters jsonb NOT NULL DEFAULT '{}'::jsonb,
  record_count integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS trip_record_export_log_created_idx
  ON public.trip_record_export_log (created_at DESC);
GRANT SELECT ON public.trip_record_export_log TO authenticated;
GRANT SELECT, INSERT ON public.trip_record_export_log TO service_role;
ALTER TABLE public.trip_record_export_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Owner can read export log" ON public.trip_record_export_log;
CREATE POLICY "Owner can read export log"
  ON public.trip_record_export_log FOR SELECT TO authenticated
  USING (public.staff_is_active_owner());

-- Both logs are append-only: never edited, and not removable inside the retention period.
CREATE OR REPLACE FUNCTION public.enforce_record_keeping_log_append_only()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Record-keeping logs cannot be edited' USING ERRCODE = '42501';
  END IF;
  IF OLD.created_at > now() - interval '24 months' THEN
    RAISE EXCEPTION 'Record-keeping logs must be retained for at least 24 months'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS tr_trip_record_corrections_append_only ON public.trip_record_corrections;
CREATE TRIGGER tr_trip_record_corrections_append_only
  BEFORE UPDATE OR DELETE ON public.trip_record_corrections
  FOR EACH ROW EXECUTE FUNCTION public.enforce_record_keeping_log_append_only();

DROP TRIGGER IF EXISTS tr_trip_record_export_log_append_only ON public.trip_record_export_log;
CREATE TRIGGER tr_trip_record_export_log_append_only
  BEFORE UPDATE OR DELETE ON public.trip_record_export_log
  FOR EACH ROW EXECUTE FUNCTION public.enforce_record_keeping_log_append_only();

-- Signed-in users (owner, staff, drivers, customers) cannot rewrite the booking facts of a
-- finished trip directly. SECURITY INVOKER on purpose: current_user must be the caller's role.
CREATE OR REPLACE FUNCTION public.guard_finished_trip_record()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'FINISHED_TRIP_RECORD_LOCKED: booking details of a finished trip cannot be changed (trip %)', OLD.id
    USING ERRCODE = '42501';
END;
$$;

-- Every change that does get through (backend or an authorised correction) is recorded.
CREATE OR REPLACE FUNCTION public.log_finished_trip_record_correction()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_reason text := NULLIF(btrim(COALESCE(current_setting('onecab.trip_record_correction_reason', true), '')), '');
  v_old jsonb := to_jsonb(OLD);
  v_new jsonb := to_jsonb(NEW);
  v_previous jsonb := '{}'::jsonb;
  v_next jsonb := '{}'::jsonb;
  v_column text;
  v_actor uuid := auth.uid();
BEGIN
  FOREACH v_column IN ARRAY ARRAY[
    'passenger_id', 'passenger_name', 'passenger_phone',
    'pickup_address', 'pickup_latitude', 'pickup_longitude',
    'dropoff_address', 'dropoff_latitude', 'dropoff_longitude', 'stops',
    'booking_source', 'created_at', 'scheduled_at', 'assigned_at', 'arrived_at',
    'pickup_arrived_at', 'started_at', 'completed_at', 'cancelled_at',
    'cancelled_by', 'cancelled_by_role', 'cancellation_reason', 'cancel_reason',
    'quoted_fare_pence', 'driver_name_snapshot', 'driver_code_snapshot'
  ] LOOP
    IF v_old -> v_column IS DISTINCT FROM v_new -> v_column THEN
      -- An automatic first-time fill of an empty field completes the record; it is not a correction.
      IF v_reason IS NULL AND COALESCE(v_old -> v_column, 'null'::jsonb) = 'null'::jsonb THEN
        CONTINUE;
      END IF;
      v_previous := v_previous || jsonb_build_object(v_column, v_old -> v_column);
      v_next := v_next || jsonb_build_object(v_column, v_new -> v_column);
    END IF;
  END LOOP;

  IF v_previous = '{}'::jsonb THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.trip_record_corrections (
    trip_id, trip_reference, changed_by, changed_by_name, actor_role, reason, previous_values, new_values
  ) VALUES (
    NEW.id,
    COALESCE(NEW.trip_number, NEW.trip_code),
    v_actor,
    (SELECT staff.full_name FROM public.staff_profiles staff WHERE staff.user_id = v_actor LIMIT 1),
    COALESCE(NULLIF(auth.role(), ''), 'system'),
    COALESCE(v_reason, 'No reason supplied (automatic system update)'),
    v_previous,
    v_next
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS tr_guard_finished_trip_record ON public.trips;
CREATE TRIGGER tr_guard_finished_trip_record
  BEFORE UPDATE ON public.trips
  FOR EACH ROW
  WHEN (
    COALESCE(OLD.status, '') IN (
      'completed', 'cancelled', 'customer_cancelled', 'driver_cancelled',
      'no_show', 'expired', 'rejected', 'failed')
    AND (
      OLD.passenger_id IS DISTINCT FROM NEW.passenger_id
      OR OLD.passenger_name IS DISTINCT FROM NEW.passenger_name
      OR OLD.passenger_phone IS DISTINCT FROM NEW.passenger_phone
      OR OLD.pickup_address IS DISTINCT FROM NEW.pickup_address
      OR OLD.pickup_latitude IS DISTINCT FROM NEW.pickup_latitude
      OR OLD.pickup_longitude IS DISTINCT FROM NEW.pickup_longitude
      OR OLD.dropoff_address IS DISTINCT FROM NEW.dropoff_address
      OR OLD.dropoff_latitude IS DISTINCT FROM NEW.dropoff_latitude
      OR OLD.dropoff_longitude IS DISTINCT FROM NEW.dropoff_longitude
      OR OLD.stops IS DISTINCT FROM NEW.stops
      OR OLD.booking_source IS DISTINCT FROM NEW.booking_source
      OR OLD.created_at IS DISTINCT FROM NEW.created_at
      OR OLD.scheduled_at IS DISTINCT FROM NEW.scheduled_at
      OR OLD.assigned_at IS DISTINCT FROM NEW.assigned_at
      OR OLD.arrived_at IS DISTINCT FROM NEW.arrived_at
      OR OLD.pickup_arrived_at IS DISTINCT FROM NEW.pickup_arrived_at
      OR OLD.started_at IS DISTINCT FROM NEW.started_at
      OR OLD.completed_at IS DISTINCT FROM NEW.completed_at
      OR OLD.cancelled_at IS DISTINCT FROM NEW.cancelled_at
      OR OLD.cancelled_by IS DISTINCT FROM NEW.cancelled_by
      OR OLD.cancelled_by_role IS DISTINCT FROM NEW.cancelled_by_role
      OR OLD.cancellation_reason IS DISTINCT FROM NEW.cancellation_reason
      OR OLD.cancel_reason IS DISTINCT FROM NEW.cancel_reason
      OR OLD.quoted_fare_pence IS DISTINCT FROM NEW.quoted_fare_pence
      OR OLD.driver_name_snapshot IS DISTINCT FROM NEW.driver_name_snapshot
      OR OLD.driver_code_snapshot IS DISTINCT FROM NEW.driver_code_snapshot
    )
  )
  EXECUTE FUNCTION public.guard_finished_trip_record();

DROP TRIGGER IF EXISTS tr_log_finished_trip_record_correction ON public.trips;
CREATE TRIGGER tr_log_finished_trip_record_correction
  AFTER UPDATE ON public.trips
  FOR EACH ROW
  WHEN (
    COALESCE(OLD.status, '') IN (
      'completed', 'cancelled', 'customer_cancelled', 'driver_cancelled',
      'no_show', 'expired', 'rejected', 'failed')
    AND (
      OLD.passenger_id IS DISTINCT FROM NEW.passenger_id
      OR OLD.passenger_name IS DISTINCT FROM NEW.passenger_name
      OR OLD.passenger_phone IS DISTINCT FROM NEW.passenger_phone
      OR OLD.pickup_address IS DISTINCT FROM NEW.pickup_address
      OR OLD.pickup_latitude IS DISTINCT FROM NEW.pickup_latitude
      OR OLD.pickup_longitude IS DISTINCT FROM NEW.pickup_longitude
      OR OLD.dropoff_address IS DISTINCT FROM NEW.dropoff_address
      OR OLD.dropoff_latitude IS DISTINCT FROM NEW.dropoff_latitude
      OR OLD.dropoff_longitude IS DISTINCT FROM NEW.dropoff_longitude
      OR OLD.stops IS DISTINCT FROM NEW.stops
      OR OLD.booking_source IS DISTINCT FROM NEW.booking_source
      OR OLD.created_at IS DISTINCT FROM NEW.created_at
      OR OLD.scheduled_at IS DISTINCT FROM NEW.scheduled_at
      OR OLD.assigned_at IS DISTINCT FROM NEW.assigned_at
      OR OLD.arrived_at IS DISTINCT FROM NEW.arrived_at
      OR OLD.pickup_arrived_at IS DISTINCT FROM NEW.pickup_arrived_at
      OR OLD.started_at IS DISTINCT FROM NEW.started_at
      OR OLD.completed_at IS DISTINCT FROM NEW.completed_at
      OR OLD.cancelled_at IS DISTINCT FROM NEW.cancelled_at
      OR OLD.cancelled_by IS DISTINCT FROM NEW.cancelled_by
      OR OLD.cancelled_by_role IS DISTINCT FROM NEW.cancelled_by_role
      OR OLD.cancellation_reason IS DISTINCT FROM NEW.cancellation_reason
      OR OLD.cancel_reason IS DISTINCT FROM NEW.cancel_reason
      OR OLD.quoted_fare_pence IS DISTINCT FROM NEW.quoted_fare_pence
      OR OLD.driver_name_snapshot IS DISTINCT FROM NEW.driver_name_snapshot
      OR OLD.driver_code_snapshot IS DISTINCT FROM NEW.driver_code_snapshot
    )
  )
  EXECUTE FUNCTION public.log_finished_trip_record_correction();

-- The only authorised way to correct a finished booking: owner, with a reason.
CREATE OR REPLACE FUNCTION public.admin_correct_trip_record(
  p_trip_id uuid,
  p_changes jsonb,
  p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_reason text := NULLIF(btrim(p_reason), '');
  v_allowed text[] := ARRAY['passenger_name', 'passenger_phone', 'pickup_address', 'dropoff_address', 'cancellation_reason'];
  v_unknown text;
  v_trip public.trips%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT public.staff_is_active_owner() THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Not authorised');
  END IF;
  IF v_reason IS NULL OR length(v_reason) < 5 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'REASON_REQUIRED', 'error', 'Give a reason for the correction');
  END IF;
  IF p_changes IS NULL OR jsonb_typeof(p_changes) <> 'object' OR p_changes = '{}'::jsonb THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_CHANGES', 'error', 'No corrections supplied');
  END IF;
  SELECT key INTO v_unknown FROM jsonb_object_keys(p_changes) AS key WHERE key <> ALL (v_allowed) LIMIT 1;
  IF v_unknown IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FIELD_NOT_CORRECTABLE', 'error', format('%s cannot be corrected', v_unknown));
  END IF;
  IF (p_changes ? 'pickup_address' AND NULLIF(btrim(p_changes ->> 'pickup_address'), '') IS NULL)
     OR (p_changes ? 'dropoff_address' AND NULLIF(btrim(p_changes ->> 'dropoff_address'), '') IS NULL) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ADDRESS_REQUIRED', 'error', 'An address cannot be empty');
  END IF;

  SELECT * INTO v_trip FROM public.trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND', 'error', 'Trip not found');
  END IF;
  IF COALESCE(v_trip.status, '') NOT IN (
       'completed', 'cancelled', 'customer_cancelled', 'driver_cancelled',
       'no_show', 'expired', 'rejected', 'failed') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FINISHED', 'error', 'Only finished trips are corrected here');
  END IF;

  PERFORM set_config('onecab.trip_record_correction_reason', v_reason, true);
  UPDATE public.trips SET
    passenger_name = CASE WHEN p_changes ? 'passenger_name' THEN NULLIF(btrim(p_changes ->> 'passenger_name'), '') ELSE passenger_name END,
    passenger_phone = CASE WHEN p_changes ? 'passenger_phone' THEN NULLIF(btrim(p_changes ->> 'passenger_phone'), '') ELSE passenger_phone END,
    pickup_address = CASE WHEN p_changes ? 'pickup_address' THEN btrim(p_changes ->> 'pickup_address') ELSE pickup_address END,
    dropoff_address = CASE WHEN p_changes ? 'dropoff_address' THEN btrim(p_changes ->> 'dropoff_address') ELSE dropoff_address END,
    cancellation_reason = CASE WHEN p_changes ? 'cancellation_reason' THEN NULLIF(btrim(p_changes ->> 'cancellation_reason'), '') ELSE cancellation_reason END
  WHERE id = p_trip_id;
  PERFORM set_config('onecab.trip_record_correction_reason', '', true);

  RETURN jsonb_build_object('ok', true, 'trip_id', p_trip_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Export: every matching record, paged, filterable, and logged
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_booking_register_filter_options()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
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
    ), '[]'::jsonb),
    'service_areas', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', area.id, 'name', area.name) ORDER BY area.name)
      FROM public.service_areas area
      WHERE EXISTS (SELECT 1 FROM public.trips trip WHERE trip.service_area_id = area.id)
    ), '[]'::jsonb),
    'statuses', COALESCE((
      SELECT jsonb_agg(status ORDER BY status)
      FROM (SELECT DISTINCT trip.status FROM public.trips trip WHERE trip.status IS NOT NULL) statuses
    ), '[]'::jsonb)
  );
END;
$$;

DROP FUNCTION IF EXISTS public.admin_booking_register_export(timestamptz, timestamptz, text);

CREATE OR REPLACE FUNCTION public.admin_booking_register_export(
  p_start timestamptz,
  p_end timestamptz,
  p_council text DEFAULT NULL,
  p_driver_code text DEFAULT NULL,
  p_service_area_id uuid DEFAULT NULL,
  p_status text DEFAULT NULL,
  p_format text DEFAULT 'preview',
  p_limit integer DEFAULT 1000,
  p_offset integer DEFAULT 0,
  p_actor_user_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_council text := NULLIF(btrim(p_council), '');
  v_driver text := NULLIF(btrim(p_driver_code), '');
  v_status text := NULLIF(btrim(p_status), '');
  v_format text := lower(COALESCE(NULLIF(btrim(p_format), ''), 'preview'));
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 1000);
  v_offset integer := GREATEST(COALESCE(p_offset, 0), 0);
  v_actor uuid;
  v_total bigint;
  v_rows jsonb;
BEGIN
  IF auth.role() <> 'service_role'
    AND (auth.uid() IS NULL OR NOT public.staff_has_page_access('trip-history'))
  THEN
    RETURN jsonb_build_object('ok', false, 'code', 'FORBIDDEN', 'error', 'Not authorised');
  END IF;
  IF p_start IS NULL OR p_end IS NULL OR p_start > p_end THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_DATE_RANGE', 'error', 'Choose a valid date range');
  END IF;
  IF v_format NOT IN ('preview', 'csv', 'pdf') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_FORMAT', 'error', 'Unknown export format');
  END IF;

  v_actor := CASE WHEN auth.role() = 'service_role' THEN p_actor_user_id ELSE auth.uid() END;

  WITH matched AS (
    SELECT trip.id,
           COALESCE(trip.completed_at, trip.cancelled_at, trip.created_at) AS record_date
    FROM public.trips trip
    WHERE COALESCE(trip.completed_at, trip.cancelled_at, trip.created_at) >= p_start
      AND COALESCE(trip.completed_at, trip.cancelled_at, trip.created_at) <= p_end
      AND (v_council IS NULL OR lower(trip.licensing_council_snapshot) = lower(v_council))
      AND (v_driver IS NULL OR upper(trip.driver_code_snapshot) = upper(v_driver))
      AND (p_service_area_id IS NULL OR trip.service_area_id = p_service_area_id)
      AND (v_status IS NULL OR trip.status = v_status)
  ),
  page AS (
    SELECT matched.id, matched.record_date
    FROM matched
    ORDER BY matched.record_date DESC, matched.id
    LIMIT v_limit OFFSET v_offset
  )
  SELECT
    (SELECT count(*) FROM matched),
    COALESCE((
      SELECT jsonb_agg(
        jsonb_build_object(
          'trip_id', trip.id,
          'booking_reference', COALESCE(trip.trip_number, trip.trip_code, trip.id::text),
          'record_date', page.record_date,
          'booking_created_at', trip.created_at,
          'booking_source', trip.booking_source,
          'hirer_name', COALESCE(corporate.company_name, trip.passenger_name),
          'hirer_type', CASE WHEN trip.corporate_account_id IS NOT NULL THEN 'Corporate account' ELSE 'Passenger' END,
          'passenger_name', trip.passenger_name,
          'passenger_phone', trip.passenger_phone,
          'agreed_pickup_time', COALESCE(trip.scheduled_at, trip.created_at),
          'pickup_time_basis', CASE WHEN trip.scheduled_at IS NOT NULL THEN 'Pre-booked' ELSE 'Immediate (time of booking)' END,
          'pickup_address', trip.pickup_address,
          'destination_address', trip.dropoff_address,
          'driver_name', trip.driver_name_snapshot,
          'driver_code', trip.driver_code_snapshot,
          'vehicle_registration', trip.vehicle_registration_snapshot,
          'licensing_council', trip.licensing_council_snapshot,
          'council_verification', CASE WHEN trip.licensing_council_verified THEN 'Verified' ELSE 'Not verified' END,
          'assigned_at', trip.assigned_at,
          'accepted_at', COALESCE(accepted.accepted_at, trip.scheduled_accepted_at),
          'arrived_at', COALESCE(trip.pickup_arrived_at, trip.arrived_at),
          'started_at', trip.started_at,
          'completed_at', trip.completed_at,
          'quoted_fare_pence', COALESCE(trip.quoted_fare_pence, trip.estimated_total_pence),
          'final_fare_pence', COALESCE(
            trip.final_fare_pence,
            CASE WHEN trip.status = 'completed' THEN trip.gross_fare_pence END
          ),
          'currency', upper(COALESCE(trip.currency_code, trip.currency)),
          'status', trip.status,
          'financial_outcome', trip.financial_outcome,
          'cancelled_at', trip.cancelled_at,
          'cancelled_by', COALESCE(trip.cancelled_by_role, trip.cancelled_by),
          'cancellation_reason', COALESCE(trip.cancellation_reason, trip.cancel_reason),
          'service_area', COALESCE(service_area.name, trip.service_area_code),
          'dispatch_status', trip.dispatch_status,
          'dispatch_mode', trip.dispatch_mode
        )
        ORDER BY page.record_date DESC, page.id
      )
      FROM page
      JOIN public.trips trip ON trip.id = page.id
      LEFT JOIN public.service_areas service_area ON service_area.id = trip.service_area_id
      LEFT JOIN public.corporate_accounts corporate ON corporate.id = trip.corporate_account_id
      LEFT JOIN LATERAL (
        SELECT min(offer.responded_at) AS accepted_at
        FROM public.ride_offers offer
        WHERE offer.trip_id = trip.id AND offer.status = 'accepted'
      ) accepted ON true
    ), '[]'::jsonb)
  INTO v_total, v_rows;

  -- One log entry per retrieval or file, written with the first page.
  IF v_offset = 0 THEN
    INSERT INTO public.trip_record_export_log (actor_user_id, actor_name, format, filters, record_count)
    VALUES (
      v_actor,
      (SELECT staff.full_name FROM public.staff_profiles staff WHERE staff.user_id = v_actor LIMIT 1),
      v_format,
      jsonb_build_object(
        'start', p_start, 'end', p_end, 'council', v_council, 'driver_code', v_driver,
        'service_area_id', p_service_area_id, 'status', v_status
      ),
      v_total
    );
  END IF;

  RETURN jsonb_build_object('ok', true, 'count', v_total, 'offset', v_offset, 'limit', v_limit, 'rows', v_rows);
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Execute privileges
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.trip_record_retention_anchor(timestamptz, timestamptz, timestamptz, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_trip_history_retention() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.capture_trip_driver_identity_snapshot() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.enforce_record_keeping_log_append_only() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_finished_trip_record() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.log_finished_trip_record_correction() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_correct_trip_record(uuid, jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_correct_trip_record(uuid, jsonb, text) TO authenticated;
REVOKE ALL ON FUNCTION public.admin_booking_register_export(timestamptz, timestamptz, text, text, uuid, text, text, integer, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_booking_register_export(timestamptz, timestamptz, text, text, uuid, text, text, integer, integer, uuid) TO service_role;
