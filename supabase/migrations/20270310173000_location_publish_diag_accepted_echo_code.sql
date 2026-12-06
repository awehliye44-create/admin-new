-- P0 §6 follow-up (2026-12-06, post-apply observation of 20270310172000):
-- pre-OTA Driver clients echo the backend reason code of an ACCEPTED publish
-- into p_rpc_error_code (driverPresenceAdapter: rpcErrorCode = reasonCode, e.g.
-- 'NO_ACTIVE_TRIP' on every healthy BG_RPC_PRESENCE_OK row). 20270310172000
-- treated any non-empty rpc_error_code as a problem, so ~60–75 healthy
-- driver_client rows/min (3 online drivers) kept bypassing the 1-in-20 sample
-- while rpc-origin rows were correctly thinned (43/min → 2–5/min).
--
-- Correction: an rpc_error_code counts as a problem only when the publish was
-- NOT accepted. Rejected / failed results, problem-class reason codes,
-- client_sampled / suppressed_repeats rows and customer_client rows are
-- unchanged.
--
-- Body otherwise = 20270310172000.
-- Rollback: supabase/migrations/rollback/rollback_20270310173000_location_publish_diag_accepted_echo_code.sql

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

  -- ── Volume policy (P0 2026-12-06 §6; echo-code fix 20270310173000) ─────────────────────────────────────
  -- Problem classes always kept; healthy / observational Driver rows sampled.
  v_problem :=
    v_result IN ('rejected', 'failed')
    OR (v_result <> 'accepted' AND NULLIF(trim(COALESCE(p_rpc_error_code, '')), '') IS NOT NULL)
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
