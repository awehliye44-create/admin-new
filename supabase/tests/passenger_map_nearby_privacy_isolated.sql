-- Isolated privacy helpers (snap, HMAC marker, burst limiter). No production DB.
-- Run: scripts/run-passenger-map-privacy-isolated.sh
\set ON_ERROR_STOP 1
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS auth;

CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT COALESCE(NULLIF(current_setting('test.role', true), ''), 'authenticated') $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;

CREATE TABLE public.passenger_map_marker_secret (
  singleton boolean PRIMARY KEY DEFAULT true,
  secret bytea NOT NULL
);
INSERT INTO public.passenger_map_marker_secret VALUES (true, gen_random_bytes(32));

CREATE UNLOGGED TABLE public.passenger_map_nearby_rate (
  user_id uuid PRIMARY KEY,
  window_10s_start timestamptz NOT NULL,
  hits_10s integer NOT NULL,
  window_60s_start timestamptz NOT NULL,
  hits_60s integer NOT NULL
);

CREATE FUNCTION public.passenger_map_snap_degrees(p_deg double precision, p_meters double precision)
RETURNS double precision LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_deg IS NULL OR p_meters IS NULL OR p_meters <= 0 THEN p_deg
    ELSE round(p_deg / (p_meters / 111320.0)) * (p_meters / 111320.0)
  END;
$$;

CREATE FUNCTION public.passenger_map_nearby_rate_allow(p_user_id uuid)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_row public.passenger_map_nearby_rate%ROWTYPE;
  v_hits10 integer;
  v_hits60 integer;
  v_start10 timestamptz;
  v_start60 timestamptz;
  v_inserted uuid;
BEGIN
  IF p_user_id IS NULL THEN RETURN true; END IF;
  INSERT INTO public.passenger_map_nearby_rate VALUES (p_user_id, v_now, 1, v_now, 1)
  ON CONFLICT (user_id) DO NOTHING
  RETURNING user_id INTO v_inserted;
  IF v_inserted IS NOT NULL THEN RETURN true; END IF;
  SELECT * INTO v_row FROM public.passenger_map_nearby_rate WHERE user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_start10 := v_row.window_10s_start; v_hits10 := v_row.hits_10s;
  IF v_now - v_row.window_10s_start > interval '10 seconds' THEN v_start10 := v_now; v_hits10 := 0; END IF;
  v_start60 := v_row.window_60s_start; v_hits60 := v_row.hits_60s;
  IF v_now - v_row.window_60s_start > interval '60 seconds' THEN v_start60 := v_now; v_hits60 := 0; END IF;
  IF v_hits10 >= 8 OR v_hits60 >= 16 THEN RETURN false; END IF;
  UPDATE public.passenger_map_nearby_rate
     SET window_10s_start = v_start10, hits_10s = v_hits10 + 1,
         window_60s_start = v_start60, hits_60s = v_hits60 + 1
   WHERE user_id = p_user_id;
  RETURN true;
END;
$$;

CREATE FUNCTION public.passenger_map_marker_uuid(p_uid uuid, p_session uuid, p_driver uuid)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT left(encode(hmac(
    convert_to(COALESCE(p_uid::text,'service') || chr(31) || COALESCE(p_session::text,'') || chr(31) || p_driver::text, 'UTF8'),
    (SELECT secret FROM public.passenger_map_marker_secret WHERE singleton),
    'sha256'
  ), 'hex'), 32)::uuid;
$$;

DO $$
DECLARE
  u uuid := '11111111-1111-4111-8111-111111111111';
  d1 uuid := 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  d2 uuid := 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  s uuid := '22222222-2222-4222-8222-222222222222';
  m1 uuid; m2 uuid; m1b uuid;
  i int;
  t0 timestamptz;
  rate_ms double precision;
  hmac_ms double precision;
  n int;
  allowed int;
BEGIN
  IF public.passenger_map_snap_degrees(52.040612, 8) = 52.040612 THEN
    RAISE EXCEPTION 'snap should generalise 8m';
  END IF;
  IF abs(public.passenger_map_snap_degrees(52.040612, 8)
       - public.passenger_map_snap_degrees(52.040620, 8)) > 1e-9 THEN
    RAISE EXCEPTION 'snap must be deterministic for nearby points in the same cell';
  END IF;

  m1 := public.passenger_map_marker_uuid(u, s, d1);
  m2 := public.passenger_map_marker_uuid(u, s, d2);
  m1b := public.passenger_map_marker_uuid(u, s, d1);
  IF m1 = d1 OR m2 = d2 THEN RAISE EXCEPTION 'marker must not equal driver uuid'; END IF;
  IF m1 <> m1b THEN RAISE EXCEPTION 'marker must be stable in session'; END IF;
  IF m1 = m2 THEN RAISE EXCEPTION 'markers must differ per driver'; END IF;
  IF public.passenger_map_marker_uuid('33333333-3333-4333-8333-333333333333', s, d1) = m1 THEN
    RAISE EXCEPTION 'markers must not correlate across customers';
  END IF;

  allowed := 0;
  FOR i IN 1..20 LOOP
    IF public.passenger_map_nearby_rate_allow(u) THEN allowed := allowed + 1; END IF;
  END LOOP;
  IF allowed <> 8 THEN
    RAISE EXCEPTION '10s burst should allow 8, got %', allowed;
  END IF;

  -- Session ids are not in the limiter key: two sessions share the user budget.
  DELETE FROM public.passenger_map_nearby_rate;
  allowed := 0;
  FOR i IN 1..8 LOOP
    IF public.passenger_map_nearby_rate_allow(u) THEN allowed := allowed + 1; END IF;
  END LOOP;
  IF public.passenger_map_nearby_rate_allow(u) THEN
    RAISE EXCEPTION 'same user must share budget across sessions';
  END IF;
  IF NOT public.passenger_map_nearby_rate_allow('44444444-4444-4444-8444-444444444444') THEN
    RAISE EXCEPTION 'different user must have an independent budget';
  END IF;

  -- HMAC + snap cost for 0 / 1 / 6 / 40 / 200 synthetic drivers (no PostGIS).
  DECLARE
    sizes int[] := ARRAY[0, 1, 6, 40, 200];
    sz int;
    idx int;
    elapsed double precision;
  BEGIN
    FOREACH sz IN ARRAY sizes LOOP
      t0 := clock_timestamp();
      FOR idx IN 1..GREATEST(sz, 1) LOOP
        IF sz = 0 THEN
          EXIT;
        END IF;
        PERFORM public.passenger_map_snap_degrees(52.04 + idx * 0.00001, 8);
        PERFORM public.passenger_map_marker_uuid(u, s, gen_random_uuid());
      END LOOP;
      elapsed := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);
      RAISE NOTICE 'privacy_pool n=% elapsed_ms=%', sz, elapsed;
    END LOOP;
  END;

  t0 := clock_timestamp();
  DELETE FROM public.passenger_map_nearby_rate;
  FOR i IN 1..6 LOOP
    PERFORM public.passenger_map_nearby_rate_allow(u);
  END LOOP;
  rate_ms := 1000 * EXTRACT(EPOCH FROM clock_timestamp() - t0);

  RAISE NOTICE 'privacy_isolated PASS rate_6_ms=% snap_ok marker_stable', rate_ms;
END $$;

ROLLBACK;
