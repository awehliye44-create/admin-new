-- P0 Ride-Offer Delivery Sub-Second Optimisation:
-- Optimize commit_dispatch_wave + ride_offers trigger chain without removing
-- any safety/financial/eligibility/notification-dedup/delivery-recovery trigger
-- and preserving 100% transactional pg_net push durability.
--
-- Confirmed redundant work eliminated per N-driver wave:
--   1. tr_stamp_offer_passenger_rating_fn: 2N -> 1 query (stamped once in commit_dispatch_wave)
--   2. tr_stamp_offer_presets_fn: 6N+ -> 1 computation per wave via tx-local GUC
--      'onecab.dispatch_wave_precomputed_trip' (full trigger path still runs for
--      all non-wave single-row inserts, and zz_ride_offer_financial_invariant_guard
--      continues validating every row).
--   3. tr_ride_offer_delivery_trace: N redundant SELECT driver_presence + N redundant
--      UPDATE public.ride_offers (+ 4N cascading UPDATE trigger firings) eliminated
--      on wave inserts by pre-stamping delivery_trace on INSERT via LEFT JOIN.
--   4. ride_offer_dispatch_push_delivery + ride_offer_build_send_notification_body:
--      eliminates duplicate SELECT ride_offers + SELECT drivers + SELECT trips per
--      driver and merges driver_active_devices + push_tokens into 1 JOIN query
--      (preserving single-device authoritative push resolution & pg_net durability).

