-- #CUST-BOOK — durable payment-release intent stamp inside expire_trip_when_search_exhausted
-- + prevent AUTHORISED payment_sessions without provider_order_id (forward invariant).
-- Historical Aug-2026 smoke rows remain read-only (no fabricated release).

CREATE OR REPLACE FUNCTION public.expire_trip_when_search_exhausted(p_trip_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_trip public.trips%ROWTYPE;
  v_g public.global_dispatch_settings%ROWTYPE;
  v_now timestamptz := now();
  v_search_deadline timestamptz;
  v_find_minutes integer;
  v_live_offer_count int := 0;
  v_seq int := 0;
  v_max_seq int := 9;
  v_scheduled_handover_pending boolean := false;
  v_scheduled_origin boolean := false;
  v_expired boolean := false;
BEGIN
  SELECT * INTO v_trip FROM public.trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_trip.driver_id IS NOT NULL OR v_trip.confirmed_driver_id IS NOT NULL THEN
    RETURN false;
  END IF;

  IF v_trip.status IN (
      'completed', 'cancelled', 'customer_cancelled', 'expired', 'expired_no_driver'
    )
    OR v_trip.dispatch_status IN ('expired', 'cancelled')
    OR v_trip.scheduled_status IN ('cancelled', 'expired', 'no_driver_found') THEN
    RETURN true;
  END IF;

  IF COALESCE(v_trip.broadcast_enabled, true) = false THEN
    RETURN false;
  END IF;

  SELECT * INTO v_g FROM public.global_dispatch_settings WHERE singleton = true LIMIT 1;
  v_find_minutes := GREATEST(1, COALESCE(v_g.max_driver_find_time_minutes, 3));
  v_max_seq := GREATEST(1, COALESCE(v_g.max_dispatch_rounds, 3)) * 3;

  v_scheduled_handover_pending :=
    public.is_scheduled_instant_conversion_pending(
      v_trip.dispatch_mode,
      v_trip.scheduled_status,
      v_trip.is_scheduled,
      v_trip.scheduled_at
    )
    AND lower(COALESCE(v_trip.status, '')) NOT IN (
      'cancelled', 'canceled', 'customer_cancelled', 'no_show'
    );

  v_scheduled_origin :=
    COALESCE(v_trip.is_scheduled, false) = true
    OR lower(COALESCE(v_trip.dispatch_mode, '')) = 'scheduled'
    OR v_trip.scheduled_at IS NOT NULL
    OR COALESCE(v_trip.scheduled_status, '') <> '';

  IF v_scheduled_handover_pending THEN
    RETURN false;
  END IF;

  IF v_trip.searching_expires_at IS NOT NULL THEN
    v_search_deadline := v_trip.searching_expires_at;
  ELSIF v_scheduled_origin THEN
    v_search_deadline := v_now + make_interval(mins => v_find_minutes);
  ELSE
    v_search_deadline := COALESCE(
      v_trip.created_at + make_interval(mins => v_find_minutes),
      v_now + make_interval(mins => v_find_minutes)
    );
  END IF;

  IF v_search_deadline <= v_now THEN
    UPDATE public.ride_offers
    SET status = 'revoked',
        revoked_reason = 'trip_expired_no_driver',
        updated_at = v_now
    WHERE trip_id = p_trip_id
      AND status IN ('pending', 'countered');

    UPDATE public.trips
    SET status = 'expired',
        dispatch_status = 'expired',
        scheduled_status = CASE
          WHEN v_trip.scheduled_status IS NOT NULL
            OR v_trip.dispatch_mode = 'scheduled'
            OR COALESCE(v_trip.is_scheduled, false) = true
          THEN 'no_driver_found'
          ELSE scheduled_status
        END,
        broadcast_enabled = false,
        updated_at = v_now
    WHERE id = p_trip_id
      AND status NOT IN (
        'completed', 'cancelled', 'customer_cancelled', 'expired', 'expired_no_driver'
      );

    v_expired := true;
  ELSE
    SELECT COUNT(*)::int INTO v_live_offer_count
    FROM public.ride_offers ro
    WHERE ro.trip_id = p_trip_id
      AND ro.status IN ('pending', 'countered', 'accepted')
      AND (ro.expires_at IS NULL OR ro.expires_at > v_now);

    v_seq := COALESCE(v_trip.current_broadcast_round, 0);

    IF v_live_offer_count > 0 THEN
      UPDATE public.trips
      SET status = 'offered',
          dispatch_status = 'broadcasting',
          searching_expires_at = COALESCE(searching_expires_at, v_search_deadline),
          updated_at = v_now
      WHERE id = p_trip_id
        AND status IN ('pending', 'searching', 'offered', 'offering', 'broadcasting', 'searching_new_driver', 'driver_cancelled');
      RETURN false;
    END IF;

    IF v_seq >= v_max_seq THEN
      UPDATE public.ride_offers
      SET status = 'revoked',
          revoked_reason = 'dispatch_rounds_exhausted',
          updated_at = v_now
      WHERE trip_id = p_trip_id
        AND status IN ('pending', 'countered');

      UPDATE public.trips
      SET status = 'expired',
          dispatch_status = 'expired',
          scheduled_status = CASE
            WHEN v_trip.scheduled_status IS NOT NULL
              OR v_trip.dispatch_mode = 'scheduled'
              OR COALESCE(v_trip.is_scheduled, false) = true
            THEN 'no_driver_found'
            ELSE scheduled_status
          END,
          broadcast_enabled = false,
          updated_at = v_now
      WHERE id = p_trip_id
        AND status NOT IN (
          'completed', 'cancelled', 'customer_cancelled', 'expired', 'expired_no_driver'
        );
      v_expired := true;
    ELSE
      UPDATE public.trips
      SET status = 'searching',
          dispatch_status = 'broadcasting',
          searching_expires_at = COALESCE(searching_expires_at, v_search_deadline),
          updated_at = v_now
      WHERE id = p_trip_id
        AND status IN ('pending', 'searching', 'offered', 'offering', 'broadcasting', 'searching_new_driver', 'driver_cancelled');
      RETURN false;
    END IF;
  END IF;

  IF v_expired THEN
    -- Durable release job stamp (same transaction as trip terminalization).
    -- Sessions with provider_order_id get pending disposition; null-order get visibility flag only.
    UPDATE public.payment_sessions ps
    SET metadata = COALESCE(ps.metadata, '{}'::jsonb) ||
      CASE
        WHEN nullif(trim(COALESCE(ps.provider_order_id, '')), '') IS NOT NULL THEN
          jsonb_build_object(
            'terminal_disposition_pending', true,
            'terminal_disposition_pending_at', v_now,
            'search_exhausted_release_enqueued_at', v_now,
            'search_exhausted_release_reason', 'search_expired',
            'terminal_disposition_key', 'terminal-void:' || p_trip_id::text || ':search_expired'
          )
        ELSE
          jsonb_build_object(
            'authorised_without_provider_order', true,
            'authorised_without_provider_order_at', v_now,
            'search_exhausted_release_reason', 'search_expired',
            'terminal_disposition_key', 'terminal-void:' || p_trip_id::text || ':search_expired'
          )
      END,
      updated_at = v_now
    WHERE ps.trip_id = p_trip_id
      AND ps.purpose = 'RIDE_BOOKING'
      AND COALESCE(ps.hold_release_state, '') IS DISTINCT FROM 'released'
      AND UPPER(COALESCE(ps.provider_state, '')) IN ('AUTHORISED', 'AUTHORIZED', 'PENDING', 'PROCESSING')
      AND (
        ps.metadata->>'search_exhausted_release_enqueued_at' IS NULL
        OR nullif(trim(COALESCE(ps.provider_order_id, '')), '') IS NULL
      );
    RETURN true;
  END IF;

  RETURN false;
END;
$function$;

-- Forward invariant: AUTHORISED / AUTHORIZED requires a non-empty provider_order_id.
CREATE OR REPLACE FUNCTION public.prevent_authorised_without_provider_order()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
    IF UPPER(COALESCE(NEW.provider_state, '')) IN ('AUTHORISED', 'AUTHORIZED')
       AND nullif(trim(COALESCE(NEW.provider_order_id, '')), '') IS NULL THEN
      RAISE EXCEPTION
        'PAYMENT_GATE_NOT_SATISFIED: AUTHORISED payment_session % requires provider_order_id',
        NEW.id
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_prevent_authorised_without_provider_order ON public.payment_sessions;
CREATE TRIGGER trg_prevent_authorised_without_provider_order
BEFORE INSERT OR UPDATE OF provider_state, provider_order_id ON public.payment_sessions
FOR EACH ROW
EXECUTE FUNCTION public.prevent_authorised_without_provider_order();

REVOKE ALL ON FUNCTION public.prevent_authorised_without_provider_order() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.prevent_authorised_without_provider_order() FROM anon;
REVOKE ALL ON FUNCTION public.prevent_authorised_without_provider_order() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.prevent_authorised_without_provider_order() TO service_role;
