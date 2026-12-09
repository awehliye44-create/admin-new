-- B-JIT-01 Atomic DB-Side Exclusive Scheduled Activation RPC
--
-- Eliminates the two-step/three-step race in scheduled-dispatch v687:
--   1) Locks and validates the trips CAS predicates FIRST (FOR UPDATE) so a
--      failed CAS NEVER inserts a phantom ride_offers row or fires
--      tr_send_push_on_ride_offer_insert / Realtime INSERT.
--   2) Stamps ONE single authoritative Postgres timestamp (v_now = clock_timestamp())
--      for ride_offers.created_at, ride_offers.offered_at,
--      ride_offers.expires_at (exact v_now + p_countdown_seconds),
--      offer_snapshot.expires_at, and trips.scheduled_ack_armed_at /
--      trips.scheduled_ack_deadline_at.
--   3) Updates trips AND inserts ride_offers in ONE atomic transaction so
--      Realtime subscribers, expire-offers sweeps, push triggers, and the
--      Driver client observe zero timestamp skew and zero partial state.
--
-- Preserves:
--   - Exact 45-second approved initial countdown (caller supplies p_countdown_seconds).
--   - Existing presentation-window extension in ack_offer_delivery (30s min / 75s cap).
--   - Instant offer TTL, driver eligibility, exclusion, conversion, and dispatch policies.

CREATE OR REPLACE FUNCTION public.arm_scheduled_exclusive_activation(
  p_trip_id uuid,
  p_driver_id uuid,
  p_countdown_seconds integer,
  p_offered_driver_net_pence integer,
  p_is_stacked boolean,
  p_offer_snapshot jsonb,
  p_departure_ack boolean DEFAULT true,
  p_ack_nonce text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_trip record;
  v_now timestamptz;
  v_expires_at timestamptz;
  v_expires_iso text;
  v_now_iso text;
  v_snapshot jsonb;
  v_offer_id uuid;
  v_countdown integer := GREATEST(1, COALESCE(p_countdown_seconds, 45));
BEGIN
  -- 1) Lock and validate trips CAS BEFORE any ride_offers insert.
  SELECT id, status, scheduled_status, driver_id, completed_at
  INTO v_trip
  FROM public.trips
  WHERE id = p_trip_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'armed', false,
      'reason', 'trip_not_found'
    );
  END IF;

  IF v_trip.completed_at IS NOT NULL
     OR v_trip.driver_id IS NOT NULL
     OR COALESCE(v_trip.status, '') IN (
       'completed', 'cancelled', 'customer_cancelled',
       'driver_cancelled', 'no_show', 'expired', 'failed'
     )
     OR COALESCE(v_trip.scheduled_status, '') NOT IN (
       'scheduled', 'driver_assigned', 'scheduled_committed'
     ) THEN
    RETURN jsonb_build_object(
      'armed', false,
      'reason', 'cas_not_matched',
      'trip_status', v_trip.status,
      'scheduled_status', v_trip.scheduled_status
    );
  END IF;

  -- 2) Authoritative single DB timestamp for offer creation, expiry, snapshot, and armPatch.
  v_now := clock_timestamp();
  v_expires_at := v_now + make_interval(secs => v_countdown);
  v_now_iso := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_expires_iso := to_char(v_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

  v_snapshot := jsonb_set(
    COALESCE(p_offer_snapshot, '{}'::jsonb),
    '{expires_at}',
    to_jsonb(v_expires_iso),
    true
  );

  -- 3) Arm trips row FIRST inside the same transaction so any AFTER INSERT
  --    trigger or Realtime subscriber immediately observes armed state.
  IF p_departure_ack THEN
    UPDATE public.trips
    SET scheduled_status = 'awaiting_activation_accept',
        scheduled_ack_status = 'pending',
        scheduled_ack_deadline_at = v_expires_at,
        scheduled_ack_armed_at = v_now,
        scheduled_ack_driver_id = p_driver_id,
        scheduled_ack_nonce = p_ack_nonce,
        scheduled_ack_acknowledged_at = NULL,
        scheduled_ack_resolved_at = NULL,
        scheduled_ack_resolution_reason = NULL,
        updated_at = v_now
    WHERE id = p_trip_id;
  ELSE
    UPDATE public.trips
    SET scheduled_status = 'awaiting_activation_accept',
        updated_at = v_now
    WHERE id = p_trip_id;
  END IF;

  -- 4) Insert exclusive ride_offers row with identical authoritative timestamps.
  INSERT INTO public.ride_offers (
    trip_id,
    driver_id,
    status,
    created_at,
    offered_at,
    expires_at,
    offered_driver_net_pence,
    is_urgent_dispatch,
    is_stacked,
    offer_snapshot
  ) VALUES (
    p_trip_id,
    p_driver_id,
    'pending',
    v_now,
    v_now,
    v_expires_at,
    p_offered_driver_net_pence,
    false,
    COALESCE(p_is_stacked, false),
    v_snapshot
  )
  RETURNING id INTO v_offer_id;

  RETURN jsonb_build_object(
    'armed', true,
    'offer_id', v_offer_id,
    'created_at', v_now_iso,
    'offered_at', v_now_iso,
    'expires_at', v_expires_iso,
    'countdown_seconds', v_countdown
  );
END;
$$;

REVOKE ALL ON FUNCTION public.arm_scheduled_exclusive_activation(
  uuid, uuid, integer, integer, boolean, jsonb, boolean, text
) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.arm_scheduled_exclusive_activation(
  uuid, uuid, integer, integer, boolean, jsonb, boolean, text
) FROM anon;
REVOKE ALL ON FUNCTION public.arm_scheduled_exclusive_activation(
  uuid, uuid, integer, integer, boolean, jsonb, boolean, text
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.arm_scheduled_exclusive_activation(
  uuid, uuid, integer, integer, boolean, jsonb, boolean, text
) TO service_role;
