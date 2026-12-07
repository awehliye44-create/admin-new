-- Ops Phase 1 workflow detectors (20260724120000) call ops_ingest_workflow_event with 17
-- positional arguments; the function has 16 parameters (p_event_type … p_create_alert). The
-- extra NULL shifted p_message/p_metadata/p_create_alert, so every call failed with
-- "function … does not exist" — but only when a detector actually found a row, so the
-- EXCEPTION handler returned count 0 + 'error' and the finding was silently dropped.
-- Observed 2026-12-07 08:3x UTC: ops_detect_dispatch_timeout_exceeded had findings and
-- returned {"dispatch_timeout_exceeded": 0, "error": "function … does not exist"}.
-- Fix: drop the surplus NULL (p_duration_ms … p_session_id are six parameters). No query,
-- threshold or severity changes.

CREATE OR REPLACE FUNCTION public.ops_detect_contradictory_trip_state()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT t.id AS trip_id, t.status, t.dispatch_status, t.driver_id
    FROM public.trips t
    WHERE t.updated_at > now() - interval '24 hours'
      AND (
        (t.status = 'cancelled' AND t.dispatch_status = 'assigned')
        OR (t.status IN ('completed', 'cancelled') AND t.dispatch_status = 'assigned' AND t.driver_id IS NOT NULL)
      )
    LIMIT 30
  LOOP
    PERFORM public.ops_ingest_workflow_event(
      'contradictory_trip_state', 'backend', 'critical',
      rec.trip_id, rec.driver_id, NULL,
      'trip_dispatch_mismatch', NULL, NULL, NULL, NULL, NULL, NULL,
      'status=' || rec.status || ' dispatch_status=' || rec.dispatch_status,
      jsonb_build_object('status', rec.status, 'dispatch_status', rec.dispatch_status),
      true
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('contradictory_trip_state', v_count);
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('contradictory_trip_state', 0, 'error', SQLERRM);
END;
$function$

;
CREATE OR REPLACE FUNCTION public.ops_detect_dispatch_timeout_exceeded()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT t.id AS trip_id, t.status, t.dispatch_status, t.updated_at
    FROM public.trips t
    WHERE t.dispatch_status IN ('expired', 'search_timeout')
      AND t.updated_at > now() - interval '2 hours'
    LIMIT 30
  LOOP
    PERFORM public.ops_ingest_workflow_event(
      'dispatch_timeout_exceeded', 'backend', 'warning',
      rec.trip_id, NULL, NULL,
      rec.dispatch_status, NULL, NULL, NULL, NULL, NULL, NULL,
      'Dispatch search timed out — dispatch_status=' || rec.dispatch_status,
      jsonb_build_object('status', rec.status, 'dispatch_status', rec.dispatch_status),
      true
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('dispatch_timeout_exceeded', v_count);
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('dispatch_timeout_exceeded', 0, 'error', SQLERRM);
END;
$function$

;
CREATE OR REPLACE FUNCTION public.ops_detect_offer_presets_missing()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT ro.id AS offer_id, ro.trip_id, ro.driver_id, ro.created_at
    FROM public.ride_offers ro
    WHERE ro.status = 'pending'
      AND ro.created_at > now() - interval '1 hour'
      AND ro.created_at < now() - interval '30 seconds'
      AND (
        ro.offer_snapshot IS NULL
        OR jsonb_array_length(COALESCE(ro.offer_snapshot->'preset_options', '[]'::jsonb)) < 1
      )
    LIMIT 30
  LOOP
    PERFORM public.ops_ingest_workflow_event(
      'offer_presets_missing', 'backend', 'warning',
      rec.trip_id, rec.driver_id, NULL,
      'presets_missing', NULL, NULL, NULL, NULL, NULL, NULL,
      'Ride offer pending without preset chips in snapshot',
      jsonb_build_object('offer_id', rec.offer_id),
      true
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('offer_presets_missing', v_count);
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('offer_presets_missing', 0, 'error', SQLERRM);
END;
$function$

;
CREATE OR REPLACE FUNCTION public.ops_detect_rematch_assignment_failed()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT b.booking_id AS trip_id, b.driver_id, b.detail, b.created_at
    FROM public.booking_delivery_log b
    WHERE b.phase IN ('reassigned', 'reassigned_auto_dispatch', 'rematch_failed', 'negotiation_rematch_failed')
      AND b.created_at > now() - interval '2 hours'
      AND (b.detail->>'success')::text IS DISTINCT FROM 'true'
    LIMIT 30
  LOOP
    PERFORM public.ops_ingest_workflow_event(
      'rematch_assignment_failed', 'backend', 'warning',
      rec.trip_id, rec.driver_id, NULL,
      'rematch_failed', NULL, NULL, NULL, NULL, NULL, NULL,
      'Rematch/assignment issue on booking delivery log',
      jsonb_build_object('phase_detail', rec.detail, 'logged_at', rec.created_at),
      true
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('rematch_assignment_failed', v_count);
EXCEPTION WHEN OTHERS THEN
  RETURN jsonb_build_object('rematch_assignment_failed', 0, 'error', SQLERRM);
END;
$function$

;
