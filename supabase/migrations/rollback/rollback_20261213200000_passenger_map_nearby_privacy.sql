-- Restore 6-arg passenger_map_nearby_drivers from 20261213180000.
-- Re-apply that migration after this rollback. Drops privacy tables.

DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid, text, uuid, uuid);
DROP FUNCTION IF EXISTS public.passenger_map_nearby_rate_allow(uuid);
DROP FUNCTION IF EXISTS public.passenger_map_snap_degrees(double precision, double precision);
DROP TABLE IF EXISTS public.passenger_map_nearby_rate;
DROP TABLE IF EXISTS public.passenger_map_marker_secret;
