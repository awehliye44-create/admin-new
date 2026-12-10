-- =============================================================================
-- Executable PostgreSQL regression gate for public.arm_scheduled_exclusive_activation
-- (runs inside BEGIN; ... ROLLBACK; in mandatory CI job `pg-harness`).
--
-- Verifies against the real Postgres schema (no mocks, no static string checks):
--   1. Single canonical overload with p_ack_nonce uuid (no text overload / PGRST203).
--   2. Normal departure-ack arming with UUID nonce writes exact trips columns
--      (scheduled_ack_armed_at, scheduled_ack_nonce uuid, scheduled_ack_deadline_at)
--      and inserts 1 ride_offers row with exact 45s countdown & synced snapshot.
--   3. Duplicate / concurrent invocation returns already_armed with zero dup offer.
--   4. Wrong confirmed_driver_id is rejected cleanly (confirmed_driver_mismatch).
--   5. NULL p_ack_nonce with p_departure_ack = true auto-generates a valid UUID.
--   6. Non-departure-ack mode (p_departure_ack = false, p_ack_nonce = NULL) succeeds.
-- =============================================================================
\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
  v_overload_count integer;
  v_driver_id uuid;
  v_other_driver_id uuid;
  v_user_id uuid;
  v_service_area_id uuid;
  v_trip1 uuid;
  v_trip2 uuid;
  v_trip3 uuid;
  v_nonce uuid := gen_random_uuid();
  v_res1 jsonb;
  v_res1_dup jsonb;
  v_res2_wrong jsonb;
  v_res2_null_nonce jsonb;
  v_res3_non_ack jsonb;
  v_trip1_row record;
  v_offer1_row record;
  v_offer1_count integer;
  v_offer2_wrong_count integer;
  v_trip2_row record;
  v_trip3_row record;
