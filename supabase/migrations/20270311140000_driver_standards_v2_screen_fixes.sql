-- =============================================================================
-- Release 1: ONECAB Driver Standards v2 Screen Fixes (Read-Only RPC Update)
--
-- Scope (NO trip/dispatch/GPS write changes; NO changes to legacy v1 RPC):
--   1. Commitment reminders: return ALL reminders for the reporting period with
--      id, at, warning_type, approved reason label, safe server-generated
--      compatibility message (NEVER raw stored reminder text), trip_id, trip_code,
--      and exact 1:1 commitment_warning_count. Zero passenger details.
--   2. Passenger feedback: comma-split multi-tag Customer submissions before
--      ' — ', map all Customer native positive/negative & legacy tags, strictly
--      rf.status = 'reviewed', deterministic latest 3 after filters, zero PII.
--   3. Live refresh timestamp & copy: v_last_updated_at := v_period_end and
--      'Updated from live trip records'.
--   4. Legacy compatibility: public.get_driver_standards (v1) untouched;
--      installed Driver OTA (ac95e8c) and rollback bundle remain compatible.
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
      CASE
        WHEN t.driver_id = p_driver_id THEN COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
        ELSE NULL
      END AS pickup_at,
      (t.status = 'completed' AND t.driver_id = p_driver_id) AS is_completed,
      (
        t.driver_id = p_driver_id AND (
          t.cancel_reason IN (
            'driver_cancelled',
            'driver_cancelled_before_pickup',
            'driver_cancelled_negotiation'
          )
          OR t.cancelled_by = 'driver'
          OR t.cancelled_by_role = 'driver'
          OR t.status = 'driver_cancelled'
        )
      ) AS is_driver_cancelled,
      -- Prompt departure reference & actual journey start (Release 1 preserves existing scoring columns;
      -- Release 2 shadow instrumentation does not alter scoring):
      CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END AS actual_journey_start_at,
      CASE
        WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at
        ELSE ro.responded_at
      END AS prompt_ref_at,
      -- On-time arrival deadline:
      -- Scheduled: scheduled_at + 300s grace.
      -- Instant: accepted offer responded_at + accepted offer eta_seconds + 300s grace.
      -- Scoped to t.driver_id = p_driver_id so reassigned trips never cross-attribute arrival.
      -- Missing ETA / missing arrival excluded from measured denominator (never late).
      CASE
        WHEN t.driver_id = p_driver_id
          AND COALESCE(t.is_scheduled, false)
          AND t.scheduled_at IS NOT NULL
          AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
          THEN t.scheduled_at + (v_on_time_grace_seconds * INTERVAL '1 second')
        WHEN t.driver_id = p_driver_id
          AND NOT COALESCE(t.is_scheduled, false)
          AND ro.eta_seconds IS NOT NULL
          AND ro.eta_seconds > 0
          AND ro.responded_at IS NOT NULL
          AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
          THEN ro.responded_at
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
      WHERE actual_journey_start_at IS NOT NULL
        AND prompt_ref_at IS NOT NULL
        AND actual_journey_start_at >= prompt_ref_at
    )::integer,
    COUNT(*) FILTER (
      WHERE actual_journey_start_at IS NOT NULL
        AND prompt_ref_at IS NOT NULL
        AND actual_journey_start_at >= prompt_ref_at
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

  -- 4) Eligible passenger feedback (no customer names, no IDs, no raw free text).
  -- Strict visibility policy: Admin-reviewed entries only (rf.status = 'reviewed'),
  -- excluding pending, skipped, dismissed, resolved, and flagged rows.
  -- Splits comma-separated structured tags before ' — ' and maps ONLY recognised
  -- Customer native & legacy tags. LIMIT 3 applied strictly AFTER all filters.
  WITH reviewed_rows AS (
    SELECT
      rf.id,
      rf.rating,
      rf.created_at,
      CASE
        WHEN position(' — ' IN rf.comment) > 0 THEN split_part(rf.comment, ' — ', 1)
        ELSE rf.comment
      END AS tag_segment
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
  mapped_feedback AS (
    SELECT
      rr.id,
      rr.rating,
      rr.created_at,
      tok.ord AS tag_ord,
      CASE lower(btrim(tok.raw_token))
        -- Positive tags (Customer native + legacy)
        WHEN 'excellent_service' THEN 'Excellent service'
        WHEN 'great_service' THEN 'Excellent service'
        WHEN 'great service' THEN 'Excellent service'
        WHEN 'clean_and_tidy_car' THEN 'Clean and tidy car'
        WHEN 'clean_car' THEN 'Clean car'
        WHEN 'clean car' THEN 'Clean car'
        WHEN 'friendly_driver' THEN 'Friendly driver'
        WHEN 'friendly driver' THEN 'Friendly driver'
        WHEN 'smooth_and_comfortable_ride' THEN 'Smooth and comfortable ride'
        WHEN 'good_route' THEN 'Smooth journey'
        WHEN 'good route' THEN 'Smooth journey'
        WHEN 'great_route_and_navigation' THEN 'Great route and navigation'
        WHEN 'punctual' THEN 'Punctual arrival'
        WHEN 'safe_driving' THEN 'Safe driving'
        WHEN 'safe driving' THEN 'Safe driving'
        -- Negative tags (Customer native + legacy)
        WHEN 'vehicle_not_clean' THEN 'Vehicle not clean'
        WHEN 'bad_odour' THEN 'Vehicle cleanliness'
        WHEN 'bad odour' THEN 'Vehicle cleanliness'
        WHEN 'car_cleanliness' THEN 'Vehicle cleanliness'
        WHEN 'car cleanliness' THEN 'Vehicle cleanliness'
        WHEN 'phone_distraction' THEN 'Phone distraction'
        WHEN 'phone distraction' THEN 'Phone distraction'
        WHEN 'unsafe_driving' THEN 'Unsafe driving'
        WHEN 'unsafe driving' THEN 'Unsafe driving'
        WHEN 'driver_behaviour' THEN 'Driver behaviour'
        WHEN 'driver behaviour' THEN 'Driver behaviour'
        WHEN 'long_wait_or_delay' THEN 'Long wait or delay'
        WHEN 'pickup_issue' THEN 'Pickup issue'
        WHEN 'pickup issue' THEN 'Pickup issue'
        WHEN 'car_quality' THEN 'Vehicle quality'
        WHEN 'car quality' THEN 'Vehicle quality'
        WHEN 'overcharged' THEN 'Fare concerns'
        WHEN 'safety_concern' THEN 'Safety concerns'
        WHEN 'safety concern' THEN 'Safety concerns'
        WHEN 'off_app_payment_request' THEN 'Payment process'
        WHEN 'off-app payment request' THEN 'Payment process'
        ELSE NULL
      END AS feedback_label,
      CASE
        WHEN rr.rating >= 4 THEN 'positive'
        WHEN rr.rating <= 2 THEN 'negative'
        ELSE 'neutral'
      END AS tone
    FROM reviewed_rows rr
    CROSS JOIN LATERAL unnest(string_to_array(rr.tag_segment, ',')) WITH ORDINALITY AS tok(raw_token, ord)
  ),
  eligible_feedback AS (
    SELECT id, rating, created_at, tag_ord, feedback_label, tone
    FROM mapped_feedback
    WHERE feedback_label IS NOT NULL
    ORDER BY created_at DESC, id DESC, tag_ord ASC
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
      ORDER BY created_at DESC, id DESC, tag_ord ASC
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
    jsonb_agg(jsonb_build_object('tag', tag_label, 'count', cnt) ORDER BY cnt DESC, tag_label ASC),
    '[]'::jsonb
  )
  INTO v_customer_feedback_tags
  FROM tag_counts;

  -- 5) Performance trend buckets (aligned with deduplicated acceptance & measured denominators; NULL when < 3).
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
          WHERE CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END IS NOT NULL
            AND (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END) IS NOT NULL
            AND CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END >= (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END)
        )::integer AS pickup_measured,
        COUNT(*) FILTER (
          WHERE CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END IS NOT NULL
            AND (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END) IS NOT NULL
            AND CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END >= (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END)
            AND EXTRACT(EPOCH FROM (
              CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END
              - (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END)
            )) <= v_pickup_prompt_seconds
        )::integer AS pickup_reliable,
        COUNT(*) FILTER (
          WHERE t.driver_id = p_driver_id AND (
            (COALESCE(t.is_scheduled, false) AND t.scheduled_at IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
            OR (NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL AND ro.eta_seconds > 0 AND ro.responded_at IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
          )
        )::integer AS on_time_measured,
        COUNT(*) FILTER (
          WHERE t.driver_id = p_driver_id AND (
            (
              COALESCE(t.is_scheduled, false) AND t.scheduled_at IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) <= t.scheduled_at + (v_on_time_grace_seconds * INTERVAL '1 second')
            ) OR (
              NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL AND ro.eta_seconds > 0 AND ro.responded_at IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
                <= ro.responded_at
                   + (ro.eta_seconds * INTERVAL '1 second')
                   + (v_on_time_grace_seconds * INTERVAL '1 second')
            )
          )
        )::integer AS on_time,
        COUNT(*) FILTER (
          WHERE t.driver_id = p_driver_id AND (
            t.cancel_reason IN ('driver_cancelled', 'driver_cancelled_before_pickup', 'driver_cancelled_negotiation')
            OR t.cancelled_by = 'driver'
            OR t.cancelled_by_role = 'driver'
            OR t.status = 'driver_cancelled'
          )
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
          WHERE CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END IS NOT NULL
            AND (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END) IS NOT NULL
            AND CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END >= (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END)
        )::integer AS pickup_measured,
        COUNT(*) FILTER (
          WHERE CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END IS NOT NULL
            AND (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END) IS NOT NULL
            AND CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END >= (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END)
            AND EXTRACT(EPOCH FROM (
              CASE WHEN t.driver_id = p_driver_id THEN t.driver_started_journey_to_pickup_at ELSE NULL END
              - (CASE WHEN COALESCE(t.is_scheduled, false) THEN t.scheduled_ack_acknowledged_at ELSE ro.responded_at END)
            )) <= v_pickup_prompt_seconds
        )::integer AS pickup_reliable,
        COUNT(*) FILTER (
          WHERE t.driver_id = p_driver_id AND (
            (COALESCE(t.is_scheduled, false) AND t.scheduled_at IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
            OR (NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL AND ro.eta_seconds > 0 AND ro.responded_at IS NOT NULL AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL)
          )
        )::integer AS on_time_measured,
        COUNT(*) FILTER (
          WHERE t.driver_id = p_driver_id AND (
            (
              COALESCE(t.is_scheduled, false) AND t.scheduled_at IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) <= t.scheduled_at + (v_on_time_grace_seconds * INTERVAL '1 second')
            ) OR (
              NOT COALESCE(t.is_scheduled, false) AND ro.eta_seconds IS NOT NULL AND ro.eta_seconds > 0 AND ro.responded_at IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at) IS NOT NULL
              AND COALESCE(ts.arrived_at, t.pickup_arrived_at, t.arrived_at)
                <= ro.responded_at
                   + (ro.eta_seconds * INTERVAL '1 second')
                   + (v_on_time_grace_seconds * INTERVAL '1 second')
            )
          )
        )::integer AS on_time,
        COUNT(*) FILTER (
          WHERE t.driver_id = p_driver_id AND (
            t.cancel_reason IN ('driver_cancelled', 'driver_cancelled_before_pickup', 'driver_cancelled_negotiation')
            OR t.cancelled_by = 'driver'
            OR t.cancelled_by_role = 'driver'
            OR t.status = 'driver_cancelled'
          )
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
      CASE cw.warning_type
        WHEN 'moving_away' THEN 'Automatic pickup reminder — Moved away from pickup'
        WHEN 'no_progress' THEN 'Automatic pickup reminder — No movement towards pickup'
        ELSE 'Automatic pickup reminder'
      END::text AS label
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

  -- 6) Commitment reminders: full period list reconciled 1:1 with count
  --    (approved reason labels only; raw stored messages and passenger details omitted).
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', cw.id,
        'at', cw.created_at,
        'warning_type', cw.warning_type,
        'reason', CASE cw.warning_type
          WHEN 'moving_away' THEN 'Moved away from pickup'
          WHEN 'no_progress' THEN 'No movement towards pickup'
          ELSE 'Automatic pickup reminder'
        END,
        -- Safe server-generated compatibility label for installed OTA (ac95e8c), rollback bundle,
        -- and live Admin (9bc6a00b); NEVER returns raw stored reminder text.
        'message', CASE cw.warning_type
          WHEN 'moving_away' THEN 'Moved away from pickup'
          WHEN 'no_progress' THEN 'No movement towards pickup'
          ELSE 'Automatic pickup reminder'
        END,
        'trip_id', cw.trip_id,
        'trip_code', COALESCE(
          NULLIF(btrim(t.trip_code), ''),
          'Trip ' || upper(left(cw.trip_id::text, 8))
        )
      )
      ORDER BY cw.created_at DESC, cw.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_commitment_warnings
  FROM public.driver_commitment_warnings cw
  LEFT JOIN public.trips t ON t.id = cw.trip_id
  WHERE cw.driver_id = p_driver_id
    AND cw.created_at >= v_period_start
    AND cw.created_at < v_period_end;

  v_commitment_warning_count := jsonb_array_length(v_commitment_warnings);

  -- 7) Driver overall standing thresholds (SSOT).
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

  -- Live calculation timestamp (reconciled with actual on-demand RPC computation).
  v_last_updated_at := v_period_end;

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
    'metrics_refresh_note', 'Updated from live trip records',
    'min_offers_for_rates', v_min_offers,
    'min_accepted_trips_for_rates', v_min_accepted_trips
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_driver_standards_v2(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_driver_standards_v2(uuid, integer) TO authenticated, service_role;

COMMENT ON FUNCTION public.get_driver_standards_v2(uuid, integer) IS
  'Driver Standards v2 SSOT: full-period reconciled commitment reminders (with trip_code, zero passenger PII), verified journey-start pickup reliability (instant accept / scheduled acknowledged activation), instant accepted-offer ETA + scheduled on-time arrival, reviewed-only multi-tag passenger feedback (max 3, zero PII), and live calculation timestamps.';
