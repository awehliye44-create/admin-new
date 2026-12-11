-- =============================================================================
-- Release 2: Driver Standards Timing Instrumentation (Shadow Capture Only)
--
-- Scope (ZERO Driver Scoring Impact):
--   1. Shadow columns on public.ride_offers:
--      - verified_journey_start_at timestamptz (immutable first valid start per
--        offer/assignment; NEVER writes trips.driver_started_journey_to_pickup_at)
--      - estimated_pickup_eta_seconds integer + estimated_pickup_eta_source text
--        (persisted by commit_dispatch_wave; NEVER writes ride_offers.eta_seconds)
--   2. Reassignment safety for BOTH different-driver AND same-driver-new-offer:
--      - driver_commitment_sessions tracks offer_id alongside driver_id
--      - Baseline & warning flags reset whenever driver_id OR offer_id changes
--      - detect_driver_commitment_monitoring stops stale sessions on driver
--        reassignment ('driver_reassigned') OR offer supersession ('offer_superseded')
--   3. Legacy & v2 scoring untouched: neither get_driver_standards (v1) nor
--      get_driver_standards_v2 reads these shadow columns until validated.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Shadow Columns + Per-Offer First-Write Immutability Trigger
-- -----------------------------------------------------------------------------
ALTER TABLE public.ride_offers
  ADD COLUMN IF NOT EXISTS verified_journey_start_at timestamptz,
  ADD COLUMN IF NOT EXISTS estimated_pickup_eta_seconds integer,
  ADD COLUMN IF NOT EXISTS estimated_pickup_eta_source text;

ALTER TABLE public.driver_commitment_sessions
  ADD COLUMN IF NOT EXISTS offer_id uuid REFERENCES public.ride_offers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS initial_lat double precision,
  ADD COLUMN IF NOT EXISTS initial_lng double precision,
  ADD COLUMN IF NOT EXISTS initial_distance_m double precision;

CREATE OR REPLACE FUNCTION public.trg_preserve_first_offer_verified_journey_start_fn()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO 'public'
AS $function$
BEGIN
  IF OLD.verified_journey_start_at IS NOT NULL THEN
    NEW.verified_journey_start_at := OLD.verified_journey_start_at;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_preserve_first_offer_verified_journey_start ON public.ride_offers;
CREATE TRIGGER trg_preserve_first_offer_verified_journey_start
  BEFORE UPDATE OF verified_journey_start_at ON public.ride_offers
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_preserve_first_offer_verified_journey_start_fn();

