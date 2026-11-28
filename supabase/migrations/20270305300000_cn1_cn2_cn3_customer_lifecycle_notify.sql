-- CN1/CN2/CN3 — Bounded reconcile for live Customer lifecycle notify intents.
-- Extends SN1 reclaim; never backfills completed-history spam.

CREATE OR REPLACE FUNCTION public.cn1_reconcile_missing_live_lifecycle_intents(
  p_limit integer DEFAULT 40
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_limit int := GREATEST(1, LEAST(COALESCE(p_limit, 40), 80));
  v_arrived int := 0;
  v_started int := 0;
  v_completed int := 0;
  v_en_route int := 0;
  v_row RECORD;
  v_driver text;
  v_nid text;
BEGIN
  -- Active/recent arrived without durable arrived intent (last 6h only).
  FOR v_row IN
    SELECT t.id, t.passenger_id, t.driver_id, t.confirmed_driver_id
      FROM public.trips t
     WHERE t.passenger_id IS NOT NULL
       AND t.arrived_at IS NOT NULL
       AND t.arrived_at >= now() - interval '6 hours'
       AND t.started_at IS NULL
       AND lower(COALESCE(t.status, '')) IN ('arrived_at_pickup', 'arrived')
       AND COALESCE(t.driver_id, t.confirmed_driver_id) IS NOT NULL
     ORDER BY t.arrived_at DESC
     LIMIT v_limit
  LOOP
    v_driver := COALESCE(v_row.driver_id, v_row.confirmed_driver_id)::text;
    v_nid := 'cn1:driver_arrived:' || v_row.id::text || ':' || v_driver;
    IF NOT EXISTS (
      SELECT 1 FROM public.customer_trip_notification_deliveries d
       WHERE d.notification_id = v_nid
    ) THEN
      PERFORM public.sn1_insert_pending_lifecycle_notify(
        v_nid,
        v_row.id,
        v_row.passenger_id,
        'driver_arrived',
        jsonb_build_object(
          'source', 'cn1_reconcile_missing_live_lifecycle_intents',
          'sn1_kind', 'driver_arrived',
          'confirmed_driver_id', v_driver,
          'assignment_key', v_driver,
          'reconcile', true
        )
      );
      v_arrived := v_arrived + 1;
    END IF;
  END LOOP;

  -- In-progress without trip_started intent (last 6h).
  FOR v_row IN
    SELECT t.id, t.passenger_id
      FROM public.trips t
     WHERE t.passenger_id IS NOT NULL
       AND t.started_at IS NOT NULL
       AND t.started_at >= now() - interval '6 hours'
       AND t.completed_at IS NULL
       AND lower(COALESCE(t.status, '')) = 'in_progress'
       AND NOT EXISTS (
         SELECT 1 FROM public.customer_trip_notification_deliveries d
          WHERE d.notification_id = 'cn1:trip_started:' || t.id::text
       )
     ORDER BY t.started_at DESC
     LIMIT v_limit
  LOOP
    PERFORM public.sn1_insert_pending_lifecycle_notify(
      'cn1:trip_started:' || v_row.id::text,
      v_row.id,
      v_row.passenger_id,
      'trip_started',
      jsonb_build_object(
        'source', 'cn1_reconcile_missing_live_lifecycle_intents',
        'sn1_kind', 'trip_started',
        'reconcile', true
      )
    );
    v_started := v_started + 1;
  END LOOP;

  -- Recently completed without trip_completed intent (last 2h only — no spam).
  FOR v_row IN
    SELECT t.id, t.passenger_id
      FROM public.trips t
     WHERE t.passenger_id IS NOT NULL
       AND t.completed_at IS NOT NULL
       AND t.completed_at >= now() - interval '2 hours'
       AND lower(COALESCE(t.status, '')) = 'completed'
       AND NOT EXISTS (
         SELECT 1 FROM public.customer_trip_notification_deliveries d
          WHERE d.notification_id = 'cn1:trip_completed:' || t.id::text
       )
     ORDER BY t.completed_at DESC
     LIMIT v_limit
  LOOP
    PERFORM public.sn1_insert_pending_lifecycle_notify(
      'cn1:trip_completed:' || v_row.id::text,
      v_row.id,
      v_row.passenger_id,
      'trip_completed',
      jsonb_build_object(
        'source', 'cn1_reconcile_missing_live_lifecycle_intents',
        'sn1_kind', 'trip_completed',
        'reconcile', true
      )
    );
    v_completed := v_completed + 1;
  END LOOP;

  -- Live en_route without en_route intent (last 6h).
  FOR v_row IN
    SELECT t.id, t.passenger_id, t.driver_id, t.confirmed_driver_id
      FROM public.trips t
     WHERE t.passenger_id IS NOT NULL
       AND COALESCE(t.driver_id, t.confirmed_driver_id) IS NOT NULL
       AND t.arrived_at IS NULL
       AND lower(COALESCE(t.status, '')) IN ('en_route_to_pickup', 'en_route')
       AND t.updated_at >= now() - interval '6 hours'
     ORDER BY t.updated_at DESC
     LIMIT v_limit
  LOOP
    v_driver := COALESCE(v_row.driver_id, v_row.confirmed_driver_id)::text;
    v_nid := 'cn1:driver_en_route:' || v_row.id::text || ':' || v_driver;
    IF NOT EXISTS (
      SELECT 1 FROM public.customer_trip_notification_deliveries d
       WHERE d.notification_id = v_nid
    ) THEN
      PERFORM public.sn1_insert_pending_lifecycle_notify(
        v_nid,
        v_row.id,
        v_row.passenger_id,
        'driver_assigned',
        jsonb_build_object(
          'source', 'cn1_reconcile_missing_live_lifecycle_intents',
          'sn1_kind', 'driver_en_route',
          'confirmed_driver_id', v_driver,
          'assignment_key', v_driver,
          'reconcile', true
        )
      );
      v_en_route := v_en_route + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', true,
    'arrived_backfill', v_arrived,
    'started_backfill', v_started,
    'completed_backfill', v_completed,
    'en_route_backfill', v_en_route
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cn1_reconcile_missing_live_lifecycle_intents(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cn1_reconcile_missing_live_lifecycle_intents(integer)
  TO service_role;

COMMENT ON FUNCTION public.cn1_reconcile_missing_live_lifecycle_intents(integer) IS
  'CN1: bounded reconcile for missing live-trip Customer notify intents (no historical spam).';
