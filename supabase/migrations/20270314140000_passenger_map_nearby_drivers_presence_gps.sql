-- Corrective: passenger_map_nearby_drivers GPS SSOT = driver_presence for idle fleet.
-- Does NOT rewrite 20261213180000. Preserves eligibility gates from that migration.
-- Does NOT upsert driver_live_locations for idle drivers (active-trip dll remains trip-only).
-- Does NOT change find_nearby_drivers, dispatch, or Admin radius singleton values.

CREATE OR REPLACE FUNCTION public.passenger_map_nearby_drivers(
  p_lat double precision,
  p_lng double precision,
  p_radius_meters double precision DEFAULT NULL,
  p_limit integer DEFAULT 24,
  p_stale_seconds integer DEFAULT 45,
  p_vehicle_type_id uuid DEFAULT NULL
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
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_radius double precision;
  v_limit integer;
  v_stale integer;
  v_presence_max integer;
  v_service_area_id uuid;
BEGIN
  IF p_lat IS NULL OR p_lng IS NULL OR (p_lat = 0 AND p_lng = 0) THEN
    RETURN;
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
     AND public.point_in_polygon(p_lat, p_lng, sa.geo_boundary)
   ORDER BY sa.display_order
   LIMIT 1;

  RETURN QUERY
  SELECT
    d.id AS driver_id,
    dp.lat,
    dp.lng,
    public.haversine_meters(p_lat, p_lng, dp.lat, dp.lng)::double precision AS distance_meters,
    COALESCE(dp.speed, 0)::real AS speed,
    COALESCE(dp.heading, 0)::real AS heading,
    -- Client stale mapping uses this column: GPS sample time only (never heartbeat / row updated_at).
    COALESCE(dp.last_gps_sample_at, dp.last_location_at) AS updated_at
  FROM public.drivers d
  INNER JOIN public.driver_presence dp ON dp.driver_id = d.id
  WHERE d.deleted_at IS NULL
    AND d.current_trip_id IS NULL
    AND lower(COALESCE(d.approval_status::text, '')) = 'approved'
    AND lower(COALESCE(d.driver_status::text, '')) = 'active'
    AND COALESCE(d.documents_approved, false) = true
    AND public.driver_passes_dispatch_online_availability_gate(
          d.is_online, d.driver_online_intent, dp.offline_reason)
    AND dp.lat IS NOT NULL
    AND dp.lng IS NOT NULL
    AND NOT (dp.lat = 0 AND dp.lng = 0)
    -- GPS freshness: actual sample timestamp only (heartbeat must not freshen stale coords).
    AND COALESCE(dp.last_gps_sample_at, dp.last_location_at) IS NOT NULL
    AND COALESCE(dp.last_gps_sample_at, dp.last_location_at)
          > now() - make_interval(secs => v_stale)
    AND dp.last_heartbeat_at IS NOT NULL
    AND dp.last_heartbeat_at > now() - make_interval(secs => v_presence_max)
    AND COALESCE(dp.presence_health, 'healthy') IS DISTINCT FROM 'offline'
    AND NOT COALESCE(public.driver_location_is_frozen(d.id), false)
    AND public.haversine_meters(p_lat, p_lng, dp.lat, dp.lng) <= v_radius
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

COMMENT ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) IS
  'Customer map decorative fleet. GPS SSOT = driver_presence (idle publish). Eligibility: idle+approved+documents+online-gate+presence-HB+GPS-sample-fresh+not frozen+service-area. Admin radius customer_nearby_drivers_radius_meters. Not dispatch_trip_offers. Does not read driver_live_locations.';

REVOKE ALL ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) TO authenticated, service_role;