-- -----------------------------------------------------------------------------
-- 2. Offer-Aware Commitment Session & Verified Journey-Start Capture (Shadow)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.start_driver_commitment_session(p_trip_id uuid, p_driver_id uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_trip public.trips%ROWTYPE;
  v_driver_id uuid;
  v_offer_id uuid;
  v_lat double precision;
  v_lng double precision;
  v_dist double precision;
BEGIN
  SELECT * INTO v_trip FROM public.trips WHERE id = p_trip_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_driver_id := COALESCE(p_driver_id, v_trip.driver_id);
  IF v_driver_id IS NULL OR v_trip.driver_id IS DISTINCT FROM v_driver_id THEN
    RETURN;
  END IF;

  IF v_trip.pickup_latitude IS NULL OR v_trip.pickup_longitude IS NULL THEN
    RETURN;
  END IF;

  IF NOT public.is_trip_commitment_monitoring_active(v_trip.id) THEN
    RETURN;
  END IF;

  SELECT ro.id
  INTO v_offer_id
  FROM public.ride_offers ro
  WHERE ro.trip_id = p_trip_id
    AND ro.driver_id = v_driver_id
    AND ro.status = 'accepted'
  ORDER BY ro.responded_at DESC NULLS LAST, ro.created_at DESC
  LIMIT 1;

  IF EXISTS (
    SELECT 1 FROM public.driver_commitment_sessions s
    WHERE s.trip_id = p_trip_id
      AND s.driver_id = v_driver_id
      AND s.offer_id IS NOT DISTINCT FROM v_offer_id
      AND s.stopped_at IS NULL
  ) THEN
    RETURN;
  END IF;

  -- Only seed initial baseline from fresh driver_presence (<=30s old);
  -- stale coordinates leave initial_* NULL so the first post-accept GPS sample seeds cleanly.
  SELECT
    CASE WHEN p.last_location_at >= now() - INTERVAL '30 seconds' THEN p.lat ELSE NULL END,
    CASE WHEN p.last_location_at >= now() - INTERVAL '30 seconds' THEN p.lng ELSE NULL END
  INTO v_lat, v_lng
  FROM public.drivers d
  LEFT JOIN public.driver_presence p ON p.driver_id = d.id
  WHERE d.id = v_driver_id;

  v_dist := CASE
    WHEN v_lat IS NOT NULL AND v_lng IS NOT NULL THEN
      public.haversine_meters(v_lat, v_lng, v_trip.pickup_latitude, v_trip.pickup_longitude)
    ELSE NULL
  END;

  INSERT INTO public.driver_commitment_sessions (
    trip_id, driver_id, offer_id, pickup_lat, pickup_lng,
    initial_lat, initial_lng, initial_distance_m,
    min_distance_m, last_distance_m, last_progress_at
  ) VALUES (
    p_trip_id, v_driver_id, v_offer_id, v_trip.pickup_latitude, v_trip.pickup_longitude,
    v_lat, v_lng, v_dist,
    v_dist, v_dist, now()
  )
  ON CONFLICT (trip_id) DO UPDATE
  SET
    driver_id = EXCLUDED.driver_id,
    offer_id = EXCLUDED.offer_id,
    stopped_at = NULL,
    stop_reason = NULL,
    pickup_lat = EXCLUDED.pickup_lat,
    pickup_lng = EXCLUDED.pickup_lng,
    initial_lat = CASE
      WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
        OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
        THEN EXCLUDED.initial_lat
      ELSE COALESCE(driver_commitment_sessions.initial_lat, EXCLUDED.initial_lat)
    END,
    initial_lng = CASE
      WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
        OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
        THEN EXCLUDED.initial_lng
      ELSE COALESCE(driver_commitment_sessions.initial_lng, EXCLUDED.initial_lng)
    END,
    initial_distance_m = CASE
      WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
        OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
        THEN EXCLUDED.initial_distance_m
      ELSE COALESCE(driver_commitment_sessions.initial_distance_m, EXCLUDED.initial_distance_m)
    END,
    min_distance_m = CASE
      WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
        OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
        THEN EXCLUDED.min_distance_m
      ELSE COALESCE(driver_commitment_sessions.min_distance_m, EXCLUDED.min_distance_m)
    END,
    last_distance_m = EXCLUDED.last_distance_m,
    last_progress_at = CASE
      WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
        OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
        THEN now()
      ELSE COALESCE(driver_commitment_sessions.last_progress_at, now())
    END,
    moving_away_warned_at = CASE
      WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
        OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
        THEN NULL
      ELSE driver_commitment_sessions.moving_away_warned_at
    END,
    no_progress_warned_at = CASE
      WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
        OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
        THEN NULL
      ELSE driver_commitment_sessions.no_progress_warned_at
    END,
    updated_at = now()
  WHERE driver_commitment_sessions.stopped_at IS NOT NULL
     OR driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
     OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.record_verified_journey_start_to_pickup(
  p_trip_id uuid,
  p_driver_id uuid,
  p_lat double precision,
  p_lng double precision,
  p_gps_recorded_at timestamptz,
  p_accuracy double precision DEFAULT NULL,
  p_speed double precision DEFAULT NULL
)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_trip record;
  v_session record;
  v_offer_id uuid;
  v_offer_responded_at timestamptz;
  v_offer_started_at timestamptz;
  v_ref_at timestamptz;
  v_dist double precision;
  v_closed double precision;
  v_displaced double precision;
  v_qualified boolean := false;
  v_event_ts timestamptz;
  v_updated integer := 0;
BEGIN
  IF p_trip_id IS NULL OR p_driver_id IS NULL
     OR p_lat IS NULL OR p_lng IS NULL
     OR p_gps_recorded_at IS NULL THEN
    RETURN false;
  END IF;

  -- Ignore poor GPS fixes (>100m accuracy) to prevent cell-tower jitter false starts.
  IF p_accuracy IS NOT NULL AND p_accuracy > 100 THEN
    RETURN false;
  END IF;

  SELECT
    t.id,
    t.driver_id,
    t.is_scheduled,
    t.scheduled_ack_acknowledged_at,
    t.pickup_latitude,
    t.pickup_longitude,
    COALESCE(t.pickup_arrived_at, t.arrived_at) AS pickup_at
  INTO v_trip
  FROM public.trips t
  WHERE t.id = p_trip_id;

  -- Strictly require the caller's driver_id to match the CURRENT trip assignment.
  IF NOT FOUND
     OR v_trip.driver_id IS DISTINCT FROM p_driver_id
     OR v_trip.pickup_at IS NOT NULL
     OR v_trip.pickup_latitude IS NULL
     OR v_trip.pickup_longitude IS NULL THEN
    RETURN false;
  END IF;

  IF NOT public.is_trip_commitment_monitoring_active(p_trip_id) THEN
    RETURN false;
  END IF;

  -- Look up the CURRENT active accepted offer for this (trip, driver) assignment.
  SELECT ro.id, ro.responded_at, ro.verified_journey_start_at
  INTO v_offer_id, v_offer_responded_at, v_offer_started_at
  FROM public.ride_offers ro
  WHERE ro.trip_id = p_trip_id
    AND ro.driver_id = p_driver_id
    AND ro.status = 'accepted'
  ORDER BY ro.responded_at DESC NULLS LAST, ro.created_at DESC
  LIMIT 1;

  IF v_offer_id IS NULL OR v_offer_started_at IS NOT NULL THEN
    RETURN false;
  END IF;

  -- Timer start: acknowledged activation for scheduled trips; offer acceptance for instant trips.
  IF COALESCE(v_trip.is_scheduled, false) THEN
    v_ref_at := v_trip.scheduled_ack_acknowledged_at;
  ELSE
    v_ref_at := v_offer_responded_at;
  END IF;

  IF v_ref_at IS NULL OR p_gps_recorded_at < v_ref_at THEN
    RETURN false;
  END IF;

  v_dist := public.haversine_meters(p_lat, p_lng, v_trip.pickup_latitude, v_trip.pickup_longitude);

  SELECT s.id, s.initial_lat, s.initial_lng, s.initial_distance_m, s.min_distance_m
  INTO v_session
  FROM public.driver_commitment_sessions s
  WHERE s.trip_id = p_trip_id
    AND s.driver_id = p_driver_id
    AND s.offer_id IS NOT DISTINCT FROM v_offer_id
    AND s.stopped_at IS NULL
  LIMIT 1;

  IF NOT FOUND THEN
    -- Seed baseline session for this specific (driver_id, offer_id);
    -- never trigger on seed sample, and reset cleanly if an older driver OR older offer existed.
    INSERT INTO public.driver_commitment_sessions (
      trip_id, driver_id, offer_id, pickup_lat, pickup_lng,
      initial_lat, initial_lng, initial_distance_m,
      min_distance_m, last_distance_m, last_progress_at
    ) VALUES (
      p_trip_id, p_driver_id, v_offer_id, v_trip.pickup_latitude, v_trip.pickup_longitude,
      p_lat, p_lng, v_dist,
      v_dist, v_dist, now()
    )
    ON CONFLICT (trip_id) DO UPDATE
    SET
      driver_id = EXCLUDED.driver_id,
      offer_id = EXCLUDED.offer_id,
      stopped_at = NULL,
      stop_reason = NULL,
      pickup_lat = EXCLUDED.pickup_lat,
      pickup_lng = EXCLUDED.pickup_lng,
      initial_lat = CASE
        WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
          OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
          THEN EXCLUDED.initial_lat
        ELSE COALESCE(driver_commitment_sessions.initial_lat, EXCLUDED.initial_lat)
      END,
      initial_lng = CASE
        WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
          OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
          THEN EXCLUDED.initial_lng
        ELSE COALESCE(driver_commitment_sessions.initial_lng, EXCLUDED.initial_lng)
      END,
      initial_distance_m = CASE
        WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
          OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
          THEN EXCLUDED.initial_distance_m
        ELSE COALESCE(driver_commitment_sessions.initial_distance_m, EXCLUDED.initial_distance_m)
      END,
      min_distance_m = CASE
        WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
          OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
          THEN EXCLUDED.min_distance_m
        ELSE COALESCE(driver_commitment_sessions.min_distance_m, EXCLUDED.min_distance_m)
      END,
      last_distance_m = EXCLUDED.last_distance_m,
      last_progress_at = CASE
        WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
          OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
          THEN now()
        ELSE COALESCE(driver_commitment_sessions.last_progress_at, now())
      END,
      moving_away_warned_at = CASE
        WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
          OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
          THEN NULL
        ELSE driver_commitment_sessions.moving_away_warned_at
      END,
      no_progress_warned_at = CASE
        WHEN driver_commitment_sessions.driver_id IS DISTINCT FROM EXCLUDED.driver_id
          OR driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id
          THEN NULL
        ELSE driver_commitment_sessions.no_progress_warned_at
      END,
      updated_at = now();
    RETURN false;
  END IF;

  -- If session was created without a baseline location, seed it now and wait for next sample.
  IF v_session.initial_distance_m IS NULL OR v_session.initial_lat IS NULL OR v_session.initial_lng IS NULL THEN
    UPDATE public.driver_commitment_sessions
    SET
      initial_lat = COALESCE(initial_lat, p_lat),
      initial_lng = COALESCE(initial_lng, p_lng),
      initial_distance_m = COALESCE(initial_distance_m, v_dist),
      min_distance_m = COALESCE(min_distance_m, v_dist),
      last_distance_m = v_dist,
      updated_at = now()
    WHERE id = v_session.id;
    RETURN false;
  END IF;

  v_closed := v_session.initial_distance_m - v_dist;
  v_displaced := public.haversine_meters(p_lat, p_lng, v_session.initial_lat, v_session.initial_lng);

  IF v_session.initial_distance_m > 120 THEN
    IF (v_closed >= 50 AND v_displaced >= 50) OR v_dist <= 100 THEN
      v_qualified := true;
    END IF;
  ELSE
    IF v_closed >= 20 OR (v_displaced >= 20 AND COALESCE(p_speed, 0) >= 1.5) THEN
      v_qualified := true;
    END IF;
  END IF;

  IF NOT v_qualified THEN
    RETURN false;
  END IF;

  v_event_ts := LEAST(now(), GREATEST(v_ref_at, p_gps_recorded_at));

  -- Shadow write ONLY to ride_offers.verified_journey_start_at (never trips.driver_started_journey_to_pickup_at)
  UPDATE public.ride_offers
  SET verified_journey_start_at = v_event_ts
  WHERE id = v_offer_id
    AND trip_id = p_trip_id
    AND driver_id = p_driver_id
    AND status = 'accepted'
    AND verified_journey_start_at IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$function$;

REVOKE ALL ON FUNCTION public.record_verified_journey_start_to_pickup(uuid, uuid, double precision, double precision, timestamptz, double precision, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_verified_journey_start_to_pickup(uuid, uuid, double precision, double precision, timestamptz, double precision, double precision) TO service_role;

CREATE OR REPLACE FUNCTION public.detect_driver_commitment_monitoring()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r RECORD;
  v_active_offer_id uuid;
  v_active_offer_started_at timestamptz;
  v_lat double precision;
  v_lng double precision;
  v_dist double precision;
  v_min_dist double precision;
  v_progress boolean;
  v_traffic_exempt boolean;
  v_speed_kmh double precision;
  c_moving_away_m constant double precision := 800;
  c_no_progress_seconds constant integer := 120;
  c_progress_decrease_m constant double precision := 30;
  c_traffic_speed_kmh constant double precision := 4;
BEGIN
  FOR r IN
    SELECT
      s.*,
      t.driver_id AS trip_driver_id,
      t.status AS trip_status,
      t.pickup_arrived_at,
      t.arrived_at,
      p.lat AS presence_lat,
      p.lng AS presence_lng,
      p.speed AS presence_speed,
      p.accuracy_m AS presence_accuracy,
      p.last_location_at,
      p.last_gps_recorded_at,
      p.last_significant_move_at,
      d.current_lat,
      d.current_lng
    FROM public.driver_commitment_sessions s
    INNER JOIN public.trips t ON t.id = s.trip_id
    INNER JOIN public.drivers d ON d.id = s.driver_id
    LEFT JOIN public.driver_presence p ON p.driver_id = s.driver_id
    WHERE s.stopped_at IS NULL
  LOOP
    IF r.trip_driver_id IS DISTINCT FROM r.driver_id THEN
      PERFORM public.stop_driver_commitment_session(r.trip_id, 'driver_reassigned');
      CONTINUE;
    END IF;

    IF NOT public.is_trip_commitment_monitoring_active(r.trip_id) THEN
      PERFORM public.stop_driver_commitment_session(r.trip_id, 'trip_phase_ended');
      CONTINUE;
    END IF;

    SELECT ro.id, ro.verified_journey_start_at
    INTO v_active_offer_id, v_active_offer_started_at
    FROM public.ride_offers ro
    WHERE ro.trip_id = r.trip_id
      AND ro.driver_id = r.driver_id
      AND ro.status = 'accepted'
    ORDER BY ro.responded_at DESC NULLS LAST, ro.created_at DESC
    LIMIT 1;

    -- Stop stale session if the trip was reassigned back to the SAME driver under a NEW offer
    IF r.offer_id IS NOT NULL AND v_active_offer_id IS DISTINCT FROM r.offer_id THEN
      PERFORM public.stop_driver_commitment_session(r.trip_id, 'offer_superseded');
      CONTINUE;
    END IF;

    v_lat := COALESCE(r.presence_lat, r.current_lat);
    v_lng := COALESCE(r.presence_lng, r.current_lng);

    IF v_lat IS NULL OR v_lng IS NULL THEN
      CONTINUE;
    END IF;

    IF r.last_location_at IS NOT NULL
       AND r.last_location_at < now() - INTERVAL '110 seconds' THEN
      CONTINUE;
    END IF;

    -- Backstop: record shadow verified journey start if not yet recorded via live GPS mirror.
    IF v_active_offer_id IS NOT NULL AND v_active_offer_started_at IS NULL THEN
      BEGIN
        PERFORM public.record_verified_journey_start_to_pickup(
          r.trip_id,
          r.driver_id,
          v_lat,
          v_lng,
          COALESCE(r.last_gps_recorded_at, r.last_location_at, now()),
          r.presence_accuracy,
          r.presence_speed
        );
      EXCEPTION WHEN OTHERS THEN
        RAISE LOG 'detect_driver_commitment_monitoring: journey_start hook error trip=% err=%',
          r.trip_id, SQLERRM;
      END;
    END IF;

    v_dist := public.haversine_meters(v_lat, v_lng, r.pickup_lat, r.pickup_lng);
    v_min_dist := COALESCE(r.min_distance_m, v_dist);
    v_progress := FALSE;

    IF v_dist < v_min_dist - 5 THEN
      v_min_dist := v_dist;
      v_progress := TRUE;
    ELSIF r.last_distance_m IS NOT NULL AND v_dist <= r.last_distance_m - c_progress_decrease_m THEN
      v_progress := TRUE;
    END IF;

    UPDATE public.driver_commitment_sessions
    SET
      min_distance_m = v_min_dist,
      last_distance_m = v_dist,
      last_progress_at = CASE WHEN v_progress THEN now() ELSE last_progress_at END,
      updated_at = now()
    WHERE id = r.id;

    -- Rule 1: moving farther than 800 m from closest approach to pickup.
    IF r.moving_away_warned_at IS NULL
       AND v_dist > v_min_dist + c_moving_away_m THEN
      PERFORM public.record_driver_commitment_warning(
        r.id,
        'moving_away',
        'You''re moving away from the pickup.'
      );
    END IF;

    -- Rule 2: no meaningful progress for >2 min (exempt normal road movement).
    IF r.no_progress_warned_at IS NULL
       AND r.last_progress_at < now() - (c_no_progress_seconds * INTERVAL '1 second') THEN
      v_speed_kmh := COALESCE(r.presence_speed, 0) * 3.6;
      v_traffic_exempt :=
        (r.last_significant_move_at IS NOT NULL
          AND r.last_significant_move_at >= now() - (c_no_progress_seconds * INTERVAL '1 second'))
        OR (
          v_speed_kmh >= c_traffic_speed_kmh
          AND r.last_location_at IS NOT NULL
          AND r.last_location_at >= now() - INTERVAL '90 seconds'
        );

      IF NOT v_traffic_exempt THEN
        PERFORM public.record_driver_commitment_warning(
          r.id,
          'no_progress',
          'Your passenger is waiting.'
        );
      END IF;
    END IF;
  END LOOP;
END;
$function$;

-- -----------------------------------------------------------------------------
-- 3. Live GPS Location Mirror Hook (submit_driver_location_sample)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_driver_location_sample(p_driver_id uuid, p_lat double precision, p_lng double precision, p_gps_recorded_at timestamp with time zone, p_accuracy double precision DEFAULT NULL::double precision, p_heading double precision DEFAULT NULL::double precision, p_speed double precision DEFAULT NULL::double precision, p_app_state text DEFAULT NULL::text, p_platform text DEFAULT NULL::text, p_source text DEFAULT NULL::text, p_trip_id uuid DEFAULT NULL::uuid, p_location_sequence bigint DEFAULT NULL::bigint, p_altitude double precision DEFAULT NULL::double precision)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_prev public.driver_presence%ROWTYPE;
  v_result public.driver_presence;
  v_source text := NULLIF(trim(COALESCE(p_source, '')), '');
  v_is_active_trip boolean := false;
  v_is_background boolean := false;
  v_prev_is_foreground boolean := false;
  v_mirror_trip_id uuid := NULL;
  v_trip_mirror_skipped boolean := false;
  v_trip_mirror_reason text := NULL;
  v_caller_driver_id uuid;
  v_presence_updated boolean := false;
  v_trip_mirrored boolean := false;
  v_reason text := 'PRESENCE_ACCEPTED';
  v_online boolean := false;
  v_tdll_rows integer := 0;
BEGIN
  IF p_driver_id IS NULL THEN
    PERFORM public.record_driver_location_publish_diag(
      'rpc', 'DRIVER_ID_REQUIRED', NULL, p_trip_id, p_app_state, p_source,
      p_gps_recorded_at, p_location_sequence, NULL, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, 'driver_id_required',
      '{}'::jsonb
    );
    RAISE EXCEPTION 'driver_id required';
  END IF;
  IF p_gps_recorded_at IS NULL THEN
    PERFORM public.record_driver_location_publish_diag(
      'rpc', 'GPS_RECORDED_AT_REQUIRED', p_driver_id, p_trip_id, p_app_state, p_source,
      NULL, p_location_sequence, NULL, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, 'gps_recorded_at_required',
      '{}'::jsonb
    );
    RAISE EXCEPTION 'gps_recorded_at required';
  END IF;

  IF auth.uid() IS NOT NULL THEN
    v_caller_driver_id := public.current_driver_id();
    IF v_caller_driver_id IS NULL OR v_caller_driver_id IS DISTINCT FROM p_driver_id THEN
      PERFORM public.record_driver_location_publish_diag(
        'rpc', 'DRIVER_ID_MISMATCH', p_driver_id, p_trip_id, p_app_state, p_source,
        p_gps_recorded_at, p_location_sequence, NULL, NULL, true, 'rejected',
        false, p_trip_id IS NOT NULL, false, 'RPC', NULL, 'DRIVER_ID_MISMATCH',
        '{}'::jsonb
      );
      RAISE EXCEPTION 'DRIVER_ID_MISMATCH'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_is_active_trip :=
    v_source IS NOT NULL
    AND lower(v_source) LIKE 'active_trip%';

  IF v_is_active_trip AND p_trip_id IS NULL THEN
    v_is_active_trip := false;
    v_source := CASE
      WHEN lower(COALESCE(p_app_state, '')) IN ('background', 'backgrounded')
        THEN 'background_gps'
      ELSE COALESCE(v_source, 'foreground_gps')
    END;
  END IF;

  IF p_trip_id IS NOT NULL THEN
    IF public.driver_is_assigned_to_live_trip(p_driver_id, p_trip_id) THEN
      v_mirror_trip_id := p_trip_id;
    ELSE
      v_trip_mirror_skipped := true;
      -- Distinguish missing live vs mismatch using canonical helpers.
      IF NOT EXISTS (
        SELECT 1 FROM public.trips t
        WHERE t.id = p_trip_id
          AND public.trip_status_is_live_trackable(t.status)
      ) THEN
        v_trip_mirror_reason := 'TRIP_NOT_LIVE';
      ELSE
        v_trip_mirror_reason := 'TRIP_DRIVER_MISMATCH';
      END IF;
      RAISE LOG
        'submit_driver_location_sample: trip mirror skipped (%) driver=% trip=%',
        v_trip_mirror_reason,
        p_driver_id,
        p_trip_id;
    END IF;
  ELSE
    v_trip_mirror_reason := 'TRIP_ID_MISSING';
  END IF;

  SELECT * INTO v_prev FROM public.driver_presence WHERE driver_id = p_driver_id;
  -- online_intent column stores drivers.driver_online_intent (not presence status).
  SELECT COALESCE(d.driver_online_intent, false)
    INTO v_online
  FROM public.drivers d
  WHERE d.id = p_driver_id;
  IF NOT FOUND THEN
    v_online := false;
  END IF;

  IF p_location_sequence IS NOT NULL
     AND v_prev.location_sequence IS NOT NULL
     AND p_location_sequence < v_prev.location_sequence
  THEN
    v_reason := 'OUT_OF_ORDER_SAMPLE';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object('trip_mirror_reason', v_trip_mirror_reason)
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  IF p_location_sequence IS NOT NULL
     AND v_prev.location_sequence IS NOT NULL
     AND p_location_sequence = v_prev.location_sequence
     AND v_prev.last_gps_recorded_at IS NOT NULL
     AND v_prev.last_gps_recorded_at = p_gps_recorded_at
  THEN
    v_reason := 'STALE_SAMPLE';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object('trip_mirror_reason', v_trip_mirror_reason, 'duplicate', true)
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  IF v_prev.last_gps_recorded_at IS NOT NULL
     AND p_gps_recorded_at < v_prev.last_gps_recorded_at
     AND (
       p_location_sequence IS NULL
       OR v_prev.location_sequence IS NULL
       OR p_location_sequence <= v_prev.location_sequence
     )
  THEN
    v_reason := 'STALE_SAMPLE';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, NULL, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object('trip_mirror_reason', v_trip_mirror_reason)
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  v_is_background :=
    lower(COALESCE(p_app_state, '')) IN ('background', 'backgrounded')
    OR (v_source IS NOT NULL AND lower(v_source) LIKE '%background%');

  v_prev_is_foreground :=
    lower(COALESCE(v_prev.app_state, '')) IN ('foreground', 'active')
    OR lower(COALESCE(v_prev.location_source, '')) LIKE '%foreground%';

  IF v_is_background
     AND v_prev_is_foreground
     AND v_prev.last_gps_recorded_at IS NOT NULL
     AND p_gps_recorded_at <= v_prev.last_gps_recorded_at
  THEN
    v_reason := 'PRESENCE_REJECTED';
    PERFORM public.record_driver_location_publish_diag(
      'rpc', v_reason, p_driver_id, p_trip_id, p_app_state, COALESCE(v_source, p_source),
      p_gps_recorded_at, p_location_sequence, v_online, true, true, 'rejected',
      false, p_trip_id IS NOT NULL, false, 'RPC', NULL, NULL,
      jsonb_build_object(
        'reject', 'bg_not_newer_than_fg',
        'trip_mirror_reason', v_trip_mirror_reason
      )
    );
    RETURN jsonb_build_object(
      'trip_mirrored', false,
      'trip_mirror_skipped', v_trip_mirror_skipped,
      'trip_id_requested', p_trip_id,
      'presence_updated', false,
      'reason_code', v_reason,
      'trip_mirror_reason', v_trip_mirror_reason,
      'presence', to_jsonb(v_prev)
    );
  END IF;

  v_result := public.upsert_driver_presence(
    p_driver_id => p_driver_id,
    p_lat => p_lat,
    p_lng => p_lng,
    p_heading => p_heading,
    p_speed => p_speed,
    p_app_state => p_app_state,
    p_platform => p_platform,
    p_accuracy => p_accuracy,
    p_gps_recorded_at => p_gps_recorded_at,
    p_source => COALESCE(v_source, p_source)
  );

  IF v_result.last_gps_recorded_at IS NOT DISTINCT FROM p_gps_recorded_at THEN
    v_presence_updated := true;

    -- upsert_driver_presence has just decided is_online for this driver on the
    -- row-locked drivers row; the sequence/altitude follow-up must not trigger
    -- a further full eligibility evaluation.
    PERFORM set_config('onecab.presence_sync_owner', p_driver_id::text, true);
    UPDATE public.driver_presence
    SET
      location_sequence = COALESCE(p_location_sequence, location_sequence),
      altitude_m = COALESCE(p_altitude, altitude_m),
      updated_at = now()
    WHERE driver_id = p_driver_id;
    PERFORM set_config('onecab.presence_sync_owner', '', true);

    UPDATE public.drivers
    SET location_sequence = COALESCE(p_location_sequence, location_sequence)
    WHERE id = p_driver_id;

    SELECT * INTO v_result FROM public.driver_presence WHERE driver_id = p_driver_id;

    IF v_mirror_trip_id IS NOT NULL THEN
      INSERT INTO public.trip_driver_live_location AS tdll (
        trip_id,
        driver_id,
        latitude,
        longitude,
        gps_recorded_at,
        server_received_at,
        accuracy_m,
        speed,
        heading,
        altitude_m,
        location_sequence,
        updated_at
      ) VALUES (
        v_mirror_trip_id,
        p_driver_id,
        p_lat,
        p_lng,
        p_gps_recorded_at,
        now(),
        p_accuracy,
        p_speed,
        p_heading,
        p_altitude,
        p_location_sequence,
        now()
      )
      ON CONFLICT (trip_id) DO UPDATE SET
        driver_id = EXCLUDED.driver_id,
        latitude = EXCLUDED.latitude,
        longitude = EXCLUDED.longitude,
        gps_recorded_at = EXCLUDED.gps_recorded_at,
        server_received_at = EXCLUDED.server_received_at,
        accuracy_m = COALESCE(EXCLUDED.accuracy_m, tdll.accuracy_m),
        speed = COALESCE(EXCLUDED.speed, tdll.speed),
        heading = COALESCE(EXCLUDED.heading, tdll.heading),
        altitude_m = COALESCE(EXCLUDED.altitude_m, tdll.altitude_m),
        location_sequence = COALESCE(EXCLUDED.location_sequence, tdll.location_sequence),
        updated_at = now()
      WHERE
        EXCLUDED.gps_recorded_at >= tdll.gps_recorded_at
        AND (
          EXCLUDED.location_sequence IS NULL
          OR tdll.location_sequence IS NULL
          OR EXCLUDED.location_sequence >= tdll.location_sequence
        );
      GET DIAGNOSTICS v_tdll_rows = ROW_COUNT;
      IF v_tdll_rows > 0 THEN
        v_trip_mirrored := true;
        v_reason := 'TRIP_MIRRORED';
        v_trip_mirror_reason := 'TRIP_MIRRORED';
        BEGIN
          PERFORM public.record_verified_journey_start_to_pickup(
            v_mirror_trip_id,
            p_driver_id,
            p_lat,
            p_lng,
            p_gps_recorded_at,
            p_accuracy,
            p_speed
          );
        EXCEPTION WHEN OTHERS THEN
          RAISE LOG 'submit_driver_location_sample: journey_start hook error trip=% err=%',
            v_mirror_trip_id, SQLERRM;
        END;
      ELSE
        v_trip_mirrored := false;
        v_reason := 'TRIP_MIRROR_STALE_SKIPPED';
        v_trip_mirror_reason := 'TRIP_MIRROR_STALE_SKIPPED';
        v_trip_mirror_skipped := true;
      END IF;
    ELSIF p_trip_id IS NULL THEN
      v_reason := 'NO_ACTIVE_TRIP';
      v_trip_mirror_reason := COALESCE(v_trip_mirror_reason, 'NO_ACTIVE_TRIP');
    ELSE
      -- Presence advanced; mirror skipped for explicit reason.
      v_reason := COALESCE(v_trip_mirror_reason, 'TRIP_MIRROR_SKIPPED');
    END IF;
  ELSE
    v_reason := 'PRESENCE_REJECTED';
  END IF;

  PERFORM public.record_driver_location_publish_diag(
    'rpc',
    v_reason,
    p_driver_id,
    p_trip_id,
    p_app_state,
    COALESCE(v_source, p_source),
    p_gps_recorded_at,
    p_location_sequence,
    v_online,
    v_is_background,
    true,
    CASE WHEN v_presence_updated THEN 'accepted' ELSE 'rejected' END,
    v_presence_updated,
    p_trip_id IS NOT NULL,
    v_trip_mirrored,
    'RPC',
    NULL,
    NULL,
    jsonb_build_object(
      'trip_mirror_reason', v_trip_mirror_reason,
      'trip_mirror_skipped', v_trip_mirror_skipped
    )
  );

  RETURN jsonb_build_object(
    'trip_mirrored', v_trip_mirrored,
    'trip_mirror_skipped', v_trip_mirror_skipped,
    'trip_id_requested', p_trip_id,
    'presence_updated', v_presence_updated,
    'reason_code', v_reason,
    'trip_mirror_reason', v_trip_mirror_reason,
    'presence', to_jsonb(v_result)
  );
END;
$function$
;

-- -----------------------------------------------------------------------------
-- 4. Shadow Dispatch Offer ETA Persistence (commit_dispatch_wave)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.commit_dispatch_wave(p_trip_id uuid, p_expected_version integer, p_offers jsonb, p_expires_in_seconds integer DEFAULT 20)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_trip public.trips%ROWTYPE;
  v_now timestamptz := now();
  v_new_version integer;
  v_new_round integer;
  v_inserted_offers jsonb := '[]'::jsonb;
  v_base_pence integer;
  v_preset_result jsonb;
  v_presets_enabled boolean := false;
  v_disabled_reason text := 'unavailable';
  v_max_reduction numeric := 0;
  v_countdown integer;
  v_passenger_rating jsonb := jsonb_build_object('passenger_rating', NULL, 'passenger_rating_count', NULL);
  v_default_wave integer;
  v_wave_base_pct numeric;
  v_wave_reduction_pct numeric;
  v_wave_effective_pct numeric;
  v_airport_known integer;
  v_airport_pence integer;
  v_airport_state text;
  v_other_pence integer;
  v_split jsonb;
  v_wave_net_pence integer := NULL;
  v_wave_display_net integer := NULL;
  v_wave_net_fields jsonb := '{}'::jsonb;
  v_wave_airport_fields jsonb := '{}'::jsonb;
  v_annotated_preset_options jsonb := NULL;
  r RECORD;
BEGIN
  SELECT * INTO v_trip FROM public.trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRIP_NOT_FOUND');
  END IF;

  IF v_trip.trip_version != p_expected_version THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'VERSION_MISMATCH',
      'current_version', v_trip.trip_version,
      'expected_version', p_expected_version
    );
  END IF;

  IF v_trip.status NOT IN ('pending', 'searching', 'offered', 'searching_new_driver') THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'INVALID_TRIP_STATE',
      'current_status', v_trip.status
    );
  END IF;

  -- Compute shared immutable wave data ONCE per wave (replaces N× trigger lookups)
  BEGIN
    v_passenger_rating := public.passenger_offer_rating(v_trip.passenger_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG '[commit_dispatch_wave] passenger_offer_rating failed trip_id=% err=%', p_trip_id, SQLERRM;
    v_passenger_rating := jsonb_build_object('passenger_rating', NULL, 'passenger_rating_count', NULL);
  END;

  BEGIN
    v_preset_result := public.compute_ride_offer_preset_options(v_trip);
    v_presets_enabled := COALESCE((v_preset_result->>'ok')::boolean, false)
      AND jsonb_typeof(v_preset_result->'preset_options') = 'array'
      AND COALESCE(jsonb_array_length(v_preset_result->'preset_options'), 0) = 3;
    v_disabled_reason := COALESCE(v_preset_result->>'reason', 'unavailable');
  EXCEPTION WHEN OTHERS THEN
    v_preset_result := jsonb_build_object('ok', false, 'reason', 'preset_compute_failed');
    v_presets_enabled := false;
    v_disabled_reason := 'preset_compute_failed';
    RAISE LOG '[commit_dispatch_wave] preset compute failed trip_id=% err=%', p_trip_id, SQLERRM;
  END;

  IF v_presets_enabled THEN
    v_base_pence := (v_preset_result->>'base_pence')::integer;
  ELSE
    v_base_pence := public.trip_negotiation_base_fare_pence(v_trip);
  END IF;

  v_countdown := NULLIF((v_preset_result->>'countdown_seconds')::integer, 0);

  v_new_version := v_trip.trip_version + 1;
  SELECT MAX(NULLIF((x->>'broadcast_round')::integer, 0))
    INTO v_new_round
  FROM jsonb_array_elements(COALESCE(p_offers, '[]'::jsonb)) AS x;
  IF v_new_round IS NULL OR v_new_round < 1 THEN
    v_new_round := COALESCE(v_trip.current_broadcast_round, 0) + 1;
  END IF;
  v_max_reduction := COALESCE(v_trip.max_wave_commission_reduction_percent, 0);

  v_default_wave := (((v_new_round - 1) % 3) + 1);
  IF v_default_wave < 1 OR v_default_wave > 3 THEN
    v_default_wave := 1;
  END IF;

  SELECT wc.base_percent, wc.reduction_percent, wc.effective_percent
    INTO v_wave_base_pct, v_wave_reduction_pct, v_wave_effective_pct
  FROM public.resolve_wave_commission_percent(v_default_wave, 0) AS wc;

  v_airport_known := public.offer_resolve_airport_pence(v_trip);
  v_airport_pence := COALESCE(v_airport_known, 0);
  v_airport_state := CASE
    WHEN v_airport_known IS NULL THEN 'unknown'
    WHEN v_airport_known > 0 THEN 'present'
    ELSE 'zero'
  END;
  v_other_pence := GREATEST(0, COALESCE(v_trip.other_pass_through_charges_pence, 0));

  IF v_base_pence IS NOT NULL AND v_base_pence > 0 THEN
    v_split := public.offer_driver_net_split_for_trip(
      v_trip, v_base_pence, v_airport_pence, v_other_pence, v_wave_effective_pct, v_wave_base_pct
    );
    v_airport_pence := (v_split->>'airport_pence')::int;
    v_other_pence := (v_split->>'other_pass_through_pence')::int;
    v_wave_net_pence := (v_split->>'net_pence')::int;
    v_wave_display_net := (v_split->>'display_net_pence')::int;
    IF v_wave_net_pence IS NOT NULL AND v_wave_net_pence > 0 THEN
      v_wave_net_fields := jsonb_build_object(
        'driver_net_fare_pence', v_wave_display_net,
        'driver_earnings_pence', v_wave_display_net,
        'driver_net_preview_pence', v_wave_display_net,
        'driver_journey_net_pence', (v_split->>'display_journey_net_pence')::int,
        'final_trip_fare_pence', v_base_pence,
        'trip_fare_pence', v_base_pence,
        'currency', 'gbp',
        'currency_code', 'gbp',
        'commission_percent', v_wave_effective_pct,
        'effective_commission_percent', v_wave_effective_pct,
        'wave_commission_reduction_percent', v_wave_reduction_pct,
        'base_commission_percent', v_wave_base_pct,
        'platform_commission_pence', CASE WHEN COALESCE((v_split->>'locked_promotion_pence')::int, 0) > 0 THEN (v_split->>'commission_pence')::int ELSE GREATEST(0, v_base_pence - v_wave_net_pence) END
      );
    END IF;
  END IF;

  v_wave_airport_fields := jsonb_build_object('airport_charge_state', v_airport_state);
  IF v_airport_state = 'present' THEN
    v_wave_airport_fields := v_wave_airport_fields || jsonb_build_object(
      'airport_charge_pence', v_airport_pence,
      'route_extra_items', jsonb_build_array(
        jsonb_build_object(
          'type', 'airport',
          'label', 'Airport',
          'amount_pence', v_airport_pence
        )
      )
    );
  ELSIF v_airport_state = 'zero' THEN
    v_wave_airport_fields := v_wave_airport_fields || jsonb_build_object('airport_charge_pence', 0);
  END IF;

  IF v_presets_enabled THEN
    v_annotated_preset_options := public.offer_annotate_preset_nets(
      v_preset_result->'preset_options', v_airport_pence, v_other_pence, v_wave_effective_pct
    );
  END IF;

  -- Signal to tr_stamp_offer_presets_fn and tr_ride_offer_delivery_trace inside
  -- this SECURITY DEFINER scope ONLY that wave-level presets and delivery_trace
  -- were authoritatively pre-computed for p_trip_id. Reset immediately after the
  -- loop (including on exception) so standalone/nested inserts never reuse it.
  BEGIN
    PERFORM set_config('onecab.dispatch_wave_precomputed_trip', p_trip_id::text, true);

    UPDATE public.trips
    SET
      status = 'offered',
      dispatch_status = 'broadcasting',
      current_broadcast_round = v_new_round,
      trip_version = v_new_version,
      updated_at = v_now
    WHERE id = p_trip_id;

    FOR r IN
      SELECT
        (x->>'driver_id')::uuid AS driver_id,
        coalesce((x->>'is_stacked')::boolean, false) AS is_stacked,
        coalesce((x->>'expires_at')::timestamptz, v_now + (p_expires_in_seconds || ' seconds')::interval) AS expires_at,
        (x->>'distance_meters')::integer AS distance_meters,
        CASE
          WHEN (x->>'estimated_pickup_eta_seconds') ~ '^[0-9]+$'
               AND (x->>'estimated_pickup_eta_seconds')::integer > 0
            THEN (x->>'estimated_pickup_eta_seconds')::integer
          ELSE NULL
        END AS estimated_pickup_eta_seconds,
        NULLIF(btrim(x->>'estimated_pickup_eta_source'), '') AS estimated_pickup_eta_source,
        (x->>'offer_options')::jsonb AS offer_options,
        (x->>'offer_snapshot')::jsonb AS offer_snapshot,
        NULLIF((x->>'dispatch_wave')::integer, 0) AS dispatch_wave,
        NULLIF((x->>'dispatch_round')::integer, 0) AS dispatch_round,
        NULLIF((x->>'base_commission_percent')::numeric, NULL) AS base_commission_percent,
        NULLIF((x->>'wave_commission_reduction_percent')::numeric, NULL) AS wave_commission_reduction_percent,
        NULLIF((x->>'effective_commission_percent')::numeric, NULL) AS effective_commission_percent,
        NULLIF((x->>'offered_driver_net_pence')::integer, NULL) AS offered_driver_net_pence,
        NULLIF((x->>'broadcast_round')::integer, 0) AS broadcast_round,
        (dp.driver_id IS NOT NULL) AS dp_found,
        dp.last_heartbeat_at AS dp_last_heartbeat_at,
        dp.last_location_at AS dp_last_location_at,
        dp.last_socket_pong_at AS dp_last_socket_pong_at,
        dp.socket_connected AS dp_socket_connected,
        dp.last_realtime_seen_at AS dp_last_realtime_seen_at
      FROM jsonb_array_elements(p_offers) AS x
      LEFT JOIN public.driver_presence dp
        ON dp.driver_id = (x->>'driver_id')::uuid
    LOOP
      IF EXISTS (
        SELECT 1 FROM public.drivers
        WHERE id = r.driver_id
          AND public.driver_eligible_for_new_work_invitation(id)
          AND (current_trip_id IS NULL OR r.is_stacked = true)
      ) THEN
        DECLARE
          v_offer_id uuid;
          v_insert_offer_options jsonb;
          v_insert_offer_snapshot jsonb;
          v_wave integer;
          v_dround integer;
          v_ins_base_pct numeric;
          v_ins_red_pct numeric;
          v_ins_eff_pct numeric;
          v_ins_net_pence integer;
          v_socket_stale boolean;
          v_pre_trace jsonb;
        BEGIN
          v_insert_offer_options := r.offer_options;
          v_insert_offer_snapshot := COALESCE(r.offer_snapshot, '{}'::jsonb) || v_passenger_rating;
          v_wave := COALESCE(r.dispatch_wave, v_default_wave);
          IF v_wave < 1 OR v_wave > 3 THEN
            v_wave := 1;
          END IF;
          v_dround := COALESCE(
            r.dispatch_round,
            (FLOOR((v_new_round - 1)::numeric / 3) + 1)::integer
          );

          IF r.is_stacked THEN
            v_ins_base_pct := r.base_commission_percent;
            v_ins_red_pct := r.wave_commission_reduction_percent;
            v_ins_eff_pct := r.effective_commission_percent;
            v_ins_net_pence := r.offered_driver_net_pence;
            v_insert_offer_options := NULL;
            v_insert_offer_snapshot := (v_insert_offer_snapshot - 'preset_options' - 'presetFareOffers') || jsonb_build_object(
              'preset_options', '[]'::jsonb,
              'presets_enabled', false,
              'countdown_auto_select', false,
              'negotiationAllowed', false,
              'negotiationDisabled', true,
              'negotiationLocked', true
            );
          ELSIF v_wave = v_default_wave THEN
            v_ins_base_pct := v_wave_base_pct;
            v_ins_red_pct := v_wave_reduction_pct;
            v_ins_eff_pct := v_wave_effective_pct;
            v_ins_net_pence := COALESCE(v_wave_net_pence, r.offered_driver_net_pence);

            IF v_presets_enabled THEN
              v_insert_offer_options := COALESCE(
                CASE
                  WHEN v_insert_offer_options IS NOT NULL
                   AND jsonb_typeof(v_insert_offer_options) = 'array'
                   AND COALESCE(jsonb_array_length(v_insert_offer_options), 0) = 3
                  THEN v_insert_offer_options
                  ELSE v_preset_result->'offer_options'
                END,
                v_preset_result->'offer_options'
              );
              v_insert_offer_snapshot := v_insert_offer_snapshot
                || jsonb_build_object(
                  'baseFarePence', v_base_pence,
                  'preset_options', v_annotated_preset_options,
                  'presets_enabled', true,
                  'countdown_auto_select', false,
                  'countdown_seconds', v_countdown,
                  'presetCountdownSeconds', v_countdown,
                  'negotiationAllowed', true
                )
                || v_wave_net_fields
                || v_wave_airport_fields;
            ELSIF COALESCE(v_base_pence, 0) > 0 THEN
              v_insert_offer_options := NULL;
              v_insert_offer_snapshot := (v_insert_offer_snapshot - 'preset_options' - 'presetFareOffers')
                || jsonb_build_object(
                  'baseFarePence', v_base_pence,
                  'preset_options', '[]'::jsonb,
                  'presets_enabled', false,
                  'countdown_auto_select', false,
                  'preset_disabled_reason', v_disabled_reason
                )
                || v_wave_net_fields
                || v_wave_airport_fields;
            END IF;
          ELSE
            v_ins_base_pct := r.base_commission_percent;
            v_ins_red_pct := r.wave_commission_reduction_percent;
            v_ins_eff_pct := r.effective_commission_percent;
            v_ins_net_pence := r.offered_driver_net_pence;
          END IF;

          IF v_ins_red_pct IS NOT NULL THEN
            v_max_reduction := GREATEST(v_max_reduction, v_ins_red_pct);
          ELSIF r.wave_commission_reduction_percent IS NOT NULL THEN
            v_max_reduction := GREATEST(v_max_reduction, r.wave_commission_reduction_percent);
          END IF;

          v_socket_stale := (NOT r.dp_found)
            OR r.dp_last_socket_pong_at IS NULL
            OR r.dp_last_socket_pong_at < (v_now - INTERVAL '30 seconds');

          v_pre_trace := jsonb_strip_nulls(jsonb_build_object(
            'booking_id', p_trip_id::text,
            'driver_id', r.driver_id::text,
            'offered_at', v_now,
            'realtime_fanout_at', v_now,
            'driver_last_heartbeat_at', CASE WHEN r.dp_found THEN r.dp_last_heartbeat_at ELSE NULL END,
            'driver_last_location_at', CASE WHEN r.dp_found THEN r.dp_last_location_at ELSE NULL END,
            'driver_last_socket_pong_at', CASE WHEN r.dp_found THEN r.dp_last_socket_pong_at ELSE NULL END,
            'socket_connected_flag', CASE WHEN r.dp_found THEN r.dp_socket_connected ELSE NULL END,
            'socket_layer_stale_by_pong_rule', v_socket_stale,
            'last_realtime_seen_at', CASE WHEN r.dp_found THEN r.dp_last_realtime_seen_at ELSE NULL END,
            'trace_version', 1
          ));

          INSERT INTO public.ride_offers (
            trip_id,
            driver_id,
            is_stacked,
            expires_at,
            broadcast_round,
            dispatch_wave,
            dispatch_round,
            base_commission_percent,
            wave_commission_reduction_percent,
            effective_commission_percent,
            offered_driver_net_pence,
            status,
            distance_meters,
            estimated_pickup_eta_seconds,
            estimated_pickup_eta_source,
            offer_options,
            offer_snapshot,
            delivery_trace,
            created_at,
            updated_at
          ) VALUES (
            p_trip_id,
            r.driver_id,
            r.is_stacked,
            r.expires_at,
            COALESCE(r.broadcast_round, v_new_round),
            v_wave,
            v_dround,
            v_ins_base_pct,
            v_ins_red_pct,
            v_ins_eff_pct,
            v_ins_net_pence,
            'pending',
            r.distance_meters,
            r.estimated_pickup_eta_seconds,
            CASE WHEN r.estimated_pickup_eta_seconds IS NOT NULL THEN r.estimated_pickup_eta_source ELSE NULL END,
            v_insert_offer_options,
            v_insert_offer_snapshot,
            v_pre_trace,
            v_now,
            v_now
          )
          RETURNING id INTO v_offer_id;

          INSERT INTO public.dispatch_jobs (
            offer_id,
            driver_id,
            trip_id,
            status,
            run_at,
            payload
          ) VALUES (
            v_offer_id,
            r.driver_id,
            p_trip_id,
            'pending',
            v_now + interval '4 seconds',
            jsonb_build_object('reminder_index', 1, 'platform_type', 'combined')
          );

          v_inserted_offers := v_inserted_offers || jsonb_build_object(
            'offer_id', v_offer_id,
            'driver_id', r.driver_id,
            'baseFarePence', COALESCE((v_insert_offer_snapshot->>'baseFarePence')::integer, null),
            'presets_enabled', COALESCE((v_insert_offer_snapshot->>'presets_enabled')::boolean, false),
            'effective_commission_percent', v_ins_eff_pct,
            'offered_driver_net_pence', v_ins_net_pence
          );
        END;
      END IF;
    END LOOP;

    PERFORM set_config('onecab.dispatch_wave_precomputed_trip', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('onecab.dispatch_wave_precomputed_trip', '', true);
    RAISE;
  END;

  UPDATE public.trips
  SET
    max_wave_commission_reduction_percent = GREATEST(
      COALESCE(max_wave_commission_reduction_percent, 0),
      v_max_reduction
    ),
    updated_at = v_now
  WHERE id = p_trip_id;

  RETURN jsonb_build_object(
    'success', true,
    'new_version', v_new_version,
    'new_round', v_new_round,
    'inserted_offers', v_inserted_offers,
    'base_pence', v_base_pence,
    'presets_enabled', v_presets_enabled,
    'preset_reason', CASE WHEN v_presets_enabled THEN null ELSE v_disabled_reason END
  );
END;
$function$
;
