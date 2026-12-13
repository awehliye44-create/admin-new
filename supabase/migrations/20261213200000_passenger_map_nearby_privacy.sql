-- Decorative Customer map fleet privacy (not dispatch).
-- NOT applied to production until review. Do not db query this file live.
--
-- Home: client lat/lng is a visualisation hint, not proof of presence.
-- Finding: search centre is the owned trip pickup (remote / third-person / scheduled).
-- Marker ids are HMAC-derived UUIDs (column name driver_id kept for old clients).
-- speed always NULL. updated_at bucketed to 5s. Coordinates snapped ~8 m.
-- Burst limiter uses an UNLOGGED counter (measured in isolated fixture).

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE TABLE IF NOT EXISTS public.passenger_map_marker_secret (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  secret bytea NOT NULL
);

INSERT INTO public.passenger_map_marker_secret (singleton, secret)
SELECT true, extensions.gen_random_bytes(32)
WHERE NOT EXISTS (SELECT 1 FROM public.passenger_map_marker_secret);

ALTER TABLE public.passenger_map_marker_secret ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.passenger_map_marker_secret FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.passenger_map_marker_secret TO postgres;

CREATE UNLOGGED TABLE IF NOT EXISTS public.passenger_map_nearby_rate (
  user_id uuid PRIMARY KEY,
  window_10s_start timestamptz NOT NULL,
  hits_10s integer NOT NULL,
  window_60s_start timestamptz NOT NULL,
  hits_60s integer NOT NULL
);

ALTER TABLE public.passenger_map_nearby_rate ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.passenger_map_nearby_rate FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.passenger_map_snap_degrees(p_deg double precision, p_meters double precision)
RETURNS double precision
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_deg IS NULL OR p_meters IS NULL OR p_meters <= 0 THEN p_deg
    ELSE round(p_deg / (p_meters / 111320.0)) * (p_meters / 111320.0)
  END;
$$;

CREATE OR REPLACE FUNCTION public.passenger_map_nearby_rate_allow(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_row public.passenger_map_nearby_rate%ROWTYPE;
  v_hits10 integer;
  v_hits60 integer;
  v_start10 timestamptz;
  v_start60 timestamptz;
  v_inserted uuid;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN true;
  END IF;

  INSERT INTO public.passenger_map_nearby_rate (user_id, window_10s_start, hits_10s, window_60s_start, hits_60s)
  VALUES (p_user_id, v_now, 1, v_now, 1)
  ON CONFLICT (user_id) DO NOTHING
  RETURNING user_id INTO v_inserted;

  IF v_inserted IS NOT NULL THEN
    RETURN true;
  END IF;

  SELECT * INTO v_row
    FROM public.passenger_map_nearby_rate
   WHERE user_id = p_user_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  v_start10 := v_row.window_10s_start;
  v_hits10 := v_row.hits_10s;
  IF v_now - v_row.window_10s_start > interval '10 seconds' THEN
    v_start10 := v_now;
    v_hits10 := 0;
  END IF;

  v_start60 := v_row.window_60s_start;
  v_hits60 := v_row.hits_60s;
  IF v_now - v_row.window_60s_start > interval '60 seconds' THEN
    v_start60 := v_now;
    v_hits60 := 0;
  END IF;

  -- Burst 8 / 10s covers Home→Finding, FG recovery, reconnect.
  -- Sustained 16 / 60s covers 15s poll (~4/min) plus 150 m requery.
  IF v_hits10 >= 8 OR v_hits60 >= 16 THEN
    RETURN false;
  END IF;

  UPDATE public.passenger_map_nearby_rate
     SET window_10s_start = v_start10,
         hits_10s = v_hits10 + 1,
         window_60s_start = v_start60,
         hits_60s = v_hits60 + 1
   WHERE user_id = p_user_id;

  -- Opportunistic prune (no cron): drop at most 32 idle (>24h) rows per allow.
  -- Bounded so a large idle set cannot turn every fleet poll into a full-table
  -- DELETE. UNLOGGED — restart / failover empties the table (fail-open).
  IF v_hits10 = 0 OR v_hits60 <= 2 THEN
    DELETE FROM public.passenger_map_nearby_rate
     WHERE ctid IN (
       SELECT ctid
         FROM public.passenger_map_nearby_rate
        WHERE window_60s_start < v_now - interval '24 hours'
          AND user_id IS DISTINCT FROM p_user_id
        LIMIT 32
     );
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.passenger_map_nearby_rate_allow(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.passenger_map_nearby_rate_allow(uuid) TO postgres;

REVOKE ALL ON FUNCTION public.passenger_map_snap_degrees(double precision, double precision) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.passenger_map_snap_degrees(double precision, double precision) TO postgres;

-- Drop every prior overload so PostgREST never sees PGRST203 ambiguity.
-- Environments may still have the pre-eligibility 5-arg shape and/or the
-- eligibility 6-arg shape; CREATE OR REPLACE cannot replace a different arity.
DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer);
DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid);

