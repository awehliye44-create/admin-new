-- MK-261205-003 — presentation-relative minimum response for exclusive scheduled JIT.
--
-- On first valid presentation ACK (ack_offer_delivery after client present):
--   if remaining < 30s, extend once to presented_at+30s, capped at armed_at+75s.
-- Never extend from push send alone. Never revive expired / converted bookings.
-- Instant / rematch / stacked waves are unchanged (their own expires_at policy).
--
-- Idempotent via delivery_trace.presentation_window_extended_at + atomic UPDATE
-- predicates (ack_at was null, status pending, exclusive departure-ack held).

CREATE OR REPLACE FUNCTION public.ack_offer_delivery(
  p_offer_id uuid,
  p_method text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid UUID := auth.uid();
  v_driver_id UUID;
  v_trip_id UUID;
  v_now TIMESTAMPTZ := now();
  v_already_acked BOOLEAN;
  v_offer public.ride_offers%ROWTYPE;
  v_trip public.trips%ROWTYPE;
  v_is_departure_ack BOOLEAN := false;
  v_already_extended BOOLEAN := false;
  v_remaining_ms BIGINT;
  v_candidate TIMESTAMPTZ;
  v_hard_cap TIMESTAMPTZ;
  v_extended BOOLEAN := false;
  v_new_expires TIMESTAMPTZ := NULL;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'unauthenticated');
  END IF;

  IF p_method NOT IN ('realtime', 'push', 'poll', 'http') THEN
    RETURN jsonb_build_object('success', false, 'error', 'invalid_method');
  END IF;

  SELECT id INTO v_driver_id FROM public.drivers WHERE user_id = v_uid LIMIT 1;
  IF v_driver_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'not_a_driver');
  END IF;

  SELECT * INTO v_offer
  FROM public.ride_offers
  WHERE id = p_offer_id AND driver_id = v_driver_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'offer_not_found');
  END IF;

  v_trip_id := v_offer.trip_id;
  v_already_acked := (v_offer.ack_at IS NOT NULL);

  -- Stamp presentation ACK (idempotent COALESCEs).
  UPDATE public.ride_offers
  SET
    delivered_at = COALESCE(delivered_at, v_now),
    delivery_method = COALESCE(delivery_method, p_method),
    ack_at = COALESCE(ack_at, v_now),
    delivery_phase = CASE
      WHEN delivery_phase IN ('driver_received', 'driver_viewed', 'driver_accepted') THEN delivery_phase
      ELSE 'driver_received'
    END,
    delivery_trace = COALESCE(delivery_trace, '{}'::jsonb) || jsonb_build_object(
      'booking_received_at', COALESCE(v_offer.ack_at, v_now),
      'booking_received_via', COALESCE(v_offer.delivery_method, p_method)
    ),
    updated_at = v_now
  WHERE id = p_offer_id;

  -- Realtime channel proof only — push ACK must not extend this lease.
  IF p_method = 'realtime' THEN
    UPDATE public.driver_presence
    SET last_realtime_seen_at = v_now, updated_at = v_now
    WHERE driver_id = v_driver_id;
  END IF;

  -- First presentation ACK only: optional exclusive activation window extension.
  IF NOT COALESCE(v_already_acked, FALSE) THEN
    RAISE LOG '[booking_delivery] booking_received booking_id=% offer_id=% driver_id=% method=% first_write=true',
      v_trip_id, p_offer_id, v_driver_id, p_method;

    PERFORM public.record_booking_delivery(
      v_trip_id,
      'booking_received',
      v_driver_id,
      p_offer_id,
      'postgres',
      jsonb_build_object('method', p_method, 'first_write', true)
    );

    v_is_departure_ack := COALESCE(
      (v_offer.offer_snapshot ->> 'departure_acknowledgement')::boolean,
      false
    );
    v_already_extended := (
      (v_offer.delivery_trace ->> 'presentation_window_extended_at') IS NOT NULL
    );

    IF v_is_departure_ack
       AND NOT v_already_extended
       AND v_offer.status = 'pending'
       AND v_offer.expires_at IS NOT NULL
       AND v_offer.expires_at > v_now
    THEN
      SELECT * INTO v_trip
      FROM public.trips
      WHERE id = v_trip_id
      FOR UPDATE;

      IF FOUND
         AND v_trip.completed_at IS NULL
         AND COALESCE(v_trip.scheduled_status, '') = 'awaiting_activation_accept'
         AND COALESCE(v_trip.scheduled_ack_status, '') = 'pending'
         AND v_trip.scheduled_ack_armed_at IS NOT NULL
         AND (
           v_trip.scheduled_ack_driver_id IS NULL
           OR v_trip.scheduled_ack_driver_id = v_driver_id
         )
         AND (
           v_trip.confirmed_driver_id IS NULL
           OR v_trip.confirmed_driver_id = v_driver_id
           OR v_trip.driver_id IS NULL
           OR v_trip.driver_id = v_driver_id
         )
      THEN
        v_remaining_ms := (EXTRACT(EPOCH FROM (v_offer.expires_at - v_now)) * 1000)::BIGINT;
        IF v_remaining_ms < 30000 THEN
          v_candidate := v_now + interval '30 seconds';
          v_hard_cap := v_trip.scheduled_ack_armed_at + interval '75 seconds';
          IF v_candidate > v_hard_cap THEN
            v_candidate := v_hard_cap;
          END IF;
          IF v_candidate > v_offer.expires_at THEN
            UPDATE public.ride_offers
            SET
              expires_at = v_candidate,
              delivery_trace = COALESCE(delivery_trace, '{}'::jsonb) || jsonb_build_object(
                'presentation_window_extended_at', v_now,
                'presentation_window_prev_expires_at', v_offer.expires_at,
                'presentation_window_new_expires_at', v_candidate,
                'presentation_window_remaining_ms_before', v_remaining_ms,
                'presentation_window_policy', 'min_30s_cap_75s_from_arm'
              ),
              updated_at = v_now
            WHERE id = p_offer_id
              AND status = 'pending'
              AND expires_at = v_offer.expires_at
              AND (delivery_trace ->> 'presentation_window_extended_at') IS NULL;

            IF FOUND THEN
              UPDATE public.trips
              SET
                scheduled_ack_deadline_at = v_candidate,
                current_offer_expires_at = v_candidate,
                updated_at = v_now
              WHERE id = v_trip_id
                AND scheduled_status = 'awaiting_activation_accept'
                AND scheduled_ack_status = 'pending'
                AND completed_at IS NULL;

              v_extended := true;
              v_new_expires := v_candidate;

              RAISE LOG '[booking_delivery] presentation_window_extended booking_id=% offer_id=% prev=% new=% remaining_ms_before=%',
                v_trip_id, p_offer_id, v_offer.expires_at, v_candidate, v_remaining_ms;
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
  ELSE
    -- Idempotent re-ACK: surface prior extension if present.
    IF (v_offer.delivery_trace ->> 'presentation_window_new_expires_at') IS NOT NULL THEN
      BEGIN
        v_new_expires := (v_offer.delivery_trace ->> 'presentation_window_new_expires_at')::timestamptz;
        v_extended := true;
      EXCEPTION WHEN others THEN
        v_new_expires := NULL;
        v_extended := false;
      END;
    END IF;
  END IF;

  -- Refresh expires for response after possible extension.
  IF v_new_expires IS NULL THEN
    SELECT expires_at INTO v_new_expires FROM public.ride_offers WHERE id = p_offer_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'offer_id', p_offer_id,
    'method', p_method,
    'first_ack', NOT COALESCE(v_already_acked, false),
    'ack_at', COALESCE(v_offer.ack_at, v_now),
    'expires_at', v_new_expires,
    'presentation_window_extended', v_extended
  );
END;
$function$;

COMMENT ON FUNCTION public.ack_offer_delivery(uuid, text) IS
  'Marks ride offer presentation ACK. Exclusive scheduled departure-ack may extend expires_at once (30s min / 75s arm cap) on first ACK only.';
