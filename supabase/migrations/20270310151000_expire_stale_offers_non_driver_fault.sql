-- MK-261205-003: expire_stale_offers skips exclusive holds; unacked = non_driver_fault.

CREATE OR REPLACE FUNCTION public.expire_stale_offers()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_now timestamptz := now();
  v_expired_count int := 0;
  v_trip_id uuid;
  v_driver_id uuid;
  v_ready_trip_ids uuid[] := ARRAY[]::uuid[];
  v_pending_count int;
  v_trip_round int;
BEGIN
  CREATE TEMP TABLE _expired_this_run (
    trip_id uuid NOT NULL,
    driver_id uuid
  ) ON COMMIT DROP;

  WITH expired_rows AS (
    UPDATE public.ride_offers ro
    SET
      status = 'expired',
      -- Unacked expiry is a delivery/presentation miss — never stamp responded_at
      -- (cooldown is declined-only; acceptance metrics exclude non_driver_fault).
      responded_at = CASE
        WHEN ro.ack_at IS NULL AND ro.delivered_at IS NULL THEN NULL
        ELSE COALESCE(ro.responded_at, v_now)
      END,
      delivery_trace = CASE
        WHEN ro.ack_at IS NULL AND ro.delivered_at IS NULL THEN
          COALESCE(ro.delivery_trace, '{}'::jsonb) || jsonb_build_object(
            'non_driver_fault', true,
            'reassigned_reason', 'booking_received_miss',
            'responded_at_suppressed', true,
            'expired_via', 'expire_stale_offers'
          )
        ELSE ro.delivery_trace
      END,
      updated_at = v_now
    WHERE ro.status = 'pending'
      AND ro.negotiation_status IS NULL
      AND ro.expires_at IS NOT NULL
      AND ro.expires_at < v_now
      -- Exclusive scheduled activation is owned by exclusive rescue / STEP 1a —
      -- never expire here while the booking is still held (MK-261205-003).
      AND NOT COALESCE((ro.offer_snapshot->>'departure_acknowledgement')::boolean, false)
      AND NOT EXISTS (
        SELECT 1
        FROM public.trips t
        WHERE t.id = ro.trip_id
          AND COALESCE(t.scheduled_status, '') = 'awaiting_activation_accept'
      )
    RETURNING ro.trip_id, ro.driver_id, ro.broadcast_round
  )
  INSERT INTO _expired_this_run (trip_id, driver_id)
  SELECT trip_id, driver_id FROM expired_rows;

  SELECT count(*)::int INTO v_expired_count FROM _expired_this_run;

  FOR v_trip_id, v_driver_id IN
    SELECT e.trip_id, e.driver_id FROM _expired_this_run e
  LOOP
    PERFORM public.log_dispatch_event(
      v_trip_id,
      'offer_expired',
      (SELECT t.current_broadcast_round FROM public.trips t WHERE t.id = v_trip_id),
      v_driver_id,
      jsonb_build_object('source', 'expire_stale_offers', 'passive_timeout', true)
    );
  END LOOP;

  FOR v_trip_id IN SELECT DISTINCT trip_id FROM _expired_this_run
  LOOP
    -- Advance wave state only; do NOT pass driver_id (no permanent exclusion on passive expiry).
    PERFORM public.maybe_advance_dispatch_after_offer_resolution(v_trip_id, NULL);

    SELECT count(*)::int INTO v_pending_count
    FROM public.ride_offers ro
    WHERE ro.trip_id = v_trip_id
      AND ro.status IN ('pending', 'countered')
      AND (
        ro.negotiation_status IN ('waiting_customer', 'waiting_driver', 'waiting_driver_final')
        OR ro.expires_at IS NULL
        OR ro.expires_at > v_now
      );

    IF v_pending_count = 0 THEN
      IF NOT EXISTS (
        SELECT 1
        FROM public.trips t
        WHERE t.id = v_trip_id
          AND (
            t.dispatch_status = 'paused'
            OR COALESCE(t.broadcast_enabled, true) = false
            OR t.negotiation_status = 'active'
            OR t.driver_id IS NOT NULL
            OR t.confirmed_driver_id IS NOT NULL
          )
      ) THEN
        SELECT COALESCE(t.current_broadcast_round, 0) INTO v_trip_round
        FROM public.trips t
        WHERE t.id = v_trip_id;

        PERFORM public.log_dispatch_event(
          v_trip_id,
          'current_wave_resolved',
          v_trip_round,
          NULL,
          jsonb_build_object(
            'source', 'expire_stale_offers',
            'pending_offers', 0,
            'next_wave_via', 'expire_offers_edge'
          )
        );

        v_ready_trip_ids := array_append(v_ready_trip_ids, v_trip_id);
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'expired_count', v_expired_count,
    'trips_needing_rebroadcast', to_jsonb(COALESCE(v_ready_trip_ids, ARRAY[]::uuid[]))
  );
END;
$function$;

COMMENT ON FUNCTION public.expire_stale_offers() IS
  'Expire pending offers past expires_at. Skips exclusive scheduled activation. Unacked expiry is non_driver_fault without responded_at.';
