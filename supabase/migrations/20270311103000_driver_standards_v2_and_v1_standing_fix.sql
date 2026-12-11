-- =============================================================================
-- Option A: Driver Standards v2 RPC + Legacy-Safe v1 Standing Fix
--
-- 1) Adds public.get_driver_standards_v2(uuid, integer) with all verified fixes:
--    - per-trip deduplicated acceptance (excluding revoked & unpresented/non_driver_fault)
--    - measured-only on-time arrival (scheduled_at + 300s / instant ETA + 300s; NULL if < 5)
--    - authoritative journey-start pickup reliability (driver_started_journey_to_pickup_at only;
--      commitment warnings kept separate; NULL if < 5)
--    - >= 50% coverage guard on timing warning banners
--    - up to 3 most recent reviewed recognised-tag feedback entries (no customer PII, no raw free text)
--    - identical driver / Admin / service_role access control & EXECUTE grants as v1
--
-- 2) Updates public.get_driver_standards(uuid, integer) (v1) ONLY with the
--    corrected acceptance calculation and derived driver_status so older Driver
--    builds preserve their exact existing timing payload (avoiding false
--    "Needs Work" badges on NULL rates and 16/34 denominator mismatches).
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_driver_standards(p_driver_id uuid, p_period_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_authorized boolean := false;
  v_period_days integer;
  v_period_start timestamptz;
  v_period_end timestamptz := now();
  v_rating_window constant integer := 50;
  v_min_offers constant integer := 5;
  v_min_accepted_trips constant integer := 5;
  v_pickup_prompt_seconds constant integer := 300;
  v_on_time_grace_seconds constant integer := 300;

  v_total_offers integer := 0;
  v_accepted_offers integer := 0;
  v_accepted_trips integer := 0;
  v_completed_trips integer := 0;
  v_driver_cancelled_trips integer := 0;
  v_pickup_reliable_trips integer := 0;
  v_on_time_arrivals integer := 0;

  v_acceptance_rate numeric;
  v_cancellation_rate numeric;
  v_completion_rate numeric;
  v_pickup_reliability_rate numeric;
  v_on_time_arrival_rate numeric;

  v_average_rating numeric := 0;
  v_rating_count integer := 0;
  v_rating_breakdown jsonb := '{}'::jsonb;
  v_customer_feedback_tags jsonb := '[]'::jsonb;
  v_performance_trend jsonb := '[]'::jsonb;
  v_recent_activity jsonb := '[]'::jsonb;
  v_commitment_warnings jsonb := '[]'::jsonb;
  v_commitment_warning_count integer := 0;

  v_driver_status text := 'needs_improvement';
  v_warning_banner jsonb := NULL;
  v_last_updated_at timestamptz;
BEGIN
  IF v_user_id IS NULL AND COALESCE(auth.jwt() ->> 'role', '') <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  v_period_days := GREATEST(1, LEAST(COALESCE(p_period_days, 30), 365));
  v_period_start := v_period_end - (v_period_days || ' days')::interval;

  SELECT EXISTS (
    SELECT 1 FROM public.drivers d WHERE d.id = p_driver_id AND d.user_id = v_user_id
  ) OR public.has_role(v_user_id, 'admin'::app_role)
  OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  INTO v_authorized;

  IF NOT v_authorized THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.drivers d WHERE d.id = p_driver_id) THEN
    RAISE EXCEPTION 'Driver not found' USING ERRCODE = 'P0002';
  END IF;

  -- Offer acceptance (period window by offered_at).
  -- Excludes revoked offers and technical non_driver_fault outcomes; requires a
  -- presentation signal for expired offers; counts each eligible trip once per
  -- driver with acceptance taking precedence over earlier declines/expiries.
  WITH eligible_offers AS (
    SELECT
      ro.trip_id,
      ro.status
    FROM public.ride_offers ro
    WHERE ro.driver_id = p_driver_id
      AND ro.offered_at >= v_period_start
      AND ro.offered_at < v_period_end
      AND COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'
      AND ro.status IN ('accepted', 'declined', 'expired')
      AND (
        ro.status IN ('accepted', 'declined')
        OR ro.delivered_at IS NOT NULL
        OR ro.ack_at IS NOT NULL
        OR ro.delivery_phase IN ('delivered', 'rendered', 'acknowledged', 'presented')
      )
  ),
  per_trip AS (
    SELECT
      trip_id,
      BOOL_OR(status = 'accepted') AS has_accept
    FROM eligible_offers
    GROUP BY trip_id
  )
  SELECT
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE has_accept)::integer
  INTO v_total_offers, v_accepted_offers
  FROM per_trip;

  -- Accepted trips in period (by offer accept time).
  WITH accepted AS (
    SELECT
      ro.id AS offer_id,
      ro.trip_id,
      ro.responded_at AS accepted_at,
      ro.eta_seconds,
      t.started_at,
      t.status AS trip_status,
      COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) AS pickup_at,
      (
        t.status = 'completed'
      ) AS is_completed,
      (
        t.cancel_reason IN (
          'driver_cancelled',
          'driver_cancelled_before_pickup',
          'driver_cancelled_negotiation'
        )
        OR t.cancelled_by = 'driver'
        OR t.cancelled_by_role = 'driver'
        OR t.status = 'driver_cancelled'
      ) AS is_driver_cancelled,
      (
        COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at) IS NOT NULL
        AND ro.responded_at IS NOT NULL
        AND EXTRACT(EPOCH FROM (
          COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at) - ro.responded_at
        )) <= v_pickup_prompt_seconds
        AND NOT EXISTS (
          SELECT 1 FROM public.driver_commitment_warnings dcw
          WHERE dcw.trip_id = ro.trip_id
        )
      ) AS started_promptly,
      (
        COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
        AND ro.eta_seconds IS NOT NULL
        AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
          <= (
            COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at, ro.responded_at)
            + (ro.eta_seconds * INTERVAL '1 second')
            + (v_on_time_grace_seconds * INTERVAL '1 second')
          )
      ) AS arrived_on_time
    FROM public.ride_offers ro
    INNER JOIN public.trips t ON t.id = ro.trip_id
    LEFT JOIN public.trip_stops ts
      ON ts.trip_id = t.id AND ts.type = 'pickup' AND ts.stop_index = 0
    WHERE ro.driver_id = p_driver_id
      AND ro.status = 'accepted'
      AND ro.responded_at >= v_period_start
      AND ro.responded_at < v_period_end
  )
  SELECT
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE is_completed)::integer,
    COUNT(*) FILTER (WHERE is_driver_cancelled)::integer,
    COUNT(*) FILTER (WHERE started_promptly)::integer,
    COUNT(*) FILTER (WHERE arrived_on_time)::integer
  INTO
    v_accepted_trips,
    v_completed_trips,
    v_driver_cancelled_trips,
    v_pickup_reliable_trips,
    v_on_time_arrivals
  FROM accepted;

  IF v_total_offers >= v_min_offers THEN
    v_acceptance_rate := ROUND((v_accepted_offers::numeric / v_total_offers::numeric) * 100, 1);
  END IF;

  IF v_accepted_trips >= v_min_accepted_trips THEN
    v_cancellation_rate := ROUND((v_driver_cancelled_trips::numeric / v_accepted_trips::numeric) * 100, 1);
    v_completion_rate := ROUND((v_completed_trips::numeric / v_accepted_trips::numeric) * 100, 1);
    v_pickup_reliability_rate := ROUND((v_pickup_reliable_trips::numeric / v_accepted_trips::numeric) * 100, 1);
    v_on_time_arrival_rate := ROUND((v_on_time_arrivals::numeric / v_accepted_trips::numeric) * 100, 1);
  END IF;

  -- Customer rating: last 50 completed-trip ratings (not limited to period).
  WITH recent_ratings AS (
    SELECT rf.rating, rf.comment, rf.created_at
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.rating BETWEEN 1 AND 5
      AND rf.status IS DISTINCT FROM 'flagged'
    ORDER BY rf.created_at DESC
    LIMIT v_rating_window
  )
  SELECT
    COUNT(*)::integer,
    COALESCE(ROUND(AVG(rating)::numeric, 2), 0)
  INTO v_rating_count, v_average_rating
  FROM recent_ratings;

  WITH recent_ratings AS (
    SELECT rf.rating
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.rating BETWEEN 1 AND 5
      AND rf.status IS DISTINCT FROM 'flagged'
    ORDER BY rf.created_at DESC
    LIMIT v_rating_window
  )
  SELECT COALESCE(jsonb_object_agg(star::text, cnt), '{}'::jsonb)
  INTO v_rating_breakdown
  FROM (
    SELECT s.star, COALESCE(c.cnt, 0) AS cnt
    FROM generate_series(1, 5) AS s(star)
    LEFT JOIN (
      SELECT rating AS star, COUNT(*)::integer AS cnt
      FROM recent_ratings
      GROUP BY rating
    ) c ON c.star = s.star
    ORDER BY s.star DESC
  ) dist;

  -- Customer feedback tags (period window, real tags only).
  WITH feedback_in_period AS (
    SELECT rf.rating, rf.comment
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.created_at >= v_period_start
      AND rf.created_at < v_period_end
      AND rf.rating BETWEEN 1 AND 5
  ),
  tag_rows AS (
    SELECT
      CASE btrim(tag.token)
        WHEN 'Great service' THEN 'Excellent service'
        WHEN 'Clean car' THEN 'Clean car'
        WHEN 'Good route' THEN 'Smooth journey'
        WHEN 'Punctual' THEN 'Punctual arrival'
        WHEN 'Safe driving' THEN 'Safe driving'
        WHEN 'Driver behaviour' THEN 'Communication issues'
        WHEN 'Pickup issue' THEN 'Late pickup'
        WHEN 'Unsafe driving' THEN 'Unsafe driving'
        WHEN 'Car quality' THEN 'Vehicle quality'
        WHEN 'Overcharged' THEN 'Fare concerns'
        WHEN 'Safety concern' THEN 'Safety concerns'
        WHEN 'Off-app payment request' THEN 'Payment process'
        WHEN 'Bad odour' THEN 'Vehicle cleanliness'
        WHEN 'Car cleanliness' THEN 'Vehicle cleanliness'
        ELSE btrim(tag.token)
      END AS tag_label,
      COUNT(*)::integer AS cnt
    FROM feedback_in_period f
    CROSS JOIN LATERAL (
      SELECT unnest(
        string_to_array(
          CASE
            WHEN f.comment IS NULL OR btrim(f.comment) = '' THEN ''
            WHEN position(' — ' IN f.comment) > 0 THEN split_part(f.comment, ' — ', 1)
            ELSE f.comment
          END,
          ','
        )
      ) AS token
    ) tag
    WHERE btrim(tag.token) <> ''
      AND btrim(tag.token) = ANY (ARRAY[
        'Great service', 'Clean car', 'Good route', 'Punctual', 'Safe driving',
        'Unsafe driving', 'Driver behaviour', 'Car quality', 'Overcharged',
        'Safety concern', 'Pickup issue', 'Off-app payment request', 'Bad odour', 'Car cleanliness'
      ])
    GROUP BY 1
  )
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object('tag', tag_label, 'count', cnt) ORDER BY cnt DESC),
    '[]'::jsonb
  )
  INTO v_customer_feedback_tags
  FROM tag_rows;

  -- Performance trend buckets.
  IF v_period_days <= 30 THEN
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('day', v_period_start),
        date_trunc('day', v_period_end - INTERVAL '1 day'),
        INTERVAL '1 day'
      ) AS bucket_start
    ),
    daily AS (
      SELECT
        b.bucket_start,
        COUNT(ro.id)::integer AS total_offers,
        COUNT(ro.id) FILTER (WHERE ro.status = 'accepted')::integer AS accepted_offers,
        COUNT(ro.id) FILTER (
          WHERE ro.status = 'accepted'
            AND COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at) IS NOT NULL
            AND ro.responded_at IS NOT NULL
            AND EXTRACT(EPOCH FROM (
              COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at) - ro.responded_at
            )) <= v_pickup_prompt_seconds
            AND NOT EXISTS (
              SELECT 1 FROM public.driver_commitment_warnings dcw
              WHERE dcw.trip_id = ro.trip_id
            )
        )::integer AS pickup_reliable,
        COUNT(ro.id) FILTER (
          WHERE ro.status = 'accepted'
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
            AND ro.eta_seconds IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
              <= (
                COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at, ro.responded_at)
                + (ro.eta_seconds * INTERVAL '1 second')
                + (v_on_time_grace_seconds * INTERVAL '1 second')
              )
        )::integer AS on_time,
        COUNT(ro.id) FILTER (
          WHERE ro.status = 'accepted'
            AND (
              t.cancel_reason IN (
                'driver_cancelled',
                'driver_cancelled_before_pickup',
                'driver_cancelled_negotiation'
              )
              OR t.cancelled_by = 'driver'
              OR t.cancelled_by_role = 'driver'
              OR t.status = 'driver_cancelled'
            )
        )::integer AS driver_cancelled
      FROM buckets b
      LEFT JOIN public.ride_offers ro
        ON ro.driver_id = p_driver_id
       AND ro.responded_at >= b.bucket_start
       AND ro.responded_at < b.bucket_start + INTERVAL '1 day'
       AND COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'
      LEFT JOIN public.trips t ON t.id = ro.trip_id
      LEFT JOIN public.trip_stops ts
        ON ts.trip_id = t.id AND ts.type = 'pickup' AND ts.stop_index = 0
      GROUP BY b.bucket_start
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'date', to_char(bucket_start, 'YYYY-MM-DD'),
          'acceptance_rate',
            CASE WHEN total_offers >= 3
              THEN ROUND((accepted_offers::numeric / total_offers::numeric) * 100, 1)
              ELSE NULL END,
          'pickup_reliability_rate',
            CASE WHEN accepted_offers >= 3
              THEN ROUND((pickup_reliable::numeric / accepted_offers::numeric) * 100, 1)
              ELSE NULL END,
          'on_time_arrival_rate',
            CASE WHEN accepted_offers >= 3
              THEN ROUND((on_time::numeric / accepted_offers::numeric) * 100, 1)
              ELSE NULL END,
          'cancellation_rate',
            CASE WHEN accepted_offers >= 3
              THEN ROUND((driver_cancelled::numeric / accepted_offers::numeric) * 100, 1)
              ELSE NULL END
        )
        ORDER BY bucket_start
      ),
      '[]'::jsonb
    )
    INTO v_performance_trend
    FROM daily;
  ELSE
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('week', v_period_start),
        date_trunc('week', v_period_end),
        INTERVAL '1 week'
      ) AS bucket_start
    ),
    weekly AS (
      SELECT
        b.bucket_start,
        COUNT(ro.id)::integer AS total_offers,
        COUNT(ro.id) FILTER (WHERE ro.status = 'accepted')::integer AS accepted_offers,
        COUNT(ro.id) FILTER (
          WHERE ro.status = 'accepted'
            AND COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at) IS NOT NULL
            AND ro.responded_at IS NOT NULL
            AND EXTRACT(EPOCH FROM (
              COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at) - ro.responded_at
            )) <= v_pickup_prompt_seconds
            AND NOT EXISTS (
              SELECT 1 FROM public.driver_commitment_warnings dcw
              WHERE dcw.trip_id = ro.trip_id
            )
        )::integer AS pickup_reliable,
        COUNT(ro.id) FILTER (
          WHERE ro.status = 'accepted'
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
            AND ro.eta_seconds IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
              <= (
                COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at, ro.responded_at)
                + (ro.eta_seconds * INTERVAL '1 second')
                + (v_on_time_grace_seconds * INTERVAL '1 second')
              )
        )::integer AS on_time,
        COUNT(ro.id) FILTER (
          WHERE ro.status = 'accepted'
            AND (
              t.cancel_reason IN (
                'driver_cancelled',
                'driver_cancelled_before_pickup',
                'driver_cancelled_negotiation'
              )
              OR t.cancelled_by = 'driver'
              OR t.cancelled_by_role = 'driver'
              OR t.status = 'driver_cancelled'
            )
        )::integer AS driver_cancelled
      FROM buckets b
      LEFT JOIN public.ride_offers ro
        ON ro.driver_id = p_driver_id
       AND ro.responded_at >= b.bucket_start
       AND ro.responded_at < b.bucket_start + INTERVAL '1 week'
       AND COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'
      LEFT JOIN public.trips t ON t.id = ro.trip_id
      LEFT JOIN public.trip_stops ts
        ON ts.trip_id = t.id AND ts.type = 'pickup' AND ts.stop_index = 0
      GROUP BY b.bucket_start
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'date', to_char(bucket_start, 'YYYY-MM-DD'),
          'acceptance_rate',
            CASE WHEN total_offers >= 3
              THEN ROUND((accepted_offers::numeric / total_offers::numeric) * 100, 1)
              ELSE NULL END,
          'pickup_reliability_rate',
            CASE WHEN accepted_offers >= 3
              THEN ROUND((pickup_reliable::numeric / accepted_offers::numeric) * 100, 1)
              ELSE NULL END,
          'on_time_arrival_rate',
            CASE WHEN accepted_offers >= 3
              THEN ROUND((on_time::numeric / accepted_offers::numeric) * 100, 1)
              ELSE NULL END,
          'cancellation_rate',
            CASE WHEN accepted_offers >= 3
              THEN ROUND((driver_cancelled::numeric / accepted_offers::numeric) * 100, 1)
              ELSE NULL END
        )
        ORDER BY bucket_start
      ),
      '[]'::jsonb
    )
    INTO v_performance_trend
    FROM weekly;
  END IF;

  -- Recent performance activity.
  WITH activity AS (
    SELECT t.completed_at AS at, 'trip_completed'::text AS kind, 'Trip completed'::text AS label
    FROM public.trips t
    WHERE t.driver_id = p_driver_id
      AND t.status = 'completed'
      AND t.completed_at >= v_period_start
      AND t.completed_at < v_period_end

    UNION ALL

    SELECT rf.created_at AS at,
      'new_rating'::text AS kind,
      ('New ' || rf.rating::text || ' star rating')::text AS label
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.created_at >= v_period_start
      AND rf.created_at < v_period_end

    UNION ALL

    SELECT COALESCE(t.cancelled_at, t.updated_at) AS at,
      'trip_cancelled'::text AS kind,
      'Trip cancelled by driver'::text AS label
    FROM public.trips t
    WHERE t.driver_id = p_driver_id
      AND (
        t.cancel_reason IN (
          'driver_cancelled',
          'driver_cancelled_before_pickup',
          'driver_cancelled_negotiation'
        )
        OR t.cancelled_by = 'driver'
        OR t.cancelled_by_role = 'driver'
        OR t.status = 'driver_cancelled'
      )
      AND COALESCE(t.cancelled_at, t.updated_at) >= v_period_start
      AND COALESCE(t.cancelled_at, t.updated_at) < v_period_end

    UNION ALL

    SELECT cw.created_at AS at,
      'commitment_warning'::text AS kind,
      ('Commitment warning: ' || cw.message)::text AS label
    FROM public.driver_commitment_warnings cw
    WHERE cw.driver_id = p_driver_id
      AND cw.created_at >= v_period_start
      AND cw.created_at < v_period_end
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'at', at,
        'kind', kind,
        'label', label
      )
      ORDER BY at DESC
    ),
    '[]'::jsonb
  )
  INTO v_recent_activity
  FROM (SELECT * FROM activity ORDER BY at DESC LIMIT 20) recent;

  SELECT COUNT(*)::integer
  INTO v_commitment_warning_count
  FROM public.driver_commitment_warnings cw
  WHERE cw.driver_id = p_driver_id
    AND cw.created_at >= v_period_start
    AND cw.created_at < v_period_end;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'at', cw.created_at,
        'warning_type', cw.warning_type,
        'message', cw.message,
        'trip_id', cw.trip_id
      )
      ORDER BY cw.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_commitment_warnings
  FROM (
    SELECT created_at, warning_type, message, trip_id
    FROM public.driver_commitment_warnings
    WHERE driver_id = p_driver_id
      AND created_at >= v_period_start
      AND created_at < v_period_end
    ORDER BY created_at DESC
    LIMIT 20
  ) cw;

  -- Driver status thresholds.
  IF v_rating_count >= 1
     AND v_accepted_trips >= v_min_accepted_trips
     AND v_total_offers >= v_min_offers THEN
    IF v_cancellation_rate > 15
       OR v_average_rating < 4.0
       OR v_acceptance_rate < 70 THEN
      v_driver_status := 'at_risk';
    ELSIF v_average_rating >= 4.8
      AND v_cancellation_rate <= 7
      AND v_acceptance_rate >= 90 THEN
      v_driver_status := 'excellent';
    ELSIF v_average_rating >= 4.5 AND v_cancellation_rate <= 12 THEN
      v_driver_status := 'good';
    ELSE
      v_driver_status := 'needs_improvement';
    END IF;
  ELSIF v_rating_count = 0 AND v_accepted_trips < v_min_accepted_trips THEN
    v_driver_status := 'needs_improvement';
  END IF;

  -- Smart warning banner (real triggers only).
  IF v_accepted_trips >= v_min_accepted_trips THEN
    IF v_pickup_reliability_rate IS NOT NULL AND v_pickup_reliability_rate < 80 THEN
      v_warning_banner := jsonb_build_object(
        'code', 'heading_to_pickup',
        'title', 'Keep heading to the pickup location',
        'message', 'Customers appreciate drivers who start driving towards the pickup right after accepting.'
      );
    ELSIF v_cancellation_rate IS NOT NULL AND v_cancellation_rate > 12 THEN
      v_warning_banner := jsonb_build_object(
        'code', 'reduce_cancellations',
        'title', 'Reduce cancellations',
        'message', 'High cancellation rates can affect your access to trips and your driver status.'
      );
    ELSIF v_on_time_arrival_rate IS NOT NULL AND v_on_time_arrival_rate < 85 THEN
      v_warning_banner := jsonb_build_object(
        'code', 'improve_arrival',
        'title', 'Improve pickup arrival time',
        'message', 'Arriving within the expected pickup window helps keep customers happy and improves your standards.'
      );
    END IF;
  END IF;

  v_last_updated_at := date_trunc('day', v_period_end);

  RETURN jsonb_build_object(
    'driver_id', p_driver_id,
    'period_days', v_period_days,
    'period_start', v_period_start,
    'period_end', v_period_end,
    'average_rating', CASE WHEN v_rating_count > 0 THEN v_average_rating ELSE NULL END,
    'rating_count', v_rating_count,
    'rating_window_size', v_rating_window,
    'rating_breakdown', v_rating_breakdown,
    'acceptance_rate', v_acceptance_rate,
    'accepted_offers', v_accepted_offers,
    'total_offers', v_total_offers,
    'cancellation_rate', v_cancellation_rate,
    'driver_cancelled_trips', v_driver_cancelled_trips,
    'accepted_trips', v_accepted_trips,
    'completion_rate', v_completion_rate,
    'completed_trips', v_completed_trips,
    'pickup_reliability_rate', v_pickup_reliability_rate,
    'pickup_reliable_trips', v_pickup_reliable_trips,
    'on_time_arrival_rate', v_on_time_arrival_rate,
    'on_time_arrivals', v_on_time_arrivals,
    'customer_feedback_tags', v_customer_feedback_tags,
    'performance_trend', v_performance_trend,
    'recent_activity', v_recent_activity,
    'commitment_warnings', v_commitment_warnings,
    'commitment_warning_count', v_commitment_warning_count,
    'driver_status', v_driver_status,
    'warning_banner', v_warning_banner,
    'last_updated_at', v_last_updated_at,
    'metrics_refresh_note', 'Metrics update every 24 hours',
    'min_offers_for_rates', v_min_offers,
    'min_accepted_trips_for_rates', v_min_accepted_trips
  );
