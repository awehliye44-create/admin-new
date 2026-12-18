-- Recovered from production schema_migrations 20261218065108 (5fa844c9-9aa3-473d-9ec1-ad7fd1965e8f).
-- Already applied on the live project. Do not re-apply blindly.
-- Corrections to finished bookings go only through the checked admin route (backend),
-- never straight from a browser: the correction function is no longer callable by signed-in users.
DROP FUNCTION IF EXISTS public.admin_correct_trip_record(uuid, jsonb, text);

CREATE OR REPLACE FUNCTION public.admin_correct_trip_record(
  p_trip_id uuid,
  p_changes jsonb,
  p_reason text,
  p_actor_user_id uuid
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
  IF auth.role() <> 'service_role'
     OR p_actor_user_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.staff_profiles staff
       WHERE staff.user_id = p_actor_user_id AND staff.is_owner = true AND staff.is_active = true
     ) THEN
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
  PERFORM set_config('onecab.trip_record_correction_actor', p_actor_user_id::text, true);
  UPDATE public.trips SET
    passenger_name = CASE WHEN p_changes ? 'passenger_name' THEN NULLIF(btrim(p_changes ->> 'passenger_name'), '') ELSE passenger_name END,
    passenger_phone = CASE WHEN p_changes ? 'passenger_phone' THEN NULLIF(btrim(p_changes ->> 'passenger_phone'), '') ELSE passenger_phone END,
    pickup_address = CASE WHEN p_changes ? 'pickup_address' THEN btrim(p_changes ->> 'pickup_address') ELSE pickup_address END,
    dropoff_address = CASE WHEN p_changes ? 'dropoff_address' THEN btrim(p_changes ->> 'dropoff_address') ELSE dropoff_address END,
    cancellation_reason = CASE WHEN p_changes ? 'cancellation_reason' THEN NULLIF(btrim(p_changes ->> 'cancellation_reason'), '') ELSE cancellation_reason END
  WHERE id = p_trip_id;
  PERFORM set_config('onecab.trip_record_correction_reason', '', true);
  PERFORM set_config('onecab.trip_record_correction_actor', '', true);

  RETURN jsonb_build_object('ok', true, 'trip_id', p_trip_id);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_correct_trip_record(uuid, jsonb, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_correct_trip_record(uuid, jsonb, text, uuid) TO service_role;

-- The correction log names the administrator the checked route acted for.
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
  v_actor uuid := COALESCE(
    NULLIF(btrim(COALESCE(current_setting('onecab.trip_record_correction_actor', true), '')), '')::uuid,
    auth.uid()
  );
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
REVOKE ALL ON FUNCTION public.log_finished_trip_record_correction() FROM PUBLIC, anon, authenticated;
