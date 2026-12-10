-- P0 permanent correction: scheduled exclusive activation atomic RPC type mismatch
-- and idempotency hardening.
--
-- Root cause (introduced in 20261209170000_arm_scheduled_exclusive_activation_atomic_rpc.sql):
--   public.trips.scheduled_ack_nonce has type `uuid`, while
--   public.arm_scheduled_exclusive_activation declared `p_ack_nonce text DEFAULT NULL`
--   and assigned `scheduled_ack_nonce = p_ack_nonce` without a cast.
--   Every departure-acknowledgement activation failed at runtime with:
--     ERROR 42804: column "scheduled_ack_nonce" is of type uuid but expression is of type text
--
-- Permanent fix:
--   1. Drop the buggy `(..., text)` overload so PostgREST never encounters PGRST203 ambiguity.
--   2. Recreate the single canonical `public.arm_scheduled_exclusive_activation` with
--      `p_ack_nonce uuid DEFAULT NULL` matching `public.trips.scheduled_ack_nonce` (`uuid`).
--   3. Enforce confirmed-driver ownership (`confirmed_driver_id = p_driver_id`) and
--      idempotent `already_armed` protection under the `FOR UPDATE` row lock so concurrent
--      or duplicate cron invocations never create duplicate activation offers or notifications.
--   4. Keep `offer_snapshot.ack_deadline_at` and `offer_snapshot.ack_nonce` aligned to the
--      single authoritative Postgres `clock_timestamp()` and resolved UUID nonce.

DROP FUNCTION IF EXISTS public.arm_scheduled_exclusive_activation(
  uuid,
  uuid,
  integer,
  integer,
  boolean,
  jsonb,
  boolean,
  text
);

