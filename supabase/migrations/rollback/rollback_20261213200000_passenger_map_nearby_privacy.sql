-- Emergency disable of nearby-fleet privacy RPC.
-- Do NOT re-create the 6-arg passenger_map_nearby_drivers that returns raw
-- drivers.id. Routine recovery is a forward-fix of the 9-arg HMAC function.
-- This script drops the 9-arg function only. Decorative fleet will 404 until
-- 20261213200000 (or a forward-fix of it) is re-applied.

DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid, text, uuid, uuid);
DROP FUNCTION IF EXISTS public.passenger_map_nearby_rate_allow(uuid);
DROP FUNCTION IF EXISTS public.passenger_map_snap_degrees(double precision, double precision);
-- Keep passenger_map_marker_secret so a re-apply does not mint a new HMAC key
-- (that would remap every in-flight marker). Rate table may be dropped.
DROP TABLE IF EXISTS public.passenger_map_nearby_rate;
