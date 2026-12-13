-- Isolated PostGIS verification of the 9-arg passenger_map_nearby_drivers privacy RPC.
-- Disposable Docker / local PostGIS only. Never production. No invented prod drivers.
\set ON_ERROR_STOP 1
BEGIN;
SET client_min_messages = notice;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- Migration search_path expects extensions.ST_* (Supabase layout).
CREATE OR REPLACE FUNCTION extensions.st_dwithin(geography, geography, double precision)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $f$ SELECT public.ST_DWithin($1,$2,$3) $f$;
CREATE OR REPLACE FUNCTION extensions.st_distance(geography, geography)
RETURNS double precision LANGUAGE sql IMMUTABLE AS $f$ SELECT public.ST_Distance($1,$2) $f$;
CREATE OR REPLACE FUNCTION extensions.st_makepoint(double precision, double precision)
RETURNS geometry LANGUAGE sql IMMUTABLE AS $f$ SELECT public.ST_MakePoint($1,$2) $f$;
-- Supabase installs PostGIS types into extensions; emulate the cast target.
DO $$
BEGIN
  CREATE DOMAIN extensions.geography AS public.geography;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE OR REPLACE FUNCTION extensions.geography(geometry)
RETURNS extensions.geography LANGUAGE sql IMMUTABLE AS $f$ SELECT $1::public.geography::extensions.geography $f$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
END $$;

CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT COALESCE(NULLIF(current_setting('test.role', true), ''), 'authenticated') $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;

CREATE TABLE public.global_dispatch_settings (
  singleton boolean PRIMARY KEY DEFAULT true,
  customer_nearby_drivers_radius_meters integer DEFAULT 8000,
  presence_max_age_seconds integer DEFAULT 60
);
INSERT INTO public.global_dispatch_settings VALUES (true, 8000, 60);

CREATE TABLE public.service_areas (
  id uuid PRIMARY KEY,
  is_active boolean DEFAULT true,
  archived_at timestamptz,
  geo_boundary jsonb,
  display_order integer DEFAULT 1
);

-- MK-ish box as polygon ring (lat,lng pairs) for point_in_polygon stub.
INSERT INTO public.service_areas VALUES (
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  true, NULL,
  '{"type":"Polygon","coordinates":[[[-0.90,51.95],[-0.60,51.95],[-0.60,52.15],[-0.90,52.15],[-0.90,51.95]]]}'::jsonb,
  1
);

