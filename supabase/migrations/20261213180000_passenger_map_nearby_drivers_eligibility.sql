-- Decorative Customer map fleet eligibility (not dispatch execution).
-- Column default for *new* rows is 8000 m. Existing singleton values are not
-- rewritten (operator-configured radii stay).
-- Aligns passenger_map_nearby_drivers with idle / presence / frozen / service-area
-- / approval gates used by dispatch, without calling dispatch_trip_offers.

DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer);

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
    dll.driver_id,
    dll.lat,
    dll.lng,
    extensions.ST_Distance(
      dll.loc,
      extensions.ST_MakePoint(p_lng, p_lat)::extensions.geography
    ) AS distance_meters,
    dll.speed,
    dll.heading,
    dll.updated_at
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
          extensions.ST_MakePoint(p_lng, p_lat)::extensions.geography,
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

COMMENT ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) IS
  'Customer map decorative fleet. Admin radius customer_nearby_drivers_radius_meters (recommended urban default 8000). Idle+approved+documents+presence-fresh+not frozen+service-area. Not dispatch_trip_offers.';

REVOKE ALL ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) TO authenticated, service_role;

-- find_nearby_drivers is left unchanged (service_role helper; not dispatch_trip_offers).

ALTER TABLE public.global_dispatch_settings
  ALTER COLUMN customer_nearby_drivers_radius_meters SET DEFAULT 8000;

COMMENT ON COLUMN public.global_dispatch_settings.customer_nearby_drivers_radius_meters IS
  'Customer map nearby-driver display radius in meters (1000–100000). Default 8000 for new rows. Existing singleton is not rewritten. Not a dispatch radius.';
