CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql AS $$ SELECT coalesce(current_setting('test.role', true), 'authenticated') $$;

CREATE TABLE public.vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid,
  license_plate text,
  approval_status text,
  operational_status text DEFAULT 'active'
);
CREATE TABLE public.driver_internal_profiles (
  driver_id uuid PRIMARY KEY,
  council_licence_authority text
);
CREATE TABLE public.drivers (
  id uuid PRIMARY KEY,
  driver_code text,
  first_name text,
  last_name text,
  approval_status text DEFAULT 'approved'
);
CREATE TABLE public.service_areas (id uuid PRIMARY KEY, name text);
CREATE TABLE public.trips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid,
  status text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  cancelled_at timestamptz,
  trip_number text,
  trip_code text,
  assigned_at timestamptz,
  scheduled_accepted_at timestamptz,
  financial_outcome text,
  passenger_name text,
  passenger_phone text,
  pickup_address text,
  dropoff_address text,
  service_area_id uuid,
  dispatch_status text,
  dispatch_mode text,
  vehicle_registration_snapshot text,
  licensing_council_snapshot text,
  licensing_council_verified boolean NOT NULL DEFAULT false
);

CREATE OR REPLACE FUNCTION public.resolve_current_vehicle_id(p_driver_id uuid)
RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT id FROM public.vehicles
  WHERE driver_id = p_driver_id
    AND coalesce(operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
  LIMIT 1;
$$;
CREATE FUNCTION public.staff_has_page_access(text) RETURNS boolean LANGUAGE sql AS $$
  SELECT coalesce(current_setting('test.allowed', true), 'true') = 'true';
$$;
CREATE FUNCTION public.test_assert(boolean, text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF $1 IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', $2; END IF;
  RAISE NOTICE 'PASS: %', $2;
END;
$$;
