-- ============================================================================
-- REVIEW-READY CANDIDATE (LOCAL / ROLLED-BACK VERIFIED — DO NOT APPLY TO PROD
-- WITHOUT SEPARATE OWNER APPROVAL).
--
-- Consolidated `public.complete_trip_atomic(...)` RPC for Section 5 Complete
-- Trip optimisation. Extends #110 DRAFT `complete_trip_atomic_v1` to fold ALL
-- authoritative completion mutations into ONE atomic Postgres transaction:
--
--   1. Row-lock trip (`SELECT ... FROM public.trips WHERE id = p_trip_id FOR UPDATE`).
--   2. Validate driver ownership, financial_model, and completable state
--      (idempotent replay if already `completed`; reject `cancelled`/`not_started`).
--   3. Mark incomplete `trip_stops` rows completed (`status = 'completed'`).
--   4. Authoritatively complete `trips` (`status = 'completed'`,
--      `dispatch_status = 'completed'`, `completed_at`, fare/waiting/settlement,
--      tip-window stamp with 20-min TIP_WINDOW_MS, or `capture_requested`).
--   5. Detect queued stacked trips (`stacked_trip_id` + `trips.status = 'queued'`).
--   6. Single atomic `UPDATE public.drivers`:
--        - Increment `total_trips = COALESCE(total_trips, 0) + 1` ONLY on the
--          authoritative first completion (`NOT v_already_completed`) — 100%
--          durable, idempotent, zero extra round-trip, and zero race against
--          `driverSpecialOffersSSOT.minimum_completed_trips`.
--        - CAS-clear `current_trip_id = NULL` when `NOT v_has_stacked_trip`
--          AND `current_trip_id = p_trip_id` (also heals stale pointer on
--          idempotent replay, closing #118 without an extra round-trip).
--   7. Durable, idempotent `TRIP_EARNING_PENDING` entitlement via existing
--      `public.credit_trip_earning_pending` (PLATFORM_COLLECTED only; any soft
--      failure raises and rolls back the entire transaction so a trip can NEVER
--      be marked completed without its durable PENDING entitlement).
--
-- INVARIANTS PRESERVED:
--   * Zero Revolut/provider network calls inside SQL transaction.
--   * Zero TRIP_EARNING_NET / payout / invoice / payment_sessions mutation.
--   * Zero RLS / guard / financial_model relaxation.
--   * `DRIVER_COLLECTED_COMMISSION_WALLET` never receives TRIP_EARNING_PENDING.
--   * Idempotent replay NEVER double-increments `drivers.total_trips`, NEVER
--     re-stamps `completed_at` / `tip_window_expires_at`, NEVER double-posts
--     `TRIP_EARNING_PENDING`.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.complete_trip_atomic(
  p_trip_id uuid,
  p_driver_id uuid,
  p_completed_at timestamptz,
  p_completion jsonb,
  p_settlement jsonb,
  p_tip_window_enabled boolean DEFAULT false,
  p_capture_mode text DEFAULT 'tip_window_defer',
  p_currency text DEFAULT 'GBP',
  p_incomplete_stop_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  -- TIP_WINDOW_MS (tipWindowConstants.ts) = 20 * 60 * 1000.
  c_tip_window interval := interval '20 minutes';
  v_trip record;
  v_after record;
  v_completed_at timestamptz := COALESCE(p_completed_at, now());
  v_already_completed boolean := false;
  v_tip_action text := 'not_requested';
  v_pending jsonb := NULL;
  v_pending_amount int := 0;
  v_financial_model text;
  v_payment_status text;
  v_finalised boolean;
  v_stops_completed int := 0;
  v_remaining_queued int := 0;
  v_has_stacked_trip boolean := false;
  v_driver_current_cleared boolean := false;
  v_total_trips_after int := NULL;
BEGIN
  IF p_trip_id IS NULL OR p_driver_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'missing_ids');
  END IF;
  IF p_capture_mode NOT IN ('tip_window_defer', 'capture_requested', 'none') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_capture_mode');
  END IF;

  -- 1. Row-lock trip so concurrent Complete / tip submit / expiry / invoice writers serialize cleanly.
  SELECT * INTO v_trip FROM public.trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'trip_not_found');
  END IF;
  IF COALESCE(v_trip.driver_id, v_trip.confirmed_driver_id) IS DISTINCT FROM p_driver_id THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'driver_mismatch');
  END IF;

  v_financial_model := upper(COALESCE(v_trip.financial_model::text, ''));
  IF v_financial_model NOT IN ('PLATFORM_COLLECTED', 'DRIVER_COLLECTED_COMMISSION_WALLET') THEN
    RAISE EXCEPTION 'FINANCIAL_MODEL_VIOLATION: trip % has no valid financial_model', p_trip_id;
  END IF;

  v_payment_status := lower(COALESCE(v_trip.payment_status::text, ''));
  v_finalised := v_payment_status IN ('captured', 'paid', 'collected_cash');

  IF lower(COALESCE(v_trip.status::text, '')) = 'completed' THEN
    v_already_completed := true;
  ELSIF lower(COALESCE(v_trip.status::text, '')) IN
        ('cancelled', 'canceled', 'expired', 'no_show', 'rejected') THEN
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'trip_not_completable',
      'status', v_trip.status
    );
  END IF;

  IF NOT v_already_completed AND v_trip.started_at IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_started');
  END IF;

  -- 2 & 3. Complete incomplete trip_stops + authoritative trips UPDATE (first completion only).
  IF NOT v_already_completed THEN
    IF p_incomplete_stop_ids IS NOT NULL AND array_length(p_incomplete_stop_ids, 1) > 0 THEN
      UPDATE public.trip_stops
      SET
        status = 'completed',
        arrived_at = COALESCE(arrived_at, v_completed_at),
        completed_at = COALESCE(completed_at, v_completed_at),
        updated_at = v_completed_at
      WHERE trip_id = p_trip_id
        AND id = ANY(p_incomplete_stop_ids)
        AND status NOT IN ('completed', 'skipped');
      GET DIAGNOSTICS v_stops_completed = ROW_COUNT;
    ELSE
      UPDATE public.trip_stops
      SET
        status = 'completed',
        arrived_at = COALESCE(arrived_at, v_completed_at),
        completed_at = COALESCE(completed_at, v_completed_at),
        updated_at = v_completed_at
      WHERE trip_id = p_trip_id
        AND status NOT IN ('completed', 'skipped');
      GET DIAGNOSTICS v_stops_completed = ROW_COUNT;
    END IF;

    IF p_tip_window_enabled THEN
      IF v_trip.tip_window_opened_at IS NOT NULL OR v_trip.tip_window_expires_at IS NOT NULL THEN
        v_tip_action := 'already_stamped_kept';
      ELSIF v_finalised THEN
        v_tip_action := 'skipped_fare_captured';
      ELSE
        v_tip_action := 'opened';
      END IF;
    END IF;

    UPDATE public.trips t SET
      status = 'completed',
      dispatch_status = 'completed',
      completed_at = v_completed_at,
      fare = COALESCE((p_completion->>'fare')::numeric, t.fare),
      estimated_fare = COALESCE((p_completion->>'estimated_fare')::numeric, t.estimated_fare),
      final_fare_pence = COALESCE(
        (p_settlement->>'final_fare_pence')::int,
        (p_completion->>'final_fare_pence')::int,
        t.final_fare_pence
      ),
      final_customer_fare_pence = COALESCE(
        (p_completion->>'final_customer_fare_pence')::int,
        t.final_customer_fare_pence
      ),
      pickup_waiting_charge_pence = COALESCE(
        (p_completion->>'pickup_waiting_charge_pence')::int,
        t.pickup_waiting_charge_pence
      ),
      stop_waiting_charge_pence = COALESCE(
        (p_completion->>'stop_waiting_charge_pence')::int,
        t.stop_waiting_charge_pence
      ),
      stop_charge_total_pence = COALESCE(
        (p_completion->>'stop_charge_total_pence')::int,
        t.stop_charge_total_pence
      ),
      total_waiting_charge_pence = COALESCE(
        (p_completion->>'total_waiting_charge_pence')::int,
        t.total_waiting_charge_pence
      ),
      waiting_charge_pence = COALESCE(
        (p_completion->>'waiting_charge_pence')::int,
        t.waiting_charge_pence
      ),
      provider_order_id = CASE
        WHEN NULLIF(trim(COALESCE(t.provider_order_id, '')), '') IS NULL
          THEN COALESCE(NULLIF(trim(p_completion->>'provider_order_id'), ''), t.provider_order_id)
        ELSE t.provider_order_id
      END,
      commissionable_fare_pence = COALESCE(
        (p_settlement->>'commissionable_fare_pence')::int,
        t.commissionable_fare_pence
      ),
      commission_pence = COALESCE((p_settlement->>'commission_pence')::int, t.commission_pence),
      driver_net_pence = COALESCE((p_settlement->>'driver_net_pence')::int, t.driver_net_pence),
      driver_net_before_tip_pence = COALESCE(
        (p_settlement->>'driver_net_before_tip_pence')::int,
        t.driver_net_before_tip_pence
      ),
      driver_total_earnings_pence = COALESCE(
        (p_settlement->>'driver_total_earnings_pence')::int,
        t.driver_total_earnings_pence
      ),
      airport_charge_pence = COALESCE(
        (p_settlement->>'airport_charge_pence')::int,
        t.airport_charge_pence
      ),
      tip_pence = COALESCE((p_settlement->>'tip_pence')::int, t.tip_pence),
      tip_amount_pence = COALESCE((p_settlement->>'tip_amount_pence')::int, t.tip_amount_pence),
      commission_pct = COALESCE((p_settlement->>'commission_pct')::numeric, t.commission_pct),
      driver_tier_commission_percent = COALESCE(
        (p_settlement->>'driver_tier_commission_percent')::numeric,
        t.driver_tier_commission_percent
      ),
      gross_fare_pence = COALESCE((p_settlement->>'gross_fare_pence')::int, t.gross_fare_pence),
      provider_fee_pence = CASE
        WHEN p_settlement ? 'provider_fee_pence'
          THEN (p_settlement->>'provider_fee_pence')::int
        ELSE t.provider_fee_pence
      END,
      onecab_net_pence = COALESCE((p_settlement->>'onecab_net_pence')::int, t.onecab_net_pence),
      platform_gross_revenue_pence = COALESCE(
        (p_settlement->>'platform_gross_revenue_pence')::int,
        t.platform_gross_revenue_pence
      ),
      platform_net_revenue_pence = COALESCE(
        (p_settlement->>'platform_net_revenue_pence')::int,
        t.platform_net_revenue_pence
      ),
      settlement_formula_version = COALESCE(
        p_settlement->>'settlement_formula_version',
        t.settlement_formula_version
      ),
      tip_window_opened_at = CASE
        WHEN v_tip_action = 'opened' THEN v_completed_at
        ELSE t.tip_window_opened_at
      END,
      tip_window_expires_at = CASE
        WHEN v_tip_action = 'opened' THEN v_completed_at + c_tip_window
        ELSE t.tip_window_expires_at
      END,
      tip_window_status = CASE
        WHEN v_tip_action = 'opened' THEN 'open'
        ELSE t.tip_window_status
      END,
      tip_window_closed_at = CASE
        WHEN v_tip_action = 'opened' THEN NULL
        ELSE t.tip_window_closed_at
      END,
      payment_status = CASE
        WHEN p_capture_mode = 'capture_requested' AND NOT v_finalised
          THEN 'capture_requested'
        ELSE t.payment_status
      END,
      payment_hold_status = CASE
        WHEN p_capture_mode = 'capture_requested' AND NOT v_finalised
          THEN 'capture_requested'
        ELSE t.payment_hold_status
      END,
      updated_at = now()
    WHERE t.id = p_trip_id;
  END IF;

  -- 4. Detect queued stacked trips for this driver (preserves Bug #23 stacked promotion handoff).
  SELECT count(*)::int INTO v_remaining_queued
  FROM public.trips
  WHERE status = 'queued'
    AND (driver_id = p_driver_id OR confirmed_driver_id = p_driver_id);

  v_has_stacked_trip := (v_trip.stacked_trip_id IS NOT NULL) OR (v_remaining_queued > 0);

  -- 5. Single atomic drivers UPDATE:
  --    - Increment total_trips ONLY on first authoritative completion (never on replay).
  --    - CAS-clear current_trip_id ONLY when no stacked trip exists and pointer still matches p_trip_id.
  IF NOT v_already_completed THEN
    UPDATE public.drivers
    SET
      total_trips = COALESCE(total_trips, 0) + 1,
      current_trip_id = CASE
        WHEN NOT v_has_stacked_trip AND current_trip_id = p_trip_id THEN NULL
        ELSE current_trip_id
      END,
      updated_at = now()
    WHERE id = p_driver_id
    RETURNING total_trips, (current_trip_id IS NULL)
    INTO v_total_trips_after, v_driver_current_cleared;
  ELSIF NOT v_has_stacked_trip THEN
    -- Idempotent replay CAS heal (#118): clear stale pointer without re-incrementing total_trips.
    UPDATE public.drivers
    SET
      current_trip_id = NULL,
      updated_at = now()
    WHERE id = p_driver_id
      AND current_trip_id = p_trip_id
    RETURNING total_trips, true
    INTO v_total_trips_after, v_driver_current_cleared;
  END IF;

  SELECT id, status, dispatch_status, completed_at, driver_net_pence, airport_charge_pence,
         tip_window_opened_at, tip_window_expires_at, tip_window_status, tip_window_closed_at,
         payment_status
  INTO v_after
  FROM public.trips
  WHERE id = p_trip_id;

  -- 6. Durable, idempotent TRIP_EARNING_PENDING entitlement (PLATFORM_COLLECTED only).
  IF v_financial_model = 'PLATFORM_COLLECTED' THEN
    v_pending_amount := GREATEST(
      0,
      COALESCE(v_after.driver_net_pence, 0) + COALESCE(v_after.airport_charge_pence, 0)
    );
    IF v_pending_amount > 0 THEN
      v_pending := public.credit_trip_earning_pending(
        p_trip_id,
        p_driver_id,
        v_pending_amount,
        p_currency,
        'Trip earning pending payment confirmation'
      );
      IF COALESCE((v_pending->>'ok')::boolean, false) IS NOT TRUE THEN
        RAISE EXCEPTION 'COMPLETE_TRIP_ATOMIC_PENDING_FAILED: %', v_pending
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent', v_already_completed,
    'trip_id', p_trip_id,
    'status', v_after.status,
    'dispatch_status', v_after.dispatch_status,
    'completed_at', v_after.completed_at,
    'stops_completed', v_stops_completed,
    'has_stacked_trip', v_has_stacked_trip,
    'remaining_queued_count', v_remaining_queued,
    'driver_current_trip_cleared', COALESCE(v_driver_current_cleared, false),
    'driver_total_trips', v_total_trips_after,
    'tip_window_action', v_tip_action,
    'tip_window_expires_at', v_after.tip_window_expires_at,
    'tip_window_status', v_after.tip_window_status,
    'pending_amount_pence', v_pending_amount,
    'pending', v_pending,
    'financial_model', v_financial_model
  );
END;
$$;

REVOKE ALL ON FUNCTION public.complete_trip_atomic(uuid, uuid, timestamptz, jsonb, jsonb, boolean, text, text, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_trip_atomic(uuid, uuid, timestamptz, jsonb, jsonb, boolean, text, text, uuid[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_trip_atomic(uuid, uuid, timestamptz, jsonb, jsonb, boolean, text, text, uuid[]) TO service_role;

COMMENT ON FUNCTION public.complete_trip_atomic(uuid, uuid, timestamptz, jsonb, jsonb, boolean, text, text, uuid[]) IS
  'Review-ready consolidated atomic trip completion RPC: trips + trip_stops + drivers (total_trips + current_trip_id CAS) + stacked detection + tip window + durable TRIP_EARNING_PENDING. LOCAL/DRAFT ONLY until approved.';