-- 1. Zero-extra-query notification body builder from already-loaded records
CREATE OR REPLACE FUNCTION public.ride_offer_build_send_notification_body_from_records(
  ro public.ride_offers,
  v_trip jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_pickup_address TEXT;
  v_dropoff_address TEXT;
  v_currency_code TEXT;
  v_trip_number TEXT;
  v_service_area_id uuid;
  v_trip_driver_net_pence INT;
  v_pickup_summary TEXT;
  v_ccy TEXT;
  v_symbol TEXT;
  v_net_pence INT;
  v_net_disp TEXT;
  v_notify_title TEXT := 'New ride offer available near you!';
  v_notify_body TEXT := 'Tap to view details';
  v_trip_reference TEXT;
  v_semantic_type TEXT;
  v_preset_count INT := 0;
  v_preset_nets TEXT := '';
  v_android_channel TEXT := 'onecab_new_ride_offers_v1';
  v_ios_sound TEXT := 'onecab_new_ride_offer.wav';
  v_sent_at TEXT;
  v_expires_at TEXT;
  v_airport_pence INT;
  v_journey_pence INT;
BEGIN
  IF ro.id IS NULL OR ro.status <> 'pending' OR v_trip IS NULL THEN
    RETURN NULL;
  END IF;

  v_pickup_address := v_trip ->> 'pickup_address';
  v_dropoff_address := v_trip ->> 'dropoff_address';
  v_currency_code := v_trip ->> 'currency_code';
  v_trip_number := v_trip ->> 'trip_number';
  v_service_area_id := NULLIF(v_trip ->> 'service_area_id', '')::uuid;
  v_trip_driver_net_pence := NULLIF(v_trip ->> 'driver_net_pence', '')::int;

  v_pickup_summary := CASE
    WHEN v_pickup_address IS NULL OR btrim(v_pickup_address) = '' THEN 'Tap to view details'
    ELSE left(btrim(v_pickup_address), 160)
  END;

  v_ccy := COALESCE(NULLIF(upper(trim(v_currency_code)), ''), 'GBP');
  v_symbol := CASE v_ccy
    WHEN 'GBP' THEN '£'
    WHEN 'EUR' THEN '€'
    WHEN 'USD' THEN '$'
    ELSE v_ccy || ' '
  END;

  v_net_pence := COALESCE(
    NULLIF((ro.offer_snapshot ->> 'driver_net_preview_pence')::int, 0),
    NULLIF((ro.offer_snapshot ->> 'driver_earnings_pence')::int, 0),
    NULLIF((ro.offer_snapshot ->> 'driverNetPreviewPence')::int, 0),
    NULLIF((ro.offer_snapshot ->> 'driverEarningsPence')::int, 0),
    NULLIF(v_trip_driver_net_pence, 0),
    CASE
      WHEN ro.driver_id IS NOT NULL AND v_service_area_id IS NOT NULL THEN
        public.compute_driver_net_preview_from_gross(
          COALESCE(
            NULLIF((ro.offer_snapshot ->> 'baseFarePence')::int, 0),
            NULLIF((ro.offer_snapshot ->> 'base_fare_pence')::int, 0)
          ),
          ro.driver_id,
          v_service_area_id,
          COALESCE(
            NULLIF((ro.offer_snapshot ->> 'airport_charge_pence')::int, 0),
            NULLIF((ro.offer_snapshot ->> 'airportChargePence')::int, 0),
            0
          )
        )
      ELSE NULL
    END
  );

  v_airport_pence := CASE
    WHEN COALESCE(ro.offer_snapshot ->> 'airport_charge_pence', '') ~ '^[0-9]+(\.[0-9]+)?$'
      THEN round((ro.offer_snapshot ->> 'airport_charge_pence')::numeric)::int
    WHEN COALESCE(ro.offer_snapshot ->> 'airportChargePence', '') ~ '^[0-9]+(\.[0-9]+)?$'
      THEN round((ro.offer_snapshot ->> 'airportChargePence')::numeric)::int
    ELSE NULL
  END;

  v_journey_pence := CASE
    WHEN v_airport_pence IS NULL THEN NULL
    WHEN COALESCE(ro.offer_snapshot ->> 'driver_journey_net_pence', '') ~ '^[0-9]+$'
      THEN (ro.offer_snapshot ->> 'driver_journey_net_pence')::int
    WHEN v_net_pence IS NOT NULL AND v_net_pence > 0
      THEN GREATEST(0, v_net_pence - v_airport_pence)
    ELSE NULL
  END;

  IF v_net_pence IS NOT NULL AND v_net_pence > 0 THEN
    v_net_disp := concat(v_symbol, trim(to_char(round(v_net_pence / 100.0, 2), 'FM999990.00')));
  ELSE
    v_net_disp := '—';
  END IF;

  v_trip_reference := CASE
    WHEN v_trip_number IS NOT NULL AND length(trim(v_trip_number)) > 0 THEN trim(v_trip_number)
    ELSE substring(ro.trip_id::text, 1, 8)
  END;

  v_semantic_type := 'NEW_RIDE_OFFER';

  IF ro.offer_snapshot IS NOT NULL
     AND jsonb_typeof(ro.offer_snapshot -> 'preset_options') = 'array' THEN
    v_preset_count := jsonb_array_length(ro.offer_snapshot -> 'preset_options');
    SELECT string_agg(
      COALESCE(
        NULLIF(trim((elem ->> 'driverNetPence')), ''),
        NULLIF(trim((elem ->> 'driver_net_pence')), '')
      ),
      ','
      ORDER BY ord
    )
    INTO v_preset_nets
    FROM jsonb_array_elements(ro.offer_snapshot -> 'preset_options') WITH ORDINALITY AS t(elem, ord)
    WHERE COALESCE(
      NULLIF(trim((elem ->> 'driverNetPence')), ''),
      NULLIF(trim((elem ->> 'driver_net_pence')), '')
    ) IS NOT NULL;
  END IF;

  v_sent_at := to_char(timezone('utc', now()), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_expires_at := CASE
    WHEN ro.expires_at IS NULL THEN NULL
    ELSE to_char(timezone('utc', ro.expires_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  END;

  RETURN jsonb_build_object(
    'driverId', ro.driver_id::text,
    'type', 'RIDE_OFFER',
    'title', v_notify_title,
    'body', v_notify_body,
    'channel_id', v_android_channel,
    'android_channel_id', v_android_channel,
    'sound', v_ios_sound,
    'data', jsonb_strip_nulls(jsonb_build_object(
      'offer_notification_type', 'new_ride_offer',
      'type', v_semantic_type,
      'notificationType', v_semantic_type,
      'booking_id', ro.trip_id::text,
      'ride_id', ro.trip_id::text,
      'offer_id', ro.id::text,
      'offerId', ro.id::text,
      'trip_id', ro.trip_id::text,
      'tripId', ro.trip_id::text,
      'trip_reference', v_trip_reference,
      'pickup', coalesce(v_pickup_address, ''),
      'dropoff', coalesce(v_dropoff_address, ''),
      'pickup_summary', v_pickup_summary,
      'driver_earnings_pence', CASE WHEN v_net_pence IS NOT NULL AND v_net_pence > 0 THEN v_net_pence::text ELSE NULL END,
      'driver_net_preview_pence', CASE WHEN v_net_pence IS NOT NULL AND v_net_pence > 0 THEN v_net_pence::text ELSE NULL END,
      'airport_charge_pence', CASE WHEN v_airport_pence IS NOT NULL THEN v_airport_pence::text ELSE NULL END,
      'driver_journey_net_pence', CASE WHEN v_journey_pence IS NOT NULL THEN v_journey_pence::text ELSE NULL END,
      'event', 'ride_assigned',
      'expires_at', coalesce(ro.expires_at::text, ''),
      'expiresAt', v_expires_at,
      'sentAt', v_sent_at,
      'notificationVersion', '1',
      'negotiation_status', ro.negotiation_status,
      'negotiation_expires_at', coalesce(ro.negotiation_expires_at::text, ro.expires_at::text, ''),
      'customer_counter_fare',
        CASE
          WHEN ro.customer_counter_fare IS NOT NULL AND ro.customer_counter_fare > 0
            THEN ro.customer_counter_fare::text
          ELSE NULL
        END,
      'preset_options_count', CASE WHEN v_preset_count > 0 THEN v_preset_count::text ELSE NULL END,
      'preset_driver_net_pence', NULLIF(v_preset_nets, ''),
      'sound', v_ios_sound,
      'channel_id', v_android_channel,
      'is_stacked', CASE WHEN ro.is_stacked THEN 'true' ELSE 'false' END
    ))
  );
END;
$function$;

-- Keep legacy 1-arg signature 100% backward-compatible for any external callers
CREATE OR REPLACE FUNCTION public.ride_offer_build_send_notification_body(p_offer_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  ro public.ride_offers%ROWTYPE;
  v_driver_exists boolean;
  v_trip RECORD;
BEGIN
  SELECT * INTO ro FROM public.ride_offers WHERE id = p_offer_id;
  IF NOT FOUND OR ro.status <> 'pending' THEN RETURN NULL; END IF;

  SELECT EXISTS(SELECT 1 FROM public.drivers WHERE id = ro.driver_id) INTO v_driver_exists;
  IF NOT v_driver_exists THEN RETURN NULL; END IF;

  SELECT id, pickup_address, dropoff_address, currency_code, trip_number, service_area_id, driver_net_pence
  INTO v_trip
  FROM public.trips WHERE id = ro.trip_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  RETURN public.ride_offer_build_send_notification_body_from_records(ro, to_jsonb(v_trip));
END;
$function$;

-- 2. Streamlined ride_offer_dispatch_push_delivery:
--    - Single JOIN for driver_active_devices + authoritative push_tokens
--    - Zero duplicate ride_offers/drivers/trips reads in notification body build
--    - Preserves transactional pg_net enqueue, single-device push rule,
--      notifications row, and booking_delivery_log audit events.
CREATE OR REPLACE FUNCTION public.ride_offer_dispatch_push_delivery(
  p_offer_id uuid,
  p_skip_notifications_insert boolean DEFAULT false
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  ro public.ride_offers%ROWTYPE;
  v_driver RECORD;
  v_trip RECORD;
  v_token TEXT;
  v_body jsonb;
  v_pickup_line TEXT;
  v_url TEXT := coalesce(
    nullif(trim(current_setting('app.settings.edge_send_notification_url', true)), ''),
    'https://thazislrdkjpvvghtvzo.supabase.co/functions/v1/send-driver-notification'
  );
BEGIN
  SELECT * INTO ro FROM public.ride_offers WHERE id = p_offer_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF ro.status <> 'pending' THEN RETURN; END IF;
  IF ro.expires_at IS NOT NULL AND ro.expires_at <= now() THEN RETURN; END IF;

  SELECT id, user_id INTO v_driver FROM public.drivers WHERE id = ro.driver_id;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT
    id,
    pickup_address,
    dropoff_address,
    estimated_fare,
    currency_code,
    trip_number,
    service_area_id,
    driver_net_pence
  INTO v_trip
  FROM public.trips
  WHERE id = ro.trip_id;
  IF NOT FOUND THEN RETURN; END IF;

  PERFORM public.record_booking_delivery(
    ro.trip_id,
    'push_dispatch_entry',
    ro.driver_id,
    ro.id,
    'postgres',
    jsonb_strip_nulls(jsonb_build_object(
      'skip_notifications_insert', p_skip_notifications_insert,
      'edge', 'send_driver_notification_enqueue'
    ))
  );

  -- Authoritative single-device token resolution in one JOIN (no historical fan-out).
  SELECT pt.token INTO v_token
  FROM public.driver_active_devices dad
  JOIN public.push_tokens pt
    ON pt.driver_id = dad.driver_id
   AND pt.device_id = dad.device_id
   AND pt.app_type = 'driver'
   AND pt.is_active = true
   AND coalesce(length(pt.token), 0) > 0
  WHERE dad.driver_id = ro.driver_id
  ORDER BY pt.updated_at DESC
  LIMIT 1;

  v_pickup_line := concat(
    'Pickup: ',
    CASE
      WHEN v_trip.pickup_address IS NULL OR btrim(v_trip.pickup_address::text) = '' THEN 'Tap to view details'
      ELSE btrim(v_trip.pickup_address::text)
    END
  );

  IF NOT p_skip_notifications_insert THEN
    INSERT INTO public.notifications (
      target_audience, target_user_id, category, type, priority,
      title, message, metadata, is_read, is_dismissed
    ) VALUES (
      'user', v_driver.user_id, 'trip', 'new_trip_request', 'high',
      'New ride offer',
      v_pickup_line,
      jsonb_build_object(
        'event', 'ride_assigned',
        'offer_id', ro.id,
        'trip_id', ro.trip_id,
        'pickup', v_trip.pickup_address,
        'dropoff', v_trip.dropoff_address,
        'fare_label', CASE
          WHEN v_trip.estimated_fare IS NULL THEN NULL
          WHEN v_trip.currency_code IS NULL THEN v_trip.estimated_fare::TEXT
          ELSE v_trip.currency_code || ' ' || v_trip.estimated_fare::TEXT
        END,
        'offer_notification_type', 'new_ride_offer',
        'booking_id', v_trip.id,
        'push_token_present', v_token IS NOT NULL
      ),
      FALSE,
      FALSE
    );
  END IF;

  IF v_token IS NULL THEN
    UPDATE public.ride_offers SET
      delivery_push_attempts = LEAST(delivery_push_attempts + 1, 4),
      last_push_requested_at = now(),
      delivery_first_dispatched_at = COALESCE(delivery_first_dispatched_at, now()),
      delivery_phase = 'push_skipped_no_token',
      updated_at = now()
    WHERE id = ro.id;

    PERFORM public.record_booking_delivery(
      ro.trip_id,
      'push_enqueued_skip_no_token',
      ro.driver_id,
      ro.id,
      'postgres',
      '{"reason":"no_authoritative_push_token"}'::jsonb
    );
    RETURN;
  END IF;

  v_body := public.ride_offer_build_send_notification_body_from_records(ro, to_jsonb(v_trip));
  IF v_body IS NULL THEN
    RAISE LOG '[delivery] push_body_null offer_id=%', ro.id;
    RETURN;
  END IF;

  BEGIN
    PERFORM net.http_post(
      url := v_url,
      headers := public.onecab_internal_notification_http_headers(),
      body := v_body,
      timeout_milliseconds := 15000
    );

    UPDATE public.ride_offers SET
      delivery_push_attempts = LEAST(delivery_push_attempts + 1, 4),
      last_push_requested_at = now(),
      delivery_first_dispatched_at = COALESCE(delivery_first_dispatched_at, now()),
      delivery_phase = CASE WHEN delivery_phase = 'driver_received' THEN delivery_phase ELSE 'push_sent' END,
      updated_at = now()
    WHERE id = ro.id;

    PERFORM public.record_booking_delivery(
      ro.trip_id,
      'push_enqueued',
      ro.driver_id,
      ro.id,
      'postgres',
      '{"edge":"send-driver-notification"}'::jsonb
    );
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG '[delivery] push_enqueue_failed offer_id=% sqlerrm=%', ro.id, SQLERRM;
  END;
END;
$function$;

-- 3. tr_stamp_offer_presets_fn: fast-path skip when commit_dispatch_wave already
--    computed and stamped authoritative wave presets/commission/net/airport once.
--    All non-wave inserts (scheduled activation, standalone inserts) continue
--    executing the full calculation unchanged.
CREATE OR REPLACE FUNCTION public.tr_stamp_offer_presets_fn()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_trip public.trips;
  v_result jsonb;
  v_base_pence integer;
  v_net_pence integer;
  v_display_net integer;
  v_airport_known integer;
  v_airport_pence integer;
  v_airport_state text;
  v_other_pence integer;
  v_split jsonb;
  v_wave integer;
  v_base_pct numeric;
  v_reduction_pct numeric;
  v_effective_pct numeric;
  v_net_fields jsonb := '{}'::jsonb;
  v_airport_fields jsonb := '{}'::jsonb;
BEGIN
  IF NEW.status IS DISTINCT FROM 'pending' THEN RETURN NEW; END IF;
  IF COALESCE(NEW.is_stacked, false) THEN RETURN NEW; END IF;

  -- Fast-path: commit_dispatch_wave pre-computed identical wave-level presets,
  -- commission, airport charge, and driver net split ONCE for this trip inside
  -- the same transaction. zz_ride_offer_financial_invariant_guard still runs!
  IF current_setting('onecab.dispatch_wave_precomputed_trip', true) = NEW.trip_id::text
     AND NEW.dispatch_wave IS NOT NULL
     AND NEW.effective_commission_percent IS NOT NULL
     AND COALESCE(NEW.offer_snapshot, '{}'::jsonb) ? 'airport_charge_state'
     AND COALESCE(NEW.offer_snapshot, '{}'::jsonb) ? 'presets_enabled' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_trip FROM public.trips WHERE id = NEW.trip_id;
  IF NOT FOUND THEN RETURN NEW; END IF;

  BEGIN
    v_result := public.compute_ride_offer_preset_options(v_trip);
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG '[tr_stamp_offer_presets] compute failed trip_id=% offer_id=% err=%',
      NEW.trip_id, NEW.id, SQLERRM;
    v_result := jsonb_build_object('ok', false, 'reason', 'preset_compute_failed');
  END;

  IF COALESCE((v_result->>'ok')::boolean, false) IS TRUE
     AND jsonb_typeof(v_result->'preset_options') = 'array'
     AND jsonb_array_length(v_result->'preset_options') >= 3 THEN
    v_base_pence := (v_result->>'base_pence')::int;
  ELSE
    v_base_pence := public.trip_negotiation_base_fare_pence(v_trip);
  END IF;

  v_wave := COALESCE(
    NEW.dispatch_wave,
    CASE
      WHEN NEW.broadcast_round IS NOT NULL AND NEW.broadcast_round > 0
        THEN ((NEW.broadcast_round - 1) % 3) + 1
      ELSE 1
    END
  );
  IF v_wave < 1 OR v_wave > 3 THEN
    v_wave := 1;
  END IF;

  SELECT wc.base_percent, wc.reduction_percent, wc.effective_percent
    INTO v_base_pct, v_reduction_pct, v_effective_pct
  FROM public.resolve_wave_commission_percent(v_wave, 0) AS wc;

  NEW.dispatch_wave := v_wave;
  NEW.base_commission_percent := v_base_pct;
  NEW.wave_commission_reduction_percent := v_reduction_pct;
  NEW.effective_commission_percent := v_effective_pct;

  v_airport_known := public.offer_resolve_airport_pence(v_trip);
  v_airport_pence := COALESCE(v_airport_known, 0);
  v_airport_state := CASE
    WHEN v_airport_known IS NULL THEN 'unknown'
    WHEN v_airport_known > 0 THEN 'present'
    ELSE 'zero'
  END;
  v_other_pence := GREATEST(0, COALESCE(v_trip.other_pass_through_charges_pence, 0));

  IF v_base_pence IS NOT NULL AND v_base_pence > 0 THEN
    v_split := public.offer_driver_net_split_for_trip(
      v_trip, v_base_pence, v_airport_pence, v_other_pence, v_effective_pct, v_base_pct
    );
    v_airport_pence := (v_split->>'airport_pence')::int;
    v_other_pence := (v_split->>'other_pass_through_pence')::int;
    v_net_pence := (v_split->>'net_pence')::int;
    v_display_net := (v_split->>'display_net_pence')::int;
    IF v_net_pence IS NOT NULL AND v_net_pence > 0 THEN
      v_net_fields := jsonb_build_object(
        'driver_net_fare_pence', v_display_net,
        'driver_earnings_pence', v_display_net,
        'driver_net_preview_pence', v_display_net,
        'driver_journey_net_pence', (v_split->>'display_journey_net_pence')::int,
        'final_trip_fare_pence', v_base_pence,
        'trip_fare_pence', v_base_pence,
        'currency', 'gbp',
        'currency_code', 'gbp',
        'commission_percent', v_effective_pct,
        'effective_commission_percent', v_effective_pct,
        'wave_commission_reduction_percent', v_reduction_pct,
        'base_commission_percent', v_base_pct,
        'platform_commission_pence', CASE WHEN COALESCE((v_split->>'locked_promotion_pence')::int, 0) > 0 THEN (v_split->>'commission_pence')::int ELSE GREATEST(0, v_base_pence - v_net_pence) END
      );
      NEW.offered_driver_net_pence := v_net_pence;
    END IF;
  END IF;

  v_airport_fields := jsonb_build_object('airport_charge_state', v_airport_state);
  IF v_airport_state = 'present' THEN
    v_airport_fields := v_airport_fields || jsonb_build_object(
      'airport_charge_pence', v_airport_pence,
      'route_extra_items', jsonb_build_array(
        jsonb_build_object(
          'type', 'airport',
          'label', 'Airport',
          'amount_pence', v_airport_pence
        )
      )
    );
  ELSIF v_airport_state = 'zero' THEN
    v_airport_fields := v_airport_fields || jsonb_build_object('airport_charge_pence', 0);
  END IF;

  IF COALESCE((v_result->>'ok')::boolean, false) IS TRUE
     AND jsonb_typeof(v_result->'preset_options') = 'array' THEN
    v_result := jsonb_set(
      v_result,
      '{preset_options}',
      public.offer_annotate_preset_nets(
        v_result->'preset_options', v_airport_pence, v_other_pence, v_effective_pct
      )
    );
  END IF;

  IF COALESCE((v_result->>'ok')::boolean, false) IS TRUE
     AND jsonb_typeof(v_result->'preset_options') = 'array'
     AND jsonb_array_length(v_result->'preset_options') >= 3 THEN
    NEW.offer_snapshot := COALESCE(NEW.offer_snapshot,'{}'::jsonb)
      || jsonb_build_object(
        'baseFarePence', v_base_pence,
        'preset_options', v_result->'preset_options',
        'presets_enabled', true
      )
      || v_net_fields
      || v_airport_fields;
    IF NEW.offer_options IS NULL
       OR jsonb_typeof(NEW.offer_options) <> 'array'
       OR COALESCE(jsonb_array_length(NEW.offer_options), 0) < 3 THEN
      NEW.offer_options := v_result->'offer_options';
    END IF;
    RETURN NEW;
  END IF;

  IF v_base_pence IS NOT NULL AND v_base_pence > 0 THEN
    NEW.offer_options := NULL;
    NEW.offer_snapshot := (COALESCE(NEW.offer_snapshot,'{}'::jsonb) - 'preset_options' - 'presetFareOffers')
      || jsonb_build_object(
        'baseFarePence', v_base_pence,
        'preset_options', '[]'::jsonb,
        'presets_enabled', false,
        'preset_disabled_reason', COALESCE(v_result->>'reason', 'unavailable')
      )
      || v_net_fields
      || v_airport_fields;
  END IF;

  RETURN NEW;
END;
$function$;

-- 4. tr_ride_offer_delivery_trace: skip redundant UPDATE public.ride_offers
--    (and cascading 4 UPDATE triggers) when commit_dispatch_wave pre-stamped
--    delivery_trace on INSERT. Still records socket_sent in booking_delivery_log.
CREATE OR REPLACE FUNCTION public.tr_ride_offer_delivery_trace()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  dp RECORD;
  v_found BOOLEAN := false;
  v_socket_stale BOOLEAN := true;
BEGIN
  IF NEW.status IS DISTINCT FROM 'pending' THEN
    RETURN NEW;
  END IF;

  IF current_setting('onecab.dispatch_wave_precomputed_trip', true) = NEW.trip_id::text
     AND COALESCE(NEW.delivery_trace, '{}'::jsonb) ? 'trace_version' THEN
    v_socket_stale := COALESCE((NEW.delivery_trace ->> 'socket_layer_stale_by_pong_rule')::boolean, true);
    PERFORM public.record_booking_delivery(
      NEW.trip_id,
      'socket_sent',
      NEW.driver_id,
      NEW.id,
      'postgres',
      jsonb_strip_nulls(jsonb_build_object('socket_layer_stale_by_pong_rule', v_socket_stale))
    );
    RETURN NEW;
  END IF;

  SELECT
    last_heartbeat_at,
    last_location_at,
    last_socket_pong_at,
    socket_connected,
    last_realtime_seen_at
  INTO dp
  FROM public.driver_presence
  WHERE driver_id = NEW.driver_id;

  v_found := FOUND;
  IF NOT v_found THEN
    v_socket_stale := true;
  ELSE
    v_socket_stale := dp.last_socket_pong_at IS NULL
      OR dp.last_socket_pong_at < (now() - INTERVAL '30 seconds');
  END IF;

  UPDATE public.ride_offers ro
  SET
    delivery_trace = COALESCE(ro.delivery_trace, '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
      'booking_id', ro.trip_id::text,
      'offer_id', ro.id::text,
      'driver_id', ro.driver_id::text,
      'offered_at', ro.offered_at,
      'realtime_fanout_at', now(),
      'driver_last_heartbeat_at', CASE WHEN v_found THEN dp.last_heartbeat_at ELSE NULL END,
      'driver_last_location_at', CASE WHEN v_found THEN dp.last_location_at ELSE NULL END,
      'driver_last_socket_pong_at', CASE WHEN v_found THEN dp.last_socket_pong_at ELSE NULL END,
      'socket_connected_flag', CASE WHEN v_found THEN dp.socket_connected ELSE NULL END,
      'socket_layer_stale_by_pong_rule', v_socket_stale,
      'last_realtime_seen_at', CASE WHEN v_found THEN dp.last_realtime_seen_at ELSE NULL END,
      'trace_version', 1
    )),
    updated_at = now()
  WHERE ro.id = NEW.id;

  PERFORM public.record_booking_delivery(
    NEW.trip_id,
    'socket_sent',
    NEW.driver_id,
    NEW.id,
    'postgres',
    jsonb_strip_nulls(jsonb_build_object('socket_layer_stale_by_pong_rule', v_socket_stale))
  );

  RETURN NEW;
END;
$function$;

-- 5. commit_dispatch_wave: compute shared immutable wave data ONCE before the
--    driver loop (passenger_offer_rating, presets, wave commission, airport,
--    driver net split, annotated preset nets) + LEFT JOIN driver_presence so
--    delivery_trace is stamped on INSERT without a follow-up UPDATE.
CREATE OR REPLACE FUNCTION public.commit_dispatch_wave(
  p_trip_id uuid,
  p_expected_version integer,
  p_offers jsonb,
  p_expires_in_seconds integer DEFAULT 20
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_trip public.trips%ROWTYPE;
  v_now timestamptz := now();
  v_new_version integer;
  v_new_round integer;
  v_inserted_offers jsonb := '[]'::jsonb;
  v_base_pence integer;
  v_preset_result jsonb;
  v_presets_enabled boolean := false;
  v_disabled_reason text := 'unavailable';
  v_max_reduction numeric := 0;
  v_countdown integer;
  v_passenger_rating jsonb := jsonb_build_object('passenger_rating', NULL, 'passenger_rating_count', NULL);
  v_default_wave integer;
  v_wave_base_pct numeric;
  v_wave_reduction_pct numeric;
  v_wave_effective_pct numeric;
  v_airport_known integer;
  v_airport_pence integer;
  v_airport_state text;
  v_other_pence integer;
  v_split jsonb;
  v_wave_net_pence integer := NULL;
  v_wave_display_net integer := NULL;
  v_wave_net_fields jsonb := '{}'::jsonb;
  v_wave_airport_fields jsonb := '{}'::jsonb;
  v_annotated_preset_options jsonb := NULL;
  r RECORD;
BEGIN
  SELECT * INTO v_trip FROM public.trips WHERE id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRIP_NOT_FOUND');
  END IF;

  IF v_trip.trip_version != p_expected_version THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'VERSION_MISMATCH',
      'current_version', v_trip.trip_version,
      'expected_version', p_expected_version
    );
  END IF;

  IF v_trip.status NOT IN ('pending', 'searching', 'offered', 'searching_new_driver') THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'INVALID_TRIP_STATE',
      'current_status', v_trip.status
    );
  END IF;

  -- Compute shared immutable wave data ONCE per wave (replaces N× trigger lookups)
  BEGIN
    v_passenger_rating := public.passenger_offer_rating(v_trip.passenger_id);
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG '[commit_dispatch_wave] passenger_offer_rating failed trip_id=% err=%', p_trip_id, SQLERRM;
    v_passenger_rating := jsonb_build_object('passenger_rating', NULL, 'passenger_rating_count', NULL);
  END;

  BEGIN
    v_preset_result := public.compute_ride_offer_preset_options(v_trip);
    v_presets_enabled := COALESCE((v_preset_result->>'ok')::boolean, false)
      AND jsonb_typeof(v_preset_result->'preset_options') = 'array'
      AND COALESCE(jsonb_array_length(v_preset_result->'preset_options'), 0) = 3;
    v_disabled_reason := COALESCE(v_preset_result->>'reason', 'unavailable');
  EXCEPTION WHEN OTHERS THEN
    v_preset_result := jsonb_build_object('ok', false, 'reason', 'preset_compute_failed');
    v_presets_enabled := false;
    v_disabled_reason := 'preset_compute_failed';
    RAISE LOG '[commit_dispatch_wave] preset compute failed trip_id=% err=%', p_trip_id, SQLERRM;
  END;

  IF v_presets_enabled THEN
    v_base_pence := (v_preset_result->>'base_pence')::integer;
  ELSE
    v_base_pence := public.trip_negotiation_base_fare_pence(v_trip);
  END IF;

  v_countdown := NULLIF((v_preset_result->>'countdown_seconds')::integer, 0);

  v_new_version := v_trip.trip_version + 1;
  SELECT MAX(NULLIF((x->>'broadcast_round')::integer, 0))
    INTO v_new_round
  FROM jsonb_array_elements(COALESCE(p_offers, '[]'::jsonb)) AS x;
  IF v_new_round IS NULL OR v_new_round < 1 THEN
    v_new_round := COALESCE(v_trip.current_broadcast_round, 0) + 1;
  END IF;
  v_max_reduction := COALESCE(v_trip.max_wave_commission_reduction_percent, 0);

  v_default_wave := (((v_new_round - 1) % 3) + 1);
  IF v_default_wave < 1 OR v_default_wave > 3 THEN
    v_default_wave := 1;
  END IF;

  SELECT wc.base_percent, wc.reduction_percent, wc.effective_percent
    INTO v_wave_base_pct, v_wave_reduction_pct, v_wave_effective_pct
  FROM public.resolve_wave_commission_percent(v_default_wave, 0) AS wc;

  v_airport_known := public.offer_resolve_airport_pence(v_trip);
  v_airport_pence := COALESCE(v_airport_known, 0);
  v_airport_state := CASE
    WHEN v_airport_known IS NULL THEN 'unknown'
    WHEN v_airport_known > 0 THEN 'present'
    ELSE 'zero'
  END;
  v_other_pence := GREATEST(0, COALESCE(v_trip.other_pass_through_charges_pence, 0));

  IF v_base_pence IS NOT NULL AND v_base_pence > 0 THEN
    v_split := public.offer_driver_net_split_for_trip(
      v_trip, v_base_pence, v_airport_pence, v_other_pence, v_wave_effective_pct, v_wave_base_pct
    );
    v_airport_pence := (v_split->>'airport_pence')::int;
    v_other_pence := (v_split->>'other_pass_through_pence')::int;
    v_wave_net_pence := (v_split->>'net_pence')::int;
    v_wave_display_net := (v_split->>'display_net_pence')::int;
    IF v_wave_net_pence IS NOT NULL AND v_wave_net_pence > 0 THEN
      v_wave_net_fields := jsonb_build_object(
        'driver_net_fare_pence', v_wave_display_net,
        'driver_earnings_pence', v_wave_display_net,
        'driver_net_preview_pence', v_wave_display_net,
        'driver_journey_net_pence', (v_split->>'display_journey_net_pence')::int,
        'final_trip_fare_pence', v_base_pence,
        'trip_fare_pence', v_base_pence,
        'currency', 'gbp',
        'currency_code', 'gbp',
        'commission_percent', v_wave_effective_pct,
        'effective_commission_percent', v_wave_effective_pct,
        'wave_commission_reduction_percent', v_wave_reduction_pct,
        'base_commission_percent', v_wave_base_pct,
        'platform_commission_pence', CASE WHEN COALESCE((v_split->>'locked_promotion_pence')::int, 0) > 0 THEN (v_split->>'commission_pence')::int ELSE GREATEST(0, v_base_pence - v_wave_net_pence) END
      );
    END IF;
  END IF;

  v_wave_airport_fields := jsonb_build_object('airport_charge_state', v_airport_state);
  IF v_airport_state = 'present' THEN
    v_wave_airport_fields := v_wave_airport_fields || jsonb_build_object(
      'airport_charge_pence', v_airport_pence,
      'route_extra_items', jsonb_build_array(
        jsonb_build_object(
          'type', 'airport',
          'label', 'Airport',
          'amount_pence', v_airport_pence
        )
      )
    );
  ELSIF v_airport_state = 'zero' THEN
    v_wave_airport_fields := v_wave_airport_fields || jsonb_build_object('airport_charge_pence', 0);
  END IF;

  IF v_presets_enabled THEN
    v_annotated_preset_options := public.offer_annotate_preset_nets(
      v_preset_result->'preset_options', v_airport_pence, v_other_pence, v_wave_effective_pct
    );
  END IF;

  -- Signal to tr_stamp_offer_presets_fn and tr_ride_offer_delivery_trace inside
  -- this SECURITY DEFINER scope ONLY that wave-level presets and delivery_trace
  -- were authoritatively pre-computed for p_trip_id. Reset immediately after the
  -- loop (including on exception) so standalone/nested inserts never reuse it.
  BEGIN
    PERFORM set_config('onecab.dispatch_wave_precomputed_trip', p_trip_id::text, true);

    UPDATE public.trips
    SET
      status = 'offered',
      dispatch_status = 'broadcasting',
      current_broadcast_round = v_new_round,
      trip_version = v_new_version,
      updated_at = v_now
    WHERE id = p_trip_id;

    FOR r IN
      SELECT
        (x->>'driver_id')::uuid AS driver_id,
        coalesce((x->>'is_stacked')::boolean, false) AS is_stacked,
        coalesce((x->>'expires_at')::timestamptz, v_now + (p_expires_in_seconds || ' seconds')::interval) AS expires_at,
        (x->>'distance_meters')::integer AS distance_meters,
        (x->>'offer_options')::jsonb AS offer_options,
        (x->>'offer_snapshot')::jsonb AS offer_snapshot,
        NULLIF((x->>'dispatch_wave')::integer, 0) AS dispatch_wave,
        NULLIF((x->>'dispatch_round')::integer, 0) AS dispatch_round,
        NULLIF((x->>'base_commission_percent')::numeric, NULL) AS base_commission_percent,
        NULLIF((x->>'wave_commission_reduction_percent')::numeric, NULL) AS wave_commission_reduction_percent,
        NULLIF((x->>'effective_commission_percent')::numeric, NULL) AS effective_commission_percent,
        NULLIF((x->>'offered_driver_net_pence')::integer, NULL) AS offered_driver_net_pence,
        NULLIF((x->>'broadcast_round')::integer, 0) AS broadcast_round,
        (dp.driver_id IS NOT NULL) AS dp_found,
        dp.last_heartbeat_at AS dp_last_heartbeat_at,
        dp.last_location_at AS dp_last_location_at,
        dp.last_socket_pong_at AS dp_last_socket_pong_at,
        dp.socket_connected AS dp_socket_connected,
        dp.last_realtime_seen_at AS dp_last_realtime_seen_at
      FROM jsonb_array_elements(p_offers) AS x
      LEFT JOIN public.driver_presence dp
        ON dp.driver_id = (x->>'driver_id')::uuid
    LOOP
      IF EXISTS (
        SELECT 1 FROM public.drivers
        WHERE id = r.driver_id
          AND public.driver_eligible_for_new_work_invitation(id)
          AND (current_trip_id IS NULL OR r.is_stacked = true)
      ) THEN
        DECLARE
          v_offer_id uuid;
          v_insert_offer_options jsonb;
          v_insert_offer_snapshot jsonb;
          v_wave integer;
          v_dround integer;
          v_ins_base_pct numeric;
          v_ins_red_pct numeric;
          v_ins_eff_pct numeric;
          v_ins_net_pence integer;
          v_socket_stale boolean;
          v_pre_trace jsonb;
        BEGIN
          v_insert_offer_options := r.offer_options;
          v_insert_offer_snapshot := COALESCE(r.offer_snapshot, '{}'::jsonb) || v_passenger_rating;
          v_wave := COALESCE(r.dispatch_wave, v_default_wave);
          IF v_wave < 1 OR v_wave > 3 THEN
            v_wave := 1;
          END IF;
          v_dround := COALESCE(
            r.dispatch_round,
            (FLOOR((v_new_round - 1)::numeric / 3) + 1)::integer
          );

          IF r.is_stacked THEN
            v_ins_base_pct := r.base_commission_percent;
            v_ins_red_pct := r.wave_commission_reduction_percent;
            v_ins_eff_pct := r.effective_commission_percent;
            v_ins_net_pence := r.offered_driver_net_pence;
            v_insert_offer_options := NULL;
            v_insert_offer_snapshot := (v_insert_offer_snapshot - 'preset_options' - 'presetFareOffers') || jsonb_build_object(
              'preset_options', '[]'::jsonb,
              'presets_enabled', false,
              'countdown_auto_select', false,
              'negotiationAllowed', false,
              'negotiationDisabled', true,
              'negotiationLocked', true
            );
          ELSIF v_wave = v_default_wave THEN
            v_ins_base_pct := v_wave_base_pct;
            v_ins_red_pct := v_wave_reduction_pct;
            v_ins_eff_pct := v_wave_effective_pct;
            v_ins_net_pence := COALESCE(v_wave_net_pence, r.offered_driver_net_pence);

            IF v_presets_enabled THEN
              v_insert_offer_options := COALESCE(
                CASE
                  WHEN v_insert_offer_options IS NOT NULL
                   AND jsonb_typeof(v_insert_offer_options) = 'array'
                   AND COALESCE(jsonb_array_length(v_insert_offer_options), 0) = 3
                  THEN v_insert_offer_options
                  ELSE v_preset_result->'offer_options'
                END,
                v_preset_result->'offer_options'
              );
              v_insert_offer_snapshot := v_insert_offer_snapshot
                || jsonb_build_object(
                  'baseFarePence', v_base_pence,
                  'preset_options', v_annotated_preset_options,
                  'presets_enabled', true,
                  'countdown_auto_select', false,
                  'countdown_seconds', v_countdown,
                  'presetCountdownSeconds', v_countdown,
                  'negotiationAllowed', true
                )
                || v_wave_net_fields
                || v_wave_airport_fields;
            ELSIF COALESCE(v_base_pence, 0) > 0 THEN
              v_insert_offer_options := NULL;
              v_insert_offer_snapshot := (v_insert_offer_snapshot - 'preset_options' - 'presetFareOffers')
                || jsonb_build_object(
                  'baseFarePence', v_base_pence,
                  'preset_options', '[]'::jsonb,
                  'presets_enabled', false,
                  'countdown_auto_select', false,
                  'preset_disabled_reason', v_disabled_reason
                )
                || v_wave_net_fields
                || v_wave_airport_fields;
            END IF;
          ELSE
            v_ins_base_pct := r.base_commission_percent;
            v_ins_red_pct := r.wave_commission_reduction_percent;
            v_ins_eff_pct := r.effective_commission_percent;
            v_ins_net_pence := r.offered_driver_net_pence;
          END IF;

          IF v_ins_red_pct IS NOT NULL THEN
            v_max_reduction := GREATEST(v_max_reduction, v_ins_red_pct);
          ELSIF r.wave_commission_reduction_percent IS NOT NULL THEN
            v_max_reduction := GREATEST(v_max_reduction, r.wave_commission_reduction_percent);
          END IF;

          v_socket_stale := (NOT r.dp_found)
            OR r.dp_last_socket_pong_at IS NULL
            OR r.dp_last_socket_pong_at < (v_now - INTERVAL '30 seconds');

          v_pre_trace := jsonb_strip_nulls(jsonb_build_object(
            'booking_id', p_trip_id::text,
            'driver_id', r.driver_id::text,
            'offered_at', v_now,
            'realtime_fanout_at', v_now,
            'driver_last_heartbeat_at', CASE WHEN r.dp_found THEN r.dp_last_heartbeat_at ELSE NULL END,
            'driver_last_location_at', CASE WHEN r.dp_found THEN r.dp_last_location_at ELSE NULL END,
            'driver_last_socket_pong_at', CASE WHEN r.dp_found THEN r.dp_last_socket_pong_at ELSE NULL END,
            'socket_connected_flag', CASE WHEN r.dp_found THEN r.dp_socket_connected ELSE NULL END,
            'socket_layer_stale_by_pong_rule', v_socket_stale,
            'last_realtime_seen_at', CASE WHEN r.dp_found THEN r.dp_last_realtime_seen_at ELSE NULL END,
            'trace_version', 1
          ));

          INSERT INTO public.ride_offers (
            trip_id,
            driver_id,
            is_stacked,
            expires_at,
            broadcast_round,
            dispatch_wave,
            dispatch_round,
            base_commission_percent,
            wave_commission_reduction_percent,
            effective_commission_percent,
            offered_driver_net_pence,
            status,
            distance_meters,
            offer_options,
            offer_snapshot,
            delivery_trace,
            created_at,
            updated_at
          ) VALUES (
            p_trip_id,
            r.driver_id,
            r.is_stacked,
            r.expires_at,
            COALESCE(r.broadcast_round, v_new_round),
            v_wave,
            v_dround,
            v_ins_base_pct,
            v_ins_red_pct,
            v_ins_eff_pct,
            v_ins_net_pence,
            'pending',
            r.distance_meters,
            v_insert_offer_options,
            v_insert_offer_snapshot,
            v_pre_trace,
            v_now,
            v_now
          )
          RETURNING id INTO v_offer_id;

          INSERT INTO public.dispatch_jobs (
            offer_id,
            driver_id,
            trip_id,
            status,
            run_at,
            payload
          ) VALUES (
            v_offer_id,
            r.driver_id,
            p_trip_id,
            'pending',
            v_now + interval '4 seconds',
            jsonb_build_object('reminder_index', 1, 'platform_type', 'combined')
          );

          v_inserted_offers := v_inserted_offers || jsonb_build_object(
            'offer_id', v_offer_id,
            'driver_id', r.driver_id,
            'baseFarePence', COALESCE((v_insert_offer_snapshot->>'baseFarePence')::integer, null),
            'presets_enabled', COALESCE((v_insert_offer_snapshot->>'presets_enabled')::boolean, false),
            'effective_commission_percent', v_ins_eff_pct,
            'offered_driver_net_pence', v_ins_net_pence
          );
        END;
      END IF;
    END LOOP;

    PERFORM set_config('onecab.dispatch_wave_precomputed_trip', '', true);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('onecab.dispatch_wave_precomputed_trip', '', true);
    RAISE;
  END;

  UPDATE public.trips
  SET
    max_wave_commission_reduction_percent = GREATEST(
      COALESCE(max_wave_commission_reduction_percent, 0),
      v_max_reduction
    ),
    updated_at = v_now
  WHERE id = p_trip_id;

  RETURN jsonb_build_object(
    'success', true,
    'new_version', v_new_version,
    'new_round', v_new_round,
    'inserted_offers', v_inserted_offers,
    'base_pence', v_base_pence,
    'presets_enabled', v_presets_enabled,
    'preset_reason', CASE WHEN v_presets_enabled THEN null ELSE v_disabled_reason END
  );
END;
$function$;