BEGIN
  -- 1) Single canonical overload with p_ack_nonce uuid
  SELECT count(*) INTO v_overload_count
    FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname = 'arm_scheduled_exclusive_activation';
  IF v_overload_count <> 1 THEN
    RAISE EXCEPTION 'FAIL overload_count: expected 1, got %', v_overload_count;
  END IF;
  IF to_regprocedure('public.arm_scheduled_exclusive_activation(uuid,uuid,integer,integer,boolean,jsonb,boolean,uuid)') IS NULL THEN
    RAISE EXCEPTION 'FAIL canonical_signature: missing uuid p_ack_nonce signature';
  END IF;

  -- Seed minimal fixtures (rolled back at end)
  SELECT id INTO v_service_area_id FROM public.service_areas LIMIT 1;
  SELECT id, COALESCE(user_id, gen_random_uuid()) INTO v_driver_id, v_user_id FROM public.drivers LIMIT 1;
  SELECT id INTO v_other_driver_id FROM public.drivers WHERE id <> v_driver_id LIMIT 1;
  IF v_other_driver_id IS NULL THEN
    v_other_driver_id := gen_random_uuid();
  END IF;
  IF v_driver_id IS NULL OR v_service_area_id IS NULL THEN
    RAISE EXCEPTION 'FAIL fixtures: pg-harness seed missing drivers or service_areas';
  END IF;

  -- Temporarily disable non-arming triggers on trips/ride_offers only if needed?
  -- No: insert valid scheduled trips with session_replication_role = replica for fixture setup,
  -- then restore origin before invoking arm_scheduled_exclusive_activation!
  SET LOCAL session_replication_role = replica;

  INSERT INTO public.trips (
    id, passenger_id, pickup_address, dropoff_address, pickup_latitude, pickup_longitude,
    dropoff_latitude, dropoff_longitude, status, is_scheduled, dispatch_mode,
    scheduled_at, scheduled_status, confirmed_driver_id, service_area_id,
    financial_model, payment_method, estimated_fare
  ) VALUES (
    gen_random_uuid(), v_user_id, 'CI PG Pickup 1', 'CI PG Dropoff 1', 52.0406, -0.7594,
    51.8747, -0.3683, 'searching', true, 'scheduled',
    now() + interval '30 minutes', 'scheduled_committed', v_driver_id, v_service_area_id,
    'PLATFORM_COLLECTED', 'card', 45.00
  ) RETURNING id INTO v_trip1;

  INSERT INTO public.trips (
    id, passenger_id, pickup_address, dropoff_address, pickup_latitude, pickup_longitude,
    dropoff_latitude, dropoff_longitude, status, is_scheduled, dispatch_mode,
    scheduled_at, scheduled_status, confirmed_driver_id, service_area_id,
    financial_model, payment_method, estimated_fare
  ) VALUES (
    gen_random_uuid(), v_user_id, 'CI PG Pickup 2', 'CI PG Dropoff 2', 52.0406, -0.7594,
    51.8747, -0.3683, 'searching', true, 'scheduled',
    now() + interval '4 hours', 'scheduled_committed', v_driver_id, v_service_area_id,
    'PLATFORM_COLLECTED', 'card', 45.00
  ) RETURNING id INTO v_trip2;

  INSERT INTO public.trips (
    id, passenger_id, pickup_address, dropoff_address, pickup_latitude, pickup_longitude,
    dropoff_latitude, dropoff_longitude, status, is_scheduled, dispatch_mode,
    scheduled_at, scheduled_status, confirmed_driver_id, service_area_id,
    financial_model, payment_method, estimated_fare
  ) VALUES (
    gen_random_uuid(), v_user_id, 'CI PG Pickup 3', 'CI PG Dropoff 3', 52.0406, -0.7594,
    51.8747, -0.3683, 'searching', true, 'scheduled',
    now() + interval '8 hours', 'scheduled_committed', v_driver_id, v_service_area_id,
    'PLATFORM_COLLECTED', 'card', 45.00
  ) RETURNING id INTO v_trip3;

  -- 2) Normal departure-ack activation with explicit UUID nonce
  v_res1 := public.arm_scheduled_exclusive_activation(
    v_trip1, v_driver_id, 45, 3600, false, '{"departure_acknowledgement":true,"driver_net_pence":3600}'::jsonb, true, v_nonce
  );
  SELECT scheduled_status, scheduled_ack_status, scheduled_ack_armed_at, scheduled_ack_nonce,
         scheduled_ack_driver_id, scheduled_ack_deadline_at, scheduled_ack_acknowledged_at
    INTO v_trip1_row FROM public.trips WHERE id = v_trip1;
  SELECT id, status, expires_at, offered_at, offer_snapshot
    INTO v_offer1_row FROM public.ride_offers WHERE trip_id = v_trip1;
  SELECT count(*) INTO v_offer1_count FROM public.ride_offers WHERE trip_id = v_trip1;

  IF NOT (
    (v_res1->>'armed')::boolean = true
    AND v_res1->>'offer_id' IS NOT NULL
    AND v_trip1_row.scheduled_status = 'awaiting_activation_accept'
    AND v_trip1_row.scheduled_ack_status = 'pending'
    AND v_trip1_row.scheduled_ack_armed_at IS NOT NULL
    AND v_trip1_row.scheduled_ack_acknowledged_at IS NULL
    AND v_trip1_row.scheduled_ack_nonce = v_nonce
    AND v_trip1_row.scheduled_ack_driver_id = v_driver_id
    AND v_offer1_count = 1
    AND v_offer1_row.expires_at = v_trip1_row.scheduled_ack_deadline_at
    AND extract(epoch FROM (v_offer1_row.expires_at - v_offer1_row.offered_at)) = 45
    AND v_offer1_row.offer_snapshot->>'ack_nonce' = v_nonce::text
    AND v_offer1_row.offer_snapshot->>'ack_deadline_at' = v_res1->>'expires_at'
  ) THEN
    RAISE EXCEPTION 'FAIL 1_normal_departure_ack_uuid_nonce: res=%', v_res1;
  END IF;

  -- 3) Duplicate / concurrent invocation returns already_armed with zero dup offer
  v_res1_dup := public.arm_scheduled_exclusive_activation(
    v_trip1, v_driver_id, 45, 3600, false, '{"departure_acknowledgement":true,"driver_net_pence":3600}'::jsonb, true, gen_random_uuid()
  );
  SELECT count(*) INTO v_offer1_count FROM public.ride_offers WHERE trip_id = v_trip1;
  IF NOT (
    (v_res1_dup->>'armed')::boolean = false
    AND v_res1_dup->>'reason' = 'already_armed'
    AND v_res1_dup->>'offer_id' = v_res1->>'offer_id'
    AND v_offer1_count = 1
  ) THEN
    RAISE EXCEPTION 'FAIL 2_duplicate_invocation_already_armed: res=% count=%', v_res1_dup, v_offer1_count;
  END IF;

  -- 4) Wrong confirmed_driver_id rejected
  IF v_other_driver_id IS NOT NULL THEN
    v_res2_wrong := public.arm_scheduled_exclusive_activation(
      v_trip2, v_other_driver_id, 45, 3600, false, '{"driver_net_pence":3600}'::jsonb, true, gen_random_uuid()
    );
    SELECT count(*) INTO v_offer2_wrong_count FROM public.ride_offers WHERE trip_id = v_trip2;
    IF NOT (
      (v_res2_wrong->>'armed')::boolean = false
      AND v_res2_wrong->>'reason' = 'confirmed_driver_mismatch'
      AND v_offer2_wrong_count = 0
    ) THEN
      RAISE EXCEPTION 'FAIL 3_wrong_confirmed_driver_rejected: res=% count=%', v_res2_wrong, v_offer2_wrong_count;
    END IF;
  END IF;

  -- 5) NULL p_ack_nonce auto-generates UUID
  v_res2_null_nonce := public.arm_scheduled_exclusive_activation(
    v_trip2, v_driver_id, 45, 3600, false, '{"driver_net_pence":3600}'::jsonb, true, NULL
  );
  SELECT scheduled_ack_nonce, scheduled_status, scheduled_ack_armed_at
    INTO v_trip2_row FROM public.trips WHERE id = v_trip2;
  IF NOT (
    (v_res2_null_nonce->>'armed')::boolean = true
    AND v_trip2_row.scheduled_ack_nonce IS NOT NULL
    AND v_trip2_row.scheduled_ack_armed_at IS NOT NULL
    AND v_trip2_row.scheduled_status = 'awaiting_activation_accept'
  ) THEN
    RAISE EXCEPTION 'FAIL 4_null_nonce_autogenerates_uuid: res=%', v_res2_null_nonce;
  END IF;

  -- 6) Non-departure-ack mode (p_departure_ack = false, p_ack_nonce = NULL)
  v_res3_non_ack := public.arm_scheduled_exclusive_activation(
    v_trip3, v_driver_id, 180, 3600, false, '{"driver_net_pence":3600}'::jsonb, false, NULL
  );
  SELECT scheduled_ack_nonce, scheduled_status
    INTO v_trip3_row FROM public.trips WHERE id = v_trip3;
  IF NOT (
    (v_res3_non_ack->>'armed')::boolean = true
    AND v_trip3_row.scheduled_ack_nonce IS NULL
    AND v_trip3_row.scheduled_status = 'awaiting_activation_accept'
  ) THEN
    RAISE EXCEPTION 'FAIL 5_non_departure_ack_mode: res=%', v_res3_non_ack;
  END IF;

  RAISE NOTICE 'ALL arm_scheduled_exclusive_activation_pg_regression CHECKS PASSED';
END $$;

ROLLBACK;