CREATE OR REPLACE FUNCTION public.passenger_map_nearby_drivers(
  p_lat double precision,
  p_lng double precision,
  p_radius_meters double precision DEFAULT NULL,
  p_limit integer DEFAULT 24,
  p_stale_seconds integer DEFAULT 45,
  p_vehicle_type_id uuid DEFAULT NULL,
  p_map_context text DEFAULT 'home',
  p_trip_id uuid DEFAULT NULL,
  p_map_session uuid DEFAULT NULL
)
RETURNS TABLE(
  driver_id uuid,
  lat double precision,
  lng double precision,
  distance_meters double precision,
  speed real,
  heading real,
  updated_at timestamp with time zone
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_role text;
  v_uid uuid;
  v_radius double precision;
  v_limit integer;
  v_stale integer;
  v_presence_max integer;
  v_service_area_id uuid;
  v_lat double precision;
  v_lng double precision;
  v_secret bytea;
  v_context text;
  v_trip_lat double precision;
  v_trip_lng double precision;
BEGIN
  v_role := COALESCE(auth.role(), '');
  v_uid := auth.uid();

  IF v_role = 'anon' OR (v_uid IS NULL AND v_role IS DISTINCT FROM 'service_role') THEN
    RAISE EXCEPTION 'NEARBY_FLEET_UNAUTHENTICATED' USING ERRCODE = '42501';
  END IF;

  IF v_uid IS NOT NULL AND NOT public.passenger_map_nearby_rate_allow(v_uid) THEN
    RAISE EXCEPTION 'NEARBY_FLEET_RATE_LIMITED' USING ERRCODE = 'P0001';
  END IF;

  v_context := lower(COALESCE(NULLIF(btrim(p_map_context), ''), 'home'));
  IF v_context NOT IN ('home', 'finding') THEN
    v_context := 'home';
  END IF;

  v_lat := p_lat;
  v_lng := p_lng;

  IF v_context = 'finding' THEN
    IF p_trip_id IS NULL OR v_uid IS NULL THEN
      RETURN;
    END IF;
    SELECT t.pickup_latitude, t.pickup_longitude
      INTO v_trip_lat, v_trip_lng
      FROM public.trips t
      JOIN public.customers c ON c.id = t.passenger_id
     WHERE t.id = p_trip_id
       AND c.user_id = v_uid
       AND lower(replace(COALESCE(t.status::text, ''), '-', '_'))
         NOT IN (
           'completed', 'complete', 'finished',
           'cancelled', 'canceled', 'customer_cancelled', 'customer_canceled',
           'passenger_cancelled', 'cancelled_by_admin', 'canceled_by_admin',
           'admin_cancelled', 'admin_canceled', 'rejected', 'declined', 'failed',
           'no_driver_found', 'no_drivers_available', 'expired', 'expired_no_driver',
           'timeout', 'unfulfilled', 'no_show'
         )
     LIMIT 1;

    IF v_trip_lat IS NULL OR v_trip_lng IS NULL THEN
      RETURN;
    END IF;
    v_lat := v_trip_lat;
    v_lng := v_trip_lng;
  END IF;

  IF v_lat IS NULL OR v_lng IS NULL OR (v_lat = 0 AND v_lng = 0)
     OR v_lat < -90 OR v_lat > 90 OR v_lng < -180 OR v_lng > 180 THEN
    RETURN;
  END IF;

  -- Home: visualisation hint only — snap the query point (~8 m). Not presence proof.
  IF v_context = 'home' THEN
    v_lat := public.passenger_map_snap_degrees(v_lat, 8);
    v_lng := public.passenger_map_snap_degrees(v_lng, 8);
  END IF;

  SELECT gds.customer_nearby_drivers_radius_meters::double precision,
         COALESCE(NULLIF(gds.presence_max_age_seconds, 0), 60)
    INTO v_radius, v_presence_max
    FROM public.global_dispatch_settings gds
   WHERE gds.singleton = true;

  IF v_radius IS NULL OR v_radius <= 0 THEN
    v_radius := 8000;
  END IF;

  v_limit := GREATEST(1, LEAST(COALESCE(p_limit, 24), 40));
  v_stale := GREATEST(15, COALESCE(p_stale_seconds, 45));
  v_presence_max := GREATEST(15, COALESCE(v_presence_max, 60));

  SELECT sa.id
    INTO v_service_area_id
    FROM public.service_areas sa
   WHERE sa.is_active = true
     AND sa.archived_at IS NULL
     AND sa.geo_boundary IS NOT NULL
     AND public.point_in_polygon(v_lat, v_lng, sa.geo_boundary)
   ORDER BY sa.display_order
   LIMIT 1;

  IF v_context = 'home' AND v_service_area_id IS NULL THEN
    RETURN;
  END IF;

  SELECT s.secret INTO v_secret FROM public.passenger_map_marker_secret s WHERE s.singleton = true;
  IF v_secret IS NULL THEN
    RAISE EXCEPTION 'NEARBY_FLEET_MARKER_SECRET_MISSING' USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY
  SELECT
    (
      left(encode(
        extensions.hmac(
          convert_to(
            COALESCE(v_uid::text, 'service') || chr(31)
              || COALESCE(p_map_session::text, '') || chr(31)
              || dll.driver_id::text,
            'UTF8'
          ),
          v_secret,
          'sha256'
        ),
        'hex'
      ), 32)
    )::uuid AS driver_id,
    public.passenger_map_snap_degrees(dll.lat, 8) AS lat,
    public.passenger_map_snap_degrees(dll.lng, 8) AS lng,
    extensions.ST_Distance(
      dll.loc,
      extensions.ST_MakePoint(v_lng, v_lat)::extensions.geography
    ) AS distance_meters,
    NULL::real AS speed,
    (round(COALESCE(dll.heading, 0)::numeric / 5) * 5)::real AS heading,
    date_trunc('second', dll.updated_at)
      - make_interval(secs => (floor(EXTRACT(SECOND FROM dll.updated_at))::integer % 5)) AS updated_at
  FROM public.driver_live_locations dll
  JOIN public.drivers d ON d.id = dll.driver_id
  LEFT JOIN public.driver_presence dp ON dp.driver_id = d.id
  WHERE d.deleted_at IS NULL
    AND d.current_trip_id IS NULL
    AND lower(COALESCE(d.approval_status::text, '')) = 'approved'
    AND lower(COALESCE(d.driver_status::text, '')) = 'active'
    AND COALESCE(d.documents_approved, false) = true
    AND public.driver_passes_dispatch_online_availability_gate(
          d.is_online, d.driver_online_intent, dp.offline_reason)
    AND dll.updated_at > now() - make_interval(secs => v_stale)
    AND dp.last_heartbeat_at IS NOT NULL
    AND dp.last_heartbeat_at > now() - make_interval(secs => v_presence_max)
    AND COALESCE(dp.presence_health, 'healthy') IS DISTINCT FROM 'offline'
    AND NOT COALESCE(public.driver_location_is_frozen(d.id), false)
    AND extensions.ST_DWithin(
          dll.loc,
          extensions.ST_MakePoint(v_lng, v_lat)::extensions.geography,
          v_radius)
    AND (
      v_service_area_id IS NULL
      OR d.service_area_id = v_service_area_id
      OR EXISTS (
        SELECT 1
          FROM public.driver_service_areas dsa
         WHERE dsa.driver_id = d.id
           AND dsa.service_area_id = v_service_area_id
      )
    )
    AND (
      p_vehicle_type_id IS NULL
      OR NOT EXISTS (
        SELECT 1
          FROM public.driver_vehicle_categories dvc_any
         WHERE dvc_any.driver_id = d.id
      )
      OR EXISTS (
        SELECT 1
          FROM public.driver_vehicle_categories dvc
         WHERE dvc.driver_id = d.id
           AND dvc.vehicle_type_id = p_vehicle_type_id
      )
    )
  ORDER BY 4
  LIMIT v_limit;
END;
$function$;

COMMENT ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid, text, uuid, uuid) IS
  'Customer decorative fleet. HMAC marker ids (not drivers.id). Home snaps query point; Finding uses owned trip pickup. Rate-limited. speed NULL. Not dispatch_trip_offers. Transitional column name driver_id is a derived UUID.';

REVOKE ALL ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid, text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid, text, uuid, uuid) TO authenticated, service_role;