CREATE OR REPLACE FUNCTION public.arm_scheduled_exclusive_activation(
  p_trip_id uuid,
  p_driver_id uuid,
  p_countdown_seconds integer,
  p_offered_driver_net_pence integer,
  p_is_stacked boolean,
  p_offer_snapshot jsonb,
  p_departure_ack boolean DEFAULT true,
  p_ack_nonce uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_trip record;
  v_existing_offer record;
  v_now timestamptz;
  v_expires_at timestamptz;
  v_now_iso text;
  v_expires_iso text;
  v_countdown integer;
  v_ack_nonce uuid;
  v_snapshot jsonb;
  v_offer_id uuid;
BEGIN
  -- 1) Lock the trip row and verify CAS invariants BEFORE any offer exists.
  SELECT
    id,
    status,
    scheduled_status,
    driver_id,
    confirmed_driver_id,
    completed_at,
    scheduled_ack_status,
    scheduled_ack_deadline_at,
    scheduled_ack_nonce
  INTO v_trip
  FROM public.trips
  WHERE id = p_trip_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('armed', false, 'reason', 'trip_not_found');
  END IF;

  IF v_trip.completed_at IS NOT NULL
     OR v_trip.driver_id IS NOT NULL
     OR v_trip.status IN (
       'cancelled', 'cancelled_by_passenger', 'cancelled_by_driver', 'cancelled_by_admin',
       'completed', 'expired', 'no_driver_found', 'driver_assigned', 'accepted',
       'arrived', 'in_progress', 'passenger_picked_up'
     )
  THEN
    RETURN jsonb_build_object(
      'armed', false,
      'reason', 'cas_not_matched',
      'trip_status', v_trip.status,
      'scheduled_status', v_trip.scheduled_status
    );
  END IF;

  IF v_trip.confirmed_driver_id IS DISTINCT FROM p_driver_id THEN
    RETURN jsonb_build_object(
      'armed', false,
      'reason', 'confirmed_driver_mismatch',
      'trip_status', v_trip.status,
      'scheduled_status', v_trip.scheduled_status
    );
  END IF;

  -- Idempotent guard: duplicate / concurrent cron invocations must never arm twice
  -- or insert a duplicate ride_offers row.
  IF v_trip.scheduled_status = 'awaiting_activation_accept' THEN
    SELECT id, expires_at
    INTO v_existing_offer
    FROM public.ride_offers
    WHERE trip_id = p_trip_id
      AND driver_id = p_driver_id
      AND status IN ('pending', 'offered')
    ORDER BY created_at DESC
    LIMIT 1;

    RETURN jsonb_build_object(
      'armed', false,
      'reason', 'already_armed',
      'offer_id', v_existing_offer.id,
      'expires_at', CASE
        WHEN v_existing_offer.expires_at IS NOT NULL
          THEN to_char(v_existing_offer.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        WHEN v_trip.scheduled_ack_deadline_at IS NOT NULL
          THEN to_char(v_trip.scheduled_ack_deadline_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL
      END,
      'ack_nonce', v_trip.scheduled_ack_nonce,
      'trip_status', v_trip.status,
      'scheduled_status', v_trip.scheduled_status
    );
  END IF;

  IF v_trip.scheduled_status NOT IN ('scheduled', 'driver_assigned', 'scheduled_committed') THEN
    RETURN jsonb_build_object(
      'armed', false,
      'reason', 'cas_not_matched',
      'trip_status', v_trip.status,
      'scheduled_status', v_trip.scheduled_status
    );
  END IF;

  -- Defense in depth: if an unexpired exclusive offer already exists for this driver,
  -- do not create a duplicate row.
  SELECT id, expires_at
  INTO v_existing_offer
  FROM public.ride_offers
  WHERE trip_id = p_trip_id
    AND driver_id = p_driver_id
    AND status IN ('pending', 'offered')
    AND expires_at > clock_timestamp()
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'armed', false,
      'reason', 'already_armed',
      'offer_id', v_existing_offer.id,
      'expires_at', to_char(v_existing_offer.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'ack_nonce', v_trip.scheduled_ack_nonce,
      'trip_status', v_trip.status,
      'scheduled_status', v_trip.scheduled_status
    );
  END IF;

  -- 2) Authoritative single DB timestamp and UUID nonce for trips + ride_offers.
  v_countdown := GREATEST(15, LEAST(300, COALESCE(p_countdown_seconds, 45)));
  v_now := clock_timestamp();
  v_expires_at := v_now + make_interval(secs => v_countdown);
  v_now_iso := to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_expires_iso := to_char(v_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_ack_nonce := CASE
    WHEN COALESCE(p_departure_ack, true) THEN COALESCE(p_ack_nonce, gen_random_uuid())
    ELSE NULL
  END;

  v_snapshot := jsonb_set(
    COALESCE(p_offer_snapshot, '{}'::jsonb),
    '{expires_at}',
    to_jsonb(v_expires_iso),
    true
  );
  IF COALESCE(p_departure_ack, true) THEN
    v_snapshot := jsonb_set(v_snapshot, '{ack_deadline_at}', to_jsonb(v_expires_iso), true);
    v_snapshot := jsonb_set(v_snapshot, '{ack_nonce}', to_jsonb(v_ack_nonce::text), true);
  END IF;

  -- 3) Arm trips FIRST so AFTER INSERT triggers / Realtime subscribers on ride_offers
  --    immediately observe awaiting_activation_accept and the exact deadline + nonce.
  IF COALESCE(p_departure_ack, true) THEN
    UPDATE public.trips
    SET scheduled_status = 'awaiting_activation_accept',
        scheduled_activation_started_at = v_now,
        scheduled_ack_status = 'pending',
        scheduled_ack_started_at = v_now,
        scheduled_ack_deadline_at = v_expires_at,
        scheduled_ack_driver_id = p_driver_id,
        scheduled_ack_nonce = v_ack_nonce,
        scheduled_ack_resolved_at = NULL,
        scheduled_ack_resolution_reason = NULL,
        updated_at = v_now
    WHERE id = p_trip_id;
  ELSE
    UPDATE public.trips
    SET scheduled_status = 'awaiting_activation_accept',
        scheduled_activation_started_at = v_now,
        updated_at = v_now
    WHERE id = p_trip_id;
  END IF;

  -- 4) Insert the exclusive ride_offers row using the EXACT same v_now and v_expires_at.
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
  )
  VALUES (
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
    'ack_nonce', v_ack_nonce,
    'created_at', v_now_iso,
    'offered_at', v_now_iso,
    'expires_at', v_expires_iso,
    'countdown_seconds', v_countdown
  );
END;
$$;

REVOKE ALL ON FUNCTION public.arm_scheduled_exclusive_activation(
  uuid, uuid, integer, integer, boolean, jsonb, boolean, uuid
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.arm_scheduled_exclusive_activation(
  uuid, uuid, integer, integer, boolean, jsonb, boolean, uuid
) TO service_role;

COMMENT ON FUNCTION public.arm_scheduled_exclusive_activation(
  uuid, uuid, integer, integer, boolean, jsonb, boolean, uuid
) IS
  'Atomically locks trips FOR UPDATE, enforces confirmed_driver_id + idempotent already_armed guard, stamps one Postgres clock_timestamp() and uuid scheduled_ack_nonce, arms awaiting_activation_accept, and inserts the exclusive ride_offers row inside one transaction.';
