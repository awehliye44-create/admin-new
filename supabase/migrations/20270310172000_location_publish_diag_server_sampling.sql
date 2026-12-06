-- P0 ecosystem reliability / resource efficiency (2026-12-06), §6 backend:
-- bounded, error-triggered location-publish diagnostics.
--
-- Production evidence: driver_location_publish_diagnostics 816k rows / 72 h
-- (486 MB); 24 h breakdown 2026-12-06: rpc/accepted NO_ACTIVE_TRIP 96.6k,
-- driver_client BG_TASK_GPS_RECEIVED 69.7k, BG_PUBLISH_ATTEMPTED 69.4k,
-- BG_RPC_PRESENCE_OK 62.0k, FG_SAMPLE_OK 21.5k — i.e. > 95 % of rows describe a
-- HEALTHY publish. Every accepted sample also wrote one 'rpc' row from inside
-- submit_driver_location_sample. Problem classes (rejected / failed / stale /
-- out-of-order / mismatch) were ~3 % and are the rows that matter.
--
-- Correction (server side, so pre-OTA Driver clients are bounded too):
--   • Problem rows are ALWAYS stored (publish_result rejected/failed, an rpc
--     error code, or a problem-class reason code — same class list as the
--     Driver client's isLocationDiagProblemReason).
--   • Rows the client already sampled (metadata.client_sampled = true, Driver
--     OTA 2026-12-06) or that carry suppressed_repeats are stored as sent.
--   • Every other (healthy / observational) row from origin 'rpc' or
--     'driver_client' is kept 1-in-20 by location_sequence (deterministic, so
--     the kept rpc + client rows describe the SAME sample), falling back to a
--     5 % random sample when no sequence is present.
--   • customer_client rows are unchanged (Customer app is out of scope).
--   • Still observational-only: any failure is logged and returns NULL.
--
-- Body otherwise = production definition captured 2026-12-06.
-- Rollback: supabase/migrations/rollback/rollback_20270310172000_location_publish_diag_server_sampling.sql

BEGIN;

CREATE OR REPLACE FUNCTION public.record_driver_location_publish_diag(p_origin text, p_reason_code text, p_driver_id uuid DEFAULT NULL::uuid, p_trip_id uuid DEFAULT NULL::uuid, p_app_state text DEFAULT NULL::text, p_source text DEFAULT NULL::text, p_gps_recorded_at timestamp with time zone DEFAULT NULL::timestamp with time zone, p_location_sequence bigint DEFAULT NULL::bigint, p_online_intent boolean DEFAULT NULL::boolean, p_background_task_delivery boolean DEFAULT NULL::boolean, p_publish_attempted boolean DEFAULT NULL::boolean, p_publish_result text DEFAULT NULL::text, p_presence_updated boolean DEFAULT NULL::boolean, p_trip_mirror_attempted boolean DEFAULT NULL::boolean, p_trip_mirrored boolean DEFAULT NULL::boolean, p_trip_id_source text DEFAULT NULL::text, p_active_trip_latch_present boolean DEFAULT NULL::boolean, p_rpc_error_code text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_id uuid;
  v_driver_id uuid := p_driver_id;
  v_origin text := lower(trim(COALESCE(p_origin, '')));
  v_reason text := upper(trim(COALESCE(p_reason_code, '')));
  v_result text := lower(trim(COALESCE(p_publish_result, '')));
  v_problem boolean;
  v_client_sampled boolean;
BEGIN
  IF v_origin NOT IN ('rpc', 'driver_client', 'customer_client') THEN
    RAISE EXCEPTION 'invalid_origin';
  END IF;
  IF v_reason = '' THEN
    RAISE EXCEPTION 'reason_code required';
  END IF;

  -- ── Volume policy (P0 2026-12-06 §6) ─────────────────────────────────────
  -- Problem classes always kept; healthy / observational Driver rows sampled.
  v_problem :=
    v_result IN ('rejected', 'failed')
    OR NULLIF(trim(COALESCE(p_rpc_error_code, '')), '') IS NOT NULL
    OR v_reason ~ '(FAILED|EXCEPTION|REJECTED|SKIPPED|MISMATCH|REQUIRED|NO_ONLINE_TARGET|STALE|OUT_OF_ORDER|ERROR|EMPTY|QUEUED)';
  v_client_sampled :=
    COALESCE(p_metadata, '{}'::jsonb) ? 'client_sampled'
    OR COALESCE(p_metadata, '{}'::jsonb) ? 'suppressed_repeats';

  IF v_origin IN ('rpc', 'driver_client')
     AND NOT v_problem
     AND NOT v_client_sampled
     AND NOT COALESCE(p_location_sequence % 20 = 0, random() < 0.05)
  THEN
    RETURN NULL;
  END IF;

  -- Authenticated drivers may only write as themselves.
  IF auth.uid() IS NOT NULL THEN
    IF v_origin = 'customer_client' THEN
      IF p_trip_id IS NULL THEN
        RAISE EXCEPTION 'trip_id required';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM public.trips t
        JOIN public.customers c ON c.id = t.passenger_id
        WHERE t.id = p_trip_id AND c.user_id = auth.uid()
      ) THEN
        RAISE EXCEPTION 'TRIP_ACCESS_DENIED' USING ERRCODE = 'P0001';
      END IF;
      -- Riders may only attribute rows to their own trip's driver.
      SELECT CASE
               WHEN p_driver_id IS NOT NULL AND p_driver_id IN (t.driver_id, t.confirmed_driver_id) THEN p_driver_id
               ELSE COALESCE(t.driver_id, t.confirmed_driver_id)
             END
        INTO v_driver_id
      FROM public.trips t WHERE t.id = p_trip_id;
      IF p_driver_id IS NOT NULL AND p_driver_id IS DISTINCT FROM v_driver_id THEN
        p_metadata := COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('claimed_driver_id', p_driver_id);
      END IF;
    ELSIF v_origin = 'driver_client' THEN
      v_driver_id := public.current_driver_id();
      IF v_driver_id IS NULL THEN
        RAISE EXCEPTION 'driver_id required';
      END IF;
      IF p_driver_id IS NOT NULL AND p_driver_id IS DISTINCT FROM v_driver_id THEN
        RAISE EXCEPTION 'DRIVER_ID_MISMATCH' USING ERRCODE = 'P0001';
      END IF;
    ELSIF v_origin = 'rpc' THEN
      -- Signed-in callers may only attribute rows to themselves.
      v_driver_id := public.current_driver_id();
      IF p_driver_id IS NOT NULL AND p_driver_id IS DISTINCT FROM v_driver_id THEN
        p_metadata := COALESCE(p_metadata, '{}'::jsonb) || jsonb_build_object('claimed_driver_id', p_driver_id);
      END IF;
    END IF;
    -- origin=rpc without a signed-in caller = backend (service role)
  END IF;

  INSERT INTO public.driver_location_publish_diagnostics (
    origin,
    driver_id,
    trip_id,
    app_state,
    source,
    gps_recorded_at,
    location_sequence,
    online_intent,
    background_task_delivery,
    publish_attempted,
    publish_result,
    presence_updated,
    trip_mirror_attempted,
    trip_mirrored,
    reason_code,
    trip_id_source,
    active_trip_latch_present,
    rpc_error_code,
    metadata
  ) VALUES (
    v_origin,
    v_driver_id,
    p_trip_id,
    NULLIF(trim(COALESCE(p_app_state, '')), ''),
    NULLIF(trim(COALESCE(p_source, '')), ''),
    p_gps_recorded_at,
    p_location_sequence,
    p_online_intent,
    p_background_task_delivery,
    p_publish_attempted,
    NULLIF(trim(COALESCE(p_publish_result, '')), ''),
    p_presence_updated,
    p_trip_mirror_attempted,
    p_trip_mirrored,
    v_reason,
    NULLIF(trim(COALESCE(p_trip_id_source, '')), ''),
    p_active_trip_latch_present,
    NULLIF(trim(COALESCE(p_rpc_error_code, '')), ''),
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING id INTO v_id;

  RETURN v_id;
EXCEPTION
  WHEN OTHERS THEN
    -- Observational only — never break publish/tracking callers.
    RAISE LOG 'record_driver_location_publish_diag failed: %', SQLERRM;
    RETURN NULL;
END;
$function$;

COMMIT;