END;
$function$
;

COMMENT ON FUNCTION public.get_driver_standards(uuid, integer) IS
  'Legacy v1 Driver Standards RPC: preserves existing v1 timing response for older clients while applying corrected per-trip acceptance rate and derived overall driver_status.';

-- =============================================================================
-- Driver Standards Metrics & Feedback Accuracy Fix
--
-- Fixes false scores affecting driver standing (audited on MK0007 & MK0006):
--   1. Acceptance rate: exclude revoked offers & non_driver_fault outcomes,
--      require presentation signal for expired offers, deduplicate per trip_id
--      with acceptance taking precedence over earlier declines/expiries.
--   2. On-time arrival: evaluate scheduled trips against scheduled_at + 300s
--      grace and instant trips against recorded pickup ETA + 300s grace; exclude
--      trips with missing timing data from measured denominator and return NULL
--      ("Not enough data yet") when below minimum measured threshold. Report
--      on_time_measured_trips for explicit timing coverage.
--   3. Pickup reliability: measure prompt departure (<= 300s) from acceptance
--      for instant trips (using driver_started_journey_to_pickup_at only — never
--      passenger boarding trips.started_at) and from actionable activation for
--      scheduled trips. Keep commitment warnings separate from prompt-departure
--      counts; report pickup_reliability_measured_trips for timing coverage.
--   4. Passenger feedback: return up to 3 most recent eligible entries in
--      recent_passenger_feedback (no passenger names/IDs), mapping recognised
--      snake_case & Title-Case tags to readable labels. Visibility policy:
--      exclude skipped, dismissed, flagged, and unreviewed low-rating pending
--      reports (eligible = status = 'reviewed' OR rating >= 4).
--   5. Completed trips & cancellations: unchanged rules; all existing JSON keys
--      preserved for full backward compatibility across Admin & Driver clients.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_driver_standards_v2(
  p_driver_id uuid,
  p_period_days integer DEFAULT 30
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_user_id uuid := auth.uid();
  v_authorized boolean := false;
  v_period_days integer;
  v_period_start timestamptz;
  v_period_end timestamptz := now();
  v_rating_window constant integer := 50;
  v_min_offers constant integer := 5;
  v_min_accepted_trips constant integer := 5;
  v_pickup_prompt_seconds constant integer := 300;
  v_on_time_grace_seconds constant integer := 300;

  v_total_offers integer := 0;
  v_accepted_offers integer := 0;
  v_accepted_trips integer := 0;
  v_completed_trips integer := 0;
  v_driver_cancelled_trips integer := 0;
  v_pickup_reliable_trips integer := 0;
  v_pickup_reliability_measured_trips integer := 0;
  v_on_time_arrivals integer := 0;
  v_on_time_measured_trips integer := 0;

  v_acceptance_rate numeric;
  v_cancellation_rate numeric;
  v_completion_rate numeric;
  v_pickup_reliability_rate numeric;
  v_on_time_arrival_rate numeric;

  v_average_rating numeric := 0;
  v_rating_count integer := 0;
  v_rating_breakdown jsonb := '{}'::jsonb;
  v_customer_feedback_tags jsonb := '[]'::jsonb;
  v_recent_passenger_feedback jsonb := '[]'::jsonb;
  v_performance_trend jsonb := '[]'::jsonb;
  v_recent_activity jsonb := '[]'::jsonb;
  v_commitment_warnings jsonb := '[]'::jsonb;
  v_commitment_warning_count integer := 0;

  v_driver_status text := 'needs_improvement';
  v_warning_banner jsonb := NULL;
  v_last_updated_at timestamptz;
BEGIN
  IF v_user_id IS NULL AND COALESCE(auth.jwt() ->> 'role', '') <> 'service_role' THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;

  v_period_days := GREATEST(1, LEAST(COALESCE(p_period_days, 30), 365));
  v_period_start := v_period_end - (v_period_days || ' days')::interval;

  SELECT EXISTS (
    SELECT 1 FROM public.drivers d WHERE d.id = p_driver_id AND d.user_id = v_user_id
  ) OR public.has_role(v_user_id, 'admin'::app_role)
  OR COALESCE(auth.jwt() ->> 'role', '') = 'service_role'
  INTO v_authorized;

  IF NOT v_authorized THEN
    RAISE EXCEPTION 'Forbidden' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.drivers d WHERE d.id = p_driver_id) THEN
    RAISE EXCEPTION 'Driver not found' USING ERRCODE = 'P0002';
  END IF;

  -- 1) Offer acceptance (period window by offered_at).
  -- Excludes revoked offers and technical non_driver_fault outcomes; requires a
  -- presentation signal for expired offers; counts each eligible trip once per
  -- driver with acceptance taking precedence over earlier declines/expiries.
  WITH eligible_offers AS (
    SELECT
      ro.trip_id,
      ro.status
    FROM public.ride_offers ro
    WHERE ro.driver_id = p_driver_id
      AND ro.offered_at >= v_period_start
      AND ro.offered_at < v_period_end
      AND COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'
      AND ro.status IN ('accepted', 'declined', 'expired')
      AND (
        ro.status IN ('accepted', 'declined')
        OR ro.delivered_at IS NOT NULL
        OR ro.ack_at IS NOT NULL
        OR ro.delivery_phase IN ('delivered', 'rendered', 'acknowledged', 'presented')
      )
  ),
  per_trip AS (
    SELECT
      trip_id,
      BOOL_OR(status = 'accepted') AS has_accept
    FROM eligible_offers
    GROUP BY trip_id
  )
  SELECT
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE has_accept)::integer
  INTO v_total_offers, v_accepted_offers
  FROM per_trip;

  -- 2) Accepted trips in period (by offer accept time).
  WITH accepted AS (
    SELECT
      ro.id AS offer_id,
      ro.trip_id,
      ro.responded_at AS accepted_at,
      ro.offered_at,
      ro.eta_seconds,
      t.is_scheduled,
      t.scheduled_at,
      t.status AS trip_status,
      COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) AS pickup_at,
      (t.status = 'completed') AS is_completed,
      (
        t.cancel_reason IN (
          'driver_cancelled',
          'driver_cancelled_before_pickup',
          'driver_cancelled_negotiation'
        )
        OR t.cancelled_by = 'driver'
        OR t.cancelled_by_role = 'driver'
        OR t.status = 'driver_cancelled'
      ) AS is_driver_cancelled,
      -- Prompt departure reference & actual start:
      -- Activation starts the timer for scheduled trips (scheduled_ack_acknowledged_at /
      -- scheduled_jit_activated_at); acceptance starts it for instant trips (ro.responded_at).
      -- Only an authoritative post-activation journey-start timestamp
      -- (t.driver_started_journey_to_pickup_at) qualifies — never activation itself or
      -- passenger boarding (t.started_at). Commitment warnings remain separate.
      t.driver_started_journey_to_pickup_at AS actual_journey_start_at,
      CASE
        WHEN t.is_scheduled THEN COALESCE(t.scheduled_ack_acknowledged_at, t.scheduled_jit_activated_at)
        ELSE ro.responded_at
      END AS prompt_ref_at,
      -- On-time arrival deadline (scheduled_at + grace for scheduled; recorded pickup ETA + grace for instant).
      CASE
        WHEN t.is_scheduled AND t.scheduled_at IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
          THEN t.scheduled_at + (v_on_time_grace_seconds * INTERVAL '1 second')
        WHEN NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
          THEN COALESCE(t.driver_started_journey_to_pickup_at, ro.responded_at)
               + (ro.eta_seconds * INTERVAL '1 second')
               + (v_on_time_grace_seconds * INTERVAL '1 second')
        ELSE NULL
      END AS on_time_deadline_at
    FROM public.ride_offers ro
    INNER JOIN public.trips t ON t.id = ro.trip_id
    LEFT JOIN public.trip_stops ts
      ON ts.trip_id = t.id AND ts.type = 'pickup' AND ts.stop_index = 0
    WHERE ro.driver_id = p_driver_id
      AND ro.status = 'accepted'
      AND ro.responded_at >= v_period_start
      AND ro.responded_at < v_period_end
  )
  SELECT
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE is_completed)::integer,
    COUNT(*) FILTER (WHERE is_driver_cancelled)::integer,
    COUNT(*) FILTER (
      WHERE actual_journey_start_at IS NOT NULL AND prompt_ref_at IS NOT NULL
    )::integer,
    COUNT(*) FILTER (
      WHERE actual_journey_start_at IS NOT NULL
        AND prompt_ref_at IS NOT NULL
        AND EXTRACT(EPOCH FROM (actual_journey_start_at - prompt_ref_at)) <= v_pickup_prompt_seconds
    )::integer,
    COUNT(*) FILTER (WHERE on_time_deadline_at IS NOT NULL)::integer,
    COUNT(*) FILTER (
      WHERE on_time_deadline_at IS NOT NULL AND pickup_at <= on_time_deadline_at
    )::integer
  INTO
    v_accepted_trips,
    v_completed_trips,
    v_driver_cancelled_trips,
    v_pickup_reliability_measured_trips,
    v_pickup_reliable_trips,
    v_on_time_measured_trips,
    v_on_time_arrivals
  FROM accepted;

  IF v_total_offers >= v_min_offers THEN
    v_acceptance_rate := ROUND((v_accepted_offers::numeric / v_total_offers::numeric) * 100, 1);
  END IF;

  IF v_accepted_trips >= v_min_accepted_trips THEN
    v_cancellation_rate := ROUND((v_driver_cancelled_trips::numeric / v_accepted_trips::numeric) * 100, 1);
    v_completion_rate := ROUND((v_completed_trips::numeric / v_accepted_trips::numeric) * 100, 1);
  END IF;

  IF v_pickup_reliability_measured_trips >= v_min_accepted_trips THEN
    v_pickup_reliability_rate := ROUND(
      (v_pickup_reliable_trips::numeric / v_pickup_reliability_measured_trips::numeric) * 100,
      1
    );
  END IF;

  IF v_on_time_measured_trips >= v_min_accepted_trips THEN
    v_on_time_arrival_rate := ROUND(
      (v_on_time_arrivals::numeric / v_on_time_measured_trips::numeric) * 100,
      1
    );
  END IF;

  -- 3) Customer rating: last 50 completed-trip ratings (not limited to period).
  WITH recent_ratings AS (
    SELECT rf.rating, rf.comment, rf.created_at
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.rating BETWEEN 1 AND 5
      AND rf.status IS DISTINCT FROM 'flagged'
    ORDER BY rf.created_at DESC
    LIMIT v_rating_window
  )
  SELECT
    COUNT(*)::integer,
    COALESCE(ROUND(AVG(rating)::numeric, 2), 0)
  INTO v_rating_count, v_average_rating
  FROM recent_ratings;

  WITH recent_ratings AS (
    SELECT rf.rating
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.rating BETWEEN 1 AND 5
      AND rf.status IS DISTINCT FROM 'flagged'
    ORDER BY rf.created_at DESC
    LIMIT v_rating_window
  )
  SELECT COALESCE(jsonb_object_agg(star::text, cnt), '{}'::jsonb)
  INTO v_rating_breakdown
  FROM (
    SELECT s.star, COALESCE(c.cnt, 0) AS cnt
    FROM generate_series(1, 5) AS s(star)
    LEFT JOIN (
      SELECT rating AS star, COUNT(*)::integer AS cnt
      FROM recent_ratings
      GROUP BY rating
    ) c ON c.star = s.star
    ORDER BY s.star DESC
  ) dist;

  -- 4) Eligible passenger feedback (no passenger names, no IDs, no raw free text).
  -- Strict visibility policy: Admin-reviewed entries only (rf.status = 'reviewed'),
  -- excluding skipped, pending, dismissed, and flagged rows. Only recognised
  -- canonical tags are mapped to safe readable labels (no unmoderated free text
  -- pass-through). LIMIT 3 is applied strictly AFTER all eligibility filters.
  WITH mapped_feedback AS (
    SELECT
      rf.rating,
      rf.created_at,
      CASE lower(btrim(
        CASE
          WHEN position(' — ' IN rf.comment) > 0 THEN split_part(rf.comment, ' — ', 1)
          ELSE rf.comment
        END
      ))
        WHEN 'great service' THEN 'Excellent service'
        WHEN 'great_service' THEN 'Excellent service'
        WHEN 'clean car' THEN 'Clean car'
        WHEN 'clean_car' THEN 'Clean car'
        WHEN 'good route' THEN 'Smooth journey'
        WHEN 'good_route' THEN 'Smooth journey'
        WHEN 'punctual' THEN 'Punctual arrival'
        WHEN 'safe driving' THEN 'Safe driving'
        WHEN 'safe_driving' THEN 'Safe driving'
        WHEN 'driver behaviour' THEN 'Driver behaviour'
        WHEN 'driver_behaviour' THEN 'Driver behaviour'
        WHEN 'pickup issue' THEN 'Pickup issue'
        WHEN 'pickup_issue' THEN 'Pickup issue'
        WHEN 'unsafe driving' THEN 'Unsafe driving'
        WHEN 'unsafe_driving' THEN 'Unsafe driving'
        WHEN 'phone_distraction' THEN 'Phone distraction'
        WHEN 'car quality' THEN 'Vehicle quality'
        WHEN 'car_quality' THEN 'Vehicle quality'
        WHEN 'overcharged' THEN 'Fare concerns'
        WHEN 'safety concern' THEN 'Safety concerns'
        WHEN 'safety_concern' THEN 'Safety concerns'
        WHEN 'off-app payment request' THEN 'Payment process'
        WHEN 'off_app_payment_request' THEN 'Payment process'
        WHEN 'bad odour' THEN 'Vehicle cleanliness'
        WHEN 'bad_odour' THEN 'Vehicle cleanliness'
        WHEN 'car cleanliness' THEN 'Vehicle cleanliness'
        WHEN 'car_cleanliness' THEN 'Vehicle cleanliness'
        WHEN 'vehicle_not_clean' THEN 'Vehicle cleanliness'
        ELSE NULL
      END AS feedback_label,
      CASE
        WHEN rf.rating >= 4 THEN 'positive'
        WHEN rf.rating <= 2 THEN 'negative'
        ELSE 'neutral'
      END AS tone
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.rating BETWEEN 1 AND 5
      AND rf.status = 'reviewed'
      AND rf.comment IS NOT NULL
      AND btrim(rf.comment) <> ''
      AND lower(btrim(rf.comment)) <> 'skipped'
  ),
  eligible_feedback AS (
    SELECT rating, created_at, feedback_label, tone
    FROM mapped_feedback
    WHERE feedback_label IS NOT NULL
    ORDER BY created_at DESC
    LIMIT 3
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'label', feedback_label,
        'rating', rating,
        'tone', tone,
        'created_at', created_at
      )
      ORDER BY created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_recent_passenger_feedback
  FROM eligible_feedback;

  WITH tag_counts AS (
    SELECT
      elem->>'label' AS tag_label,
      COUNT(*)::integer AS cnt
    FROM jsonb_array_elements(v_recent_passenger_feedback) elem
    GROUP BY 1
  )
  SELECT COALESCE(
    jsonb_agg(jsonb_build_object('tag', tag_label, 'count', cnt) ORDER BY cnt DESC),
    '[]'::jsonb
  )
  INTO v_customer_feedback_tags
  FROM tag_counts;

  -- 5) Performance trend buckets (aligned with deduplicated acceptance & measured denominators).
  IF v_period_days <= 30 THEN
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('day', v_period_start),
        date_trunc('day', v_period_end - INTERVAL '1 day'),
        INTERVAL '1 day'
      ) AS bucket_start
    ),
    daily_offers AS (
      SELECT
        date_trunc('day', ro.offered_at) AS bucket_start,
        ro.trip_id,
        BOOL_OR(ro.status = 'accepted') AS has_accept
      FROM public.ride_offers ro
      WHERE ro.driver_id = p_driver_id
        AND ro.offered_at >= v_period_start
        AND ro.offered_at < v_period_end
        AND COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'
        AND ro.status IN ('accepted', 'declined', 'expired')
        AND (
          ro.status IN ('accepted', 'declined')
          OR ro.delivered_at IS NOT NULL
          OR ro.ack_at IS NOT NULL
          OR ro.delivery_phase IN ('delivered', 'rendered', 'acknowledged', 'presented')
        )
      GROUP BY 1, 2
    ),
    daily_offer_agg AS (
      SELECT
        bucket_start,
        COUNT(*)::integer AS total_offers,
        COUNT(*) FILTER (WHERE has_accept)::integer AS accepted_offers
      FROM daily_offers
      GROUP BY 1
    ),
    daily_trips AS (
      SELECT
        date_trunc('day', ro.responded_at) AS bucket_start,
        COUNT(*)::integer AS accepted_trips,
        COUNT(*) FILTER (
          WHERE t.driver_started_journey_to_pickup_at IS NOT NULL
            AND (CASE WHEN t.is_scheduled THEN COALESCE(t.scheduled_ack_acknowledged_at, t.scheduled_jit_activated_at) ELSE ro.responded_at END) IS NOT NULL
        )::integer AS pickup_measured,
        COUNT(*) FILTER (
          WHERE t.driver_started_journey_to_pickup_at IS NOT NULL
            AND (CASE WHEN t.is_scheduled THEN COALESCE(t.scheduled_ack_acknowledged_at, t.scheduled_jit_activated_at) ELSE ro.responded_at END) IS NOT NULL
            AND EXTRACT(EPOCH FROM (
              t.driver_started_journey_to_pickup_at
              - (CASE WHEN t.is_scheduled THEN COALESCE(t.scheduled_ack_acknowledged_at, t.scheduled_jit_activated_at) ELSE ro.responded_at END)
            )) <= v_pickup_prompt_seconds
        )::integer AS pickup_reliable,
        COUNT(*) FILTER (
          WHERE (t.is_scheduled AND t.scheduled_at IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
             OR (NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
        )::integer AS on_time_measured,
        COUNT(*) FILTER (
          WHERE (
            t.is_scheduled AND t.scheduled_at IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) <= t.scheduled_at + (v_on_time_grace_seconds * INTERVAL '1 second')
          ) OR (
            NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
              <= COALESCE(t.driver_started_journey_to_pickup_at, ro.responded_at)
                 + (ro.eta_seconds * INTERVAL '1 second')
                 + (v_on_time_grace_seconds * INTERVAL '1 second')
          )
        )::integer AS on_time,
        COUNT(*) FILTER (
          WHERE t.cancel_reason IN ('driver_cancelled', 'driver_cancelled_before_pickup', 'driver_cancelled_negotiation')
             OR t.cancelled_by = 'driver'
             OR t.cancelled_by_role = 'driver'
             OR t.status = 'driver_cancelled'
        )::integer AS driver_cancelled
      FROM public.ride_offers ro
      INNER JOIN public.trips t ON t.id = ro.trip_id
      LEFT JOIN public.trip_stops ts
        ON ts.trip_id = t.id AND ts.type = 'pickup' AND ts.stop_index = 0
      WHERE ro.driver_id = p_driver_id
        AND ro.status = 'accepted'
        AND ro.responded_at >= v_period_start
        AND ro.responded_at < v_period_end
      GROUP BY 1
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'date', to_char(b.bucket_start, 'YYYY-MM-DD'),
          'acceptance_rate',
            CASE WHEN COALESCE(o.total_offers, 0) >= 3
              THEN ROUND((o.accepted_offers::numeric / o.total_offers::numeric) * 100, 1)
              ELSE NULL END,
          'pickup_reliability_rate',
            CASE WHEN COALESCE(dt.pickup_measured, 0) >= 3
              THEN ROUND((dt.pickup_reliable::numeric / dt.pickup_measured::numeric) * 100, 1)
              ELSE NULL END,
          'on_time_arrival_rate',
            CASE WHEN COALESCE(dt.on_time_measured, 0) >= 3
              THEN ROUND((dt.on_time::numeric / dt.on_time_measured::numeric) * 100, 1)
              ELSE NULL END,
          'cancellation_rate',
            CASE WHEN COALESCE(dt.accepted_trips, 0) >= 3
              THEN ROUND((dt.driver_cancelled::numeric / dt.accepted_trips::numeric) * 100, 1)
              ELSE NULL END
        )
        ORDER BY b.bucket_start
      ),
      '[]'::jsonb
    )
    INTO v_performance_trend
    FROM buckets b
    LEFT JOIN daily_offer_agg o ON o.bucket_start = b.bucket_start
    LEFT JOIN daily_trips dt ON dt.bucket_start = b.bucket_start;
  ELSE
    WITH buckets AS (
      SELECT generate_series(
        date_trunc('week', v_period_start),
        date_trunc('week', v_period_end),
        INTERVAL '1 week'
      ) AS bucket_start
    ),
    weekly_offers AS (
      SELECT
        date_trunc('week', ro.offered_at) AS bucket_start,
        ro.trip_id,
        BOOL_OR(ro.status = 'accepted') AS has_accept
      FROM public.ride_offers ro
      WHERE ro.driver_id = p_driver_id
        AND ro.offered_at >= v_period_start
        AND ro.offered_at < v_period_end
        AND COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'
        AND ro.status IN ('accepted', 'declined', 'expired')
        AND (
          ro.status IN ('accepted', 'declined')
          OR ro.delivered_at IS NOT NULL
          OR ro.ack_at IS NOT NULL
          OR ro.delivery_phase IN ('delivered', 'rendered', 'acknowledged', 'presented')
        )
      GROUP BY 1, 2
    ),
    weekly_offer_agg AS (
      SELECT
        bucket_start,
        COUNT(*)::integer AS total_offers,
        COUNT(*) FILTER (WHERE has_accept)::integer AS accepted_offers
      FROM weekly_offers
      GROUP BY 1
    ),
    weekly_trips AS (
      SELECT
        date_trunc('week', ro.responded_at) AS bucket_start,
        COUNT(*)::integer AS accepted_trips,
        COUNT(*) FILTER (
          WHERE t.driver_started_journey_to_pickup_at IS NOT NULL
            AND (CASE WHEN t.is_scheduled THEN COALESCE(t.scheduled_ack_acknowledged_at, t.scheduled_jit_activated_at) ELSE ro.responded_at END) IS NOT NULL
        )::integer AS pickup_measured,
        COUNT(*) FILTER (
          WHERE t.driver_started_journey_to_pickup_at IS NOT NULL
            AND (CASE WHEN t.is_scheduled THEN COALESCE(t.scheduled_ack_acknowledged_at, t.scheduled_jit_activated_at) ELSE ro.responded_at END) IS NOT NULL
            AND EXTRACT(EPOCH FROM (
              t.driver_started_journey_to_pickup_at
              - (CASE WHEN t.is_scheduled THEN COALESCE(t.scheduled_ack_acknowledged_at, t.scheduled_jit_activated_at) ELSE ro.responded_at END)
            )) <= v_pickup_prompt_seconds
        )::integer AS pickup_reliable,
        COUNT(*) FILTER (
          WHERE (t.is_scheduled AND t.scheduled_at IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
             OR (NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
        )::integer AS on_time_measured,
        COUNT(*) FILTER (
          WHERE (
            t.is_scheduled AND t.scheduled_at IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) <= t.scheduled_at + (v_on_time_grace_seconds * INTERVAL '1 second')
          ) OR (
            NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
            AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
              <= COALESCE(t.driver_started_journey_to_pickup_at, ro.responded_at)
                 + (ro.eta_seconds * INTERVAL '1 second')
                 + (v_on_time_grace_seconds * INTERVAL '1 second')
          )
        )::integer AS on_time,
        COUNT(*) FILTER (
          WHERE t.cancel_reason IN ('driver_cancelled', 'driver_cancelled_before_pickup', 'driver_cancelled_negotiation')
             OR t.cancelled_by = 'driver'
             OR t.cancelled_by_role = 'driver'
             OR t.status = 'driver_cancelled'
        )::integer AS driver_cancelled
      FROM public.ride_offers ro
      INNER JOIN public.trips t ON t.id = ro.trip_id
      LEFT JOIN public.trip_stops ts
        ON ts.trip_id = t.id AND ts.type = 'pickup' AND ts.stop_index = 0
      WHERE ro.driver_id = p_driver_id
        AND ro.status = 'accepted'
        AND ro.responded_at >= v_period_start
        AND ro.responded_at < v_period_end
      GROUP BY 1
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'date', to_char(b.bucket_start, 'YYYY-MM-DD'),
          'acceptance_rate',
            CASE WHEN COALESCE(o.total_offers, 0) >= 3
              THEN ROUND((o.accepted_offers::numeric / o.total_offers::numeric) * 100, 1)
              ELSE NULL END,
          'pickup_reliability_rate',
            CASE WHEN COALESCE(wt.pickup_measured, 0) >= 3
              THEN ROUND((wt.pickup_reliable::numeric / wt.pickup_measured::numeric) * 100, 1)
              ELSE NULL END,
          'on_time_arrival_rate',
            CASE WHEN COALESCE(wt.on_time_measured, 0) >= 3
              THEN ROUND((wt.on_time::numeric / wt.on_time_measured::numeric) * 100, 1)
              ELSE NULL END,
          'cancellation_rate',
            CASE WHEN COALESCE(wt.accepted_trips, 0) >= 3
              THEN ROUND((wt.driver_cancelled::numeric / wt.accepted_trips::numeric) * 100, 1)
              ELSE NULL END
        )
        ORDER BY b.bucket_start
      ),
      '[]'::jsonb
    )
    INTO v_performance_trend
    FROM buckets b
    LEFT JOIN weekly_offer_agg o ON o.bucket_start = b.bucket_start
    LEFT JOIN weekly_trips wt ON wt.bucket_start = b.bucket_start;
  END IF;

  -- Recent performance activity.
  WITH activity AS (
    SELECT t.completed_at AS at, 'trip_completed'::text AS kind, 'Trip completed'::text AS label
    FROM public.trips t
    WHERE t.driver_id = p_driver_id
      AND t.status = 'completed'
      AND t.completed_at >= v_period_start
      AND t.completed_at < v_period_end

    UNION ALL

    SELECT rf.created_at AS at,
      'new_rating'::text AS kind,
      ('New ' || rf.rating::text || ' star rating')::text AS label
    FROM public.rider_feedback rf
    INNER JOIN public.trips t ON t.id = rf.trip_id
    WHERE rf.driver_id = p_driver_id
      AND rf.feedback_type = 'trip'
      AND t.status = 'completed'
      AND rf.created_at >= v_period_start
      AND rf.created_at < v_period_end

    UNION ALL

    SELECT COALESCE(t.cancelled_at, t.updated_at) AS at,
      'trip_cancelled'::text AS kind,
      'Trip cancelled by driver'::text AS label
    FROM public.trips t
    WHERE t.driver_id = p_driver_id
      AND (
        t.cancel_reason IN (
          'driver_cancelled',
          'driver_cancelled_before_pickup',
          'driver_cancelled_negotiation'
        )
        OR t.cancelled_by = 'driver'
        OR t.cancelled_by_role = 'driver'
        OR t.status = 'driver_cancelled'
      )
      AND COALESCE(t.cancelled_at, t.updated_at) >= v_period_start
      AND COALESCE(t.cancelled_at, t.updated_at) < v_period_end

    UNION ALL

    SELECT cw.created_at AS at,
      'commitment_warning'::text AS kind,
      ('Commitment warning: ' || cw.message)::text AS label
    FROM public.driver_commitment_warnings cw
    WHERE cw.driver_id = p_driver_id
      AND cw.created_at >= v_period_start
      AND cw.created_at < v_period_end
  )
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'at', at,
        'kind', kind,
        'label', label
      )
      ORDER BY at DESC
    ),
    '[]'::jsonb
  )
  INTO v_recent_activity
  FROM (SELECT * FROM activity ORDER BY at DESC LIMIT 20) recent;

  SELECT COUNT(*)::integer
  INTO v_commitment_warning_count
  FROM public.driver_commitment_warnings cw
  WHERE cw.driver_id = p_driver_id
    AND cw.created_at >= v_period_start
    AND cw.created_at < v_period_end;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'at', cw.created_at,
        'warning_type', cw.warning_type,
        'message', cw.message,
        'trip_id', cw.trip_id
      )
      ORDER BY cw.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_commitment_warnings
  FROM (
    SELECT created_at, warning_type, message, trip_id
    FROM public.driver_commitment_warnings
    WHERE driver_id = p_driver_id
      AND created_at >= v_period_start
      AND created_at < v_period_end
    ORDER BY created_at DESC
    LIMIT 20
  ) cw;

  -- Driver overall standing thresholds (unchanged rules).
  IF v_rating_count >= 1
     AND v_accepted_trips >= v_min_accepted_trips
     AND v_total_offers >= v_min_offers THEN
    IF v_cancellation_rate > 15
       OR v_average_rating < 4.0
       OR v_acceptance_rate < 70 THEN
      v_driver_status := 'at_risk';
    ELSIF v_average_rating >= 4.8
      AND v_cancellation_rate <= 7
      AND v_acceptance_rate >= 90 THEN
      v_driver_status := 'excellent';
    ELSIF v_average_rating >= 4.5 AND v_cancellation_rate <= 12 THEN
      v_driver_status := 'good';
    ELSE
      v_driver_status := 'needs_improvement';
    END IF;
  ELSIF v_rating_count = 0 AND v_accepted_trips < v_min_accepted_trips THEN
    v_driver_status := 'needs_improvement';
  END IF;

  -- Smart warning banner (real triggers only; timing banners require >= 50% coverage).
  IF v_accepted_trips >= v_min_accepted_trips THEN
    IF v_pickup_reliability_rate IS NOT NULL
       AND v_pickup_reliability_measured_trips * 2 >= v_accepted_trips
       AND v_pickup_reliability_rate < 80 THEN
      v_warning_banner := jsonb_build_object(
        'code', 'heading_to_pickup',
        'title', 'Keep heading to the pickup location',
        'message', 'Customers appreciate drivers who start driving towards the pickup right after accepting.'
      );
    ELSIF v_cancellation_rate IS NOT NULL AND v_cancellation_rate > 12 THEN
      v_warning_banner := jsonb_build_object(
        'code', 'reduce_cancellations',
        'title', 'Reduce cancellations',
        'message', 'High cancellation rates can affect your access to trips and your driver status.'
      );
    ELSIF v_on_time_arrival_rate IS NOT NULL
       AND v_on_time_measured_trips * 2 >= v_accepted_trips
       AND v_on_time_arrival_rate < 85 THEN
      v_warning_banner := jsonb_build_object(
        'code', 'improve_arrival',
        'title', 'Improve pickup arrival time',
        'message', 'Arriving within the expected pickup window helps keep customers happy and improves your standards.'
      );
    END IF;
  END IF;

  v_last_updated_at := date_trunc('day', v_period_end);

  RETURN jsonb_build_object(
    'driver_id', p_driver_id,
    'period_days', v_period_days,
    'period_start', v_period_start,
    'period_end', v_period_end,
    'average_rating', CASE WHEN v_rating_count > 0 THEN v_average_rating ELSE NULL END,
    'rating_count', v_rating_count,
    'rating_window_size', v_rating_window,
    'rating_breakdown', v_rating_breakdown,
    'acceptance_rate', v_acceptance_rate,
    'accepted_offers', v_accepted_offers,
    'total_offers', v_total_offers,
    'cancellation_rate', v_cancellation_rate,
    'driver_cancelled_trips', v_driver_cancelled_trips,
    'accepted_trips', v_accepted_trips,
    'completion_rate', v_completion_rate,
    'completed_trips', v_completed_trips,
    'pickup_reliability_rate', v_pickup_reliability_rate,
    'pickup_reliable_trips', v_pickup_reliable_trips,
    'pickup_reliability_measured_trips', v_pickup_reliability_measured_trips,
    'on_time_arrival_rate', v_on_time_arrival_rate,
    'on_time_arrivals', v_on_time_arrivals,
    'on_time_measured_trips', v_on_time_measured_trips,
    'customer_feedback_tags', v_customer_feedback_tags,
    'recent_passenger_feedback', v_recent_passenger_feedback,
    'performance_trend', v_performance_trend,
    'recent_activity', v_recent_activity,
    'commitment_warnings', v_commitment_warnings,
    'commitment_warning_count', v_commitment_warning_count,
    'driver_status', v_driver_status,
    'warning_banner', v_warning_banner,
    'last_updated_at', v_last_updated_at,
    'metrics_refresh_note', 'Metrics update every 24 hours',
    'min_offers_for_rates', v_min_offers,
    'min_accepted_trips_for_rates', v_min_accepted_trips
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_driver_standards_v2(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_driver_standards_v2(uuid, integer) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_driver_standards_v2(uuid, integer) IS
  'Driver Standards SSOT: per-trip deduplicated acceptance (excluding revoked & unpresented/non_driver_fault), measured-only on-time arrival (scheduled_at + grace / instant ETA + grace), separated prompt departure & commitment warnings, and up to 3 most recent eligible passenger feedback entries.';
