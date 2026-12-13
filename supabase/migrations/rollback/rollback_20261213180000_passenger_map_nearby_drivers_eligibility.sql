-- Restore passenger_map_nearby_drivers wrapper from 20261204130000.
-- Does not change stored radius values or find_nearby_drivers.

ALTER TABLE public.global_dispatch_settings
  ALTER COLUMN customer_nearby_drivers_radius_meters SET DEFAULT 25000;

DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid);

CREATE OR REPLACE FUNCTION public.passenger_map_nearby_drivers(
  p_lat double precision,
  p_lng double precision,
  p_radius_meters double precision DEFAULT NULL,
  p_limit integer DEFAULT 24,
  p_stale_seconds integer DEFAULT 45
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
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $function$
  SELECT
    f.driver_id,
    f.lat,
    f.lng,
    f.distance_meters,
    f.speed::real,
    f.heading::real,
    f.updated_at
  FROM public.find_nearby_drivers(
    p_lat,
    p_lng,
    (
      SELECT gds.customer_nearby_drivers_radius_meters::double precision
      FROM public.global_dispatch_settings gds
      WHERE gds.singleton = true
    ),
    p_limit,
    p_stale_seconds
  ) f;
$function$;

REVOKE ALL ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer) TO authenticated, service_role;