CREATE OR REPLACE FUNCTION public.point_in_polygon(p_lat double precision, p_lng double precision, p_boundary jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_lat BETWEEN 51.95 AND 52.15 AND p_lng BETWEEN -0.90 AND -0.60;
$$;

CREATE OR REPLACE FUNCTION public.driver_passes_dispatch_online_availability_gate(
  p_is_online boolean, p_intent boolean, p_offline_reason text
) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT COALESCE(p_is_online, false) OR COALESCE(p_intent, false);
$$;

CREATE OR REPLACE FUNCTION public.driver_location_is_frozen(p_driver_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;

CREATE TABLE public.customers (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL
);
CREATE TABLE public.trips (
  id uuid PRIMARY KEY,
  passenger_id uuid REFERENCES public.customers(id),
  status text,
  pickup_latitude double precision,
  pickup_longitude double precision
);

CREATE TABLE public.drivers (
  id uuid PRIMARY KEY,
  deleted_at timestamptz,
  current_trip_id uuid,
  approval_status text DEFAULT 'approved',
  driver_status text DEFAULT 'active',
  documents_approved boolean DEFAULT true,
  is_online boolean DEFAULT true,
  driver_online_intent boolean DEFAULT true,
  service_area_id uuid
);

CREATE TABLE public.driver_presence (
  driver_id uuid PRIMARY KEY REFERENCES public.drivers(id),
  last_heartbeat_at timestamptz,
  presence_health text DEFAULT 'healthy',
  offline_reason text
);

CREATE TABLE public.driver_live_locations (
  driver_id uuid PRIMARY KEY REFERENCES public.drivers(id),
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  loc geography(Point,4326),
  heading real,
  speed real,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.driver_service_areas (
  driver_id uuid,
  service_area_id uuid
);

CREATE TABLE public.driver_vehicle_categories (
  driver_id uuid,
  vehicle_type_id uuid
);

-- Seed synthetic eligible drivers around MK (52.04, -0.76).
DO $$
DECLARE
  i int;
  d uuid;
  lat double precision;
  lng double precision;
BEGIN
  FOR i IN 1..60 LOOP
    d := ('bbbbbbbb-bbbb-4bbb-8bbb-' || lpad(to_hex(i), 12, '0'))::uuid;
    lat := 52.04 + (i % 10) * 0.001;
    lng := -0.76 + (i / 10) * 0.001;
    INSERT INTO public.drivers (id, service_area_id)
    VALUES (d, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    INSERT INTO public.driver_presence (driver_id, last_heartbeat_at)
    VALUES (d, now());
    INSERT INTO public.driver_live_locations (driver_id, lat, lng, loc, heading, speed, updated_at)
    VALUES (
      d, lat, lng,
      ST_SetSRID(ST_MakePoint(lng, lat), 4326)::geography,
      (i * 17) % 360,
      5,
      now()
    );
  END LOOP;
END $$;

INSERT INTO public.customers VALUES
  ('cccccccc-cccc-4ccc-8ccc-ccccccccccc1', '11111111-1111-4111-8111-111111111111');
INSERT INTO public.trips VALUES
  ('dddddddd-dddd-4ddd-8ddd-ddddddddddd1', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
   'searching', 52.0406, -0.7594),
  ('dddddddd-dddd-4ddd-8ddd-ddddddddddd2', 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
   'completed', 51.50, -0.12);

\i supabase/migrations/20261213200000_passenger_map_nearby_privacy.sql

-- Auth as customer
SELECT set_config('test.role', 'authenticated', true);
SELECT set_config('test.uid', '11111111-1111-4111-8111-111111111111', true);

DO $$
DECLARE
  n0 int; n1 int; n6 int; n40 int; n60 int;
  t0 timestamptz; elapsed double precision;
  mid uuid; mid2 uuid;
  sess uuid := '22222222-2222-4222-8222-222222222222';
  raw_id uuid;
BEGIN
  -- Anon denied
  PERFORM set_config('test.role', 'anon', true);
  PERFORM set_config('test.uid', '', true);
  BEGIN
    PERFORM * FROM public.passenger_map_nearby_drivers(52.04, -0.76);
    RAISE EXCEPTION 'anon must be denied';
  EXCEPTION WHEN insufficient_privilege OR SQLSTATE '42501' THEN
    NULL;
  END;
  PERFORM set_config('test.role', 'authenticated', true);
  PERFORM set_config('test.uid', '11111111-1111-4111-8111-111111111111', true);

  -- Pool timings (Home)
  DELETE FROM public.passenger_map_nearby_rate;
  t0 := clock_timestamp();
  SELECT count(*) INTO n0 FROM public.passenger_map_nearby_drivers(
    50.0, 0.0, NULL, 40, 45, NULL, 'home', NULL, sess);
  elapsed := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);
  RAISE NOTICE 'postgis_pool n=0 (outside SA) count=% elapsed_ms=%', n0, elapsed;
  IF n0 <> 0 THEN RAISE EXCEPTION 'outside SA must be empty'; END IF;

  -- Limit populations by temporarily freezing extras via deleted_at
  UPDATE public.drivers SET deleted_at = now() WHERE id NOT IN (
    SELECT driver_id FROM public.driver_live_locations ORDER BY driver_id LIMIT 0
  );
  DELETE FROM public.passenger_map_nearby_rate;
  t0 := clock_timestamp();
  SELECT count(*) INTO n0 FROM public.passenger_map_nearby_drivers(
    52.04, -0.76, NULL, 40, 45, NULL, 'home', NULL, sess);
  elapsed := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);
  RAISE NOTICE 'postgis_pool eligible=0 count=% elapsed_ms=%', n0, elapsed;

  UPDATE public.drivers SET deleted_at = NULL;
  UPDATE public.drivers SET deleted_at = now()
   WHERE id NOT IN (SELECT driver_id FROM public.driver_live_locations ORDER BY driver_id LIMIT 1);
  DELETE FROM public.passenger_map_nearby_rate;
  t0 := clock_timestamp();
  SELECT count(*) INTO n1 FROM public.passenger_map_nearby_drivers(
    52.04, -0.76, NULL, 40, 45, NULL, 'home', NULL, sess);
  elapsed := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);
  RAISE NOTICE 'postgis_pool eligible=1 count=% elapsed_ms=%', n1, elapsed;
  IF n1 < 1 THEN RAISE EXCEPTION 'expected >=1'; END IF;

  UPDATE public.drivers SET deleted_at = NULL;
  UPDATE public.drivers SET deleted_at = now()
   WHERE id NOT IN (SELECT driver_id FROM public.driver_live_locations ORDER BY driver_id LIMIT 6);
  DELETE FROM public.passenger_map_nearby_rate;
  t0 := clock_timestamp();
  SELECT count(*) INTO n6 FROM public.passenger_map_nearby_drivers(
    52.04, -0.76, NULL, 40, 45, NULL, 'home', NULL, sess);
  elapsed := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);
  RAISE NOTICE 'postgis_pool eligible=6 count=% elapsed_ms=%', n6, elapsed;

  UPDATE public.drivers SET deleted_at = NULL;
  UPDATE public.drivers SET deleted_at = now()
   WHERE id NOT IN (SELECT driver_id FROM public.driver_live_locations ORDER BY driver_id LIMIT 40);
  DELETE FROM public.passenger_map_nearby_rate;
  t0 := clock_timestamp();
  SELECT count(*) INTO n40 FROM public.passenger_map_nearby_drivers(
    52.04, -0.76, NULL, 40, 45, NULL, 'home', NULL, sess);
  elapsed := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);
  RAISE NOTICE 'postgis_pool eligible=40 count=% elapsed_ms=%', n40, elapsed;

  UPDATE public.drivers SET deleted_at = NULL;
  DELETE FROM public.passenger_map_nearby_rate;
  t0 := clock_timestamp();
  SELECT count(*) INTO n60 FROM public.passenger_map_nearby_drivers(
    52.04, -0.76, NULL, 40, 45, NULL, 'home', NULL, sess);
  elapsed := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);
  RAISE NOTICE 'postgis_pool eligible=60 capped count=% elapsed_ms=%', n60, elapsed;
  IF n60 > 40 THEN RAISE EXCEPTION 'limit must cap at 40'; END IF;

  -- HMAC ≠ raw driver id; stable across calls in session
  DELETE FROM public.passenger_map_nearby_rate;
  SELECT driver_id INTO mid FROM public.passenger_map_nearby_drivers(
    52.04, -0.76, NULL, 1, 45, NULL, 'home', NULL, sess) LIMIT 1;
  SELECT driver_id INTO mid2 FROM public.passenger_map_nearby_drivers(
    52.04, -0.76, NULL, 1, 45, NULL, 'home', NULL, sess) LIMIT 1;
  SELECT driver_id INTO raw_id FROM public.driver_live_locations ORDER BY driver_id LIMIT 1;
  IF mid IS NULL OR mid = raw_id THEN RAISE EXCEPTION 'marker must be HMAC not raw'; END IF;
  IF mid <> mid2 THEN RAISE EXCEPTION 'marker must be stable in session'; END IF;

  -- Legacy named args only (defaults) still work after 6-arg drop
  DELETE FROM public.passenger_map_nearby_rate;
  PERFORM * FROM public.passenger_map_nearby_drivers(
    p_lat := 52.04, p_lng := -0.76, p_limit := 6, p_stale_seconds := 45);

  -- Finding uses trip pickup; completed trip rejected
  DELETE FROM public.passenger_map_nearby_rate;
  SELECT count(*) INTO n0 FROM public.passenger_map_nearby_drivers(
    51.5, -0.12, NULL, 40, 45, NULL, 'finding',
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd2', sess);
  IF n0 <> 0 THEN RAISE EXCEPTION 'completed trip must not query'; END IF;

  SELECT count(*) INTO n1 FROM public.passenger_map_nearby_drivers(
    0, 0, NULL, 40, 45, NULL, 'finding',
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd1', sess);
  IF n1 < 1 THEN RAISE EXCEPTION 'live finding trip must bind pickup'; END IF;

  -- Client home context cannot use foreign trip to walk London
  SELECT count(*) INTO n0 FROM public.passenger_map_nearby_drivers(
    51.5, -0.12, NULL, 40, 45, NULL, 'home',
    'dddddddd-dddd-4ddd-8ddd-ddddddddddd2', sess);
  IF n0 <> 0 THEN RAISE EXCEPTION 'home outside SA must stay empty'; END IF;

  RAISE NOTICE 'ALL_PASSENGER_MAP_PRIVACY_POSTGIS_CHECKS_PASSED';
END $$;

-- EXPLAIN for 6 eligible
UPDATE public.drivers SET deleted_at = NULL;
UPDATE public.drivers SET deleted_at = now()
 WHERE id NOT IN (SELECT driver_id FROM public.driver_live_locations ORDER BY driver_id LIMIT 6);
DELETE FROM public.passenger_map_nearby_rate;
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT * FROM public.passenger_map_nearby_drivers(
  52.04, -0.76, NULL, 40, 45, NULL, 'home', NULL,
  '22222222-2222-4222-8222-222222222222');

ROLLBACK;
