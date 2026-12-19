CREATE ROLE authenticated; CREATE ROLE anon; CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('test.uid', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT coalesce(NULLIF(current_setting('test.role', true), ''), 'authenticated') $$;
GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;

CREATE TABLE public.drivers (id uuid PRIMARY KEY, driver_code text, first_name text, last_name text, deleted_at timestamptz);
CREATE TABLE public.service_areas (id uuid PRIMARY KEY, name text);
CREATE TABLE public.corporate_accounts (id uuid PRIMARY KEY, company_name text);
CREATE TABLE public.staff_profiles (user_id uuid PRIMARY KEY, full_name text, is_owner boolean DEFAULT false, is_active boolean DEFAULT true);
CREATE TABLE public.trips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  passenger_id uuid, passenger_name text, passenger_phone text,
  driver_id uuid REFERENCES public.drivers(id) ON DELETE SET NULL,
  previous_driver_id uuid REFERENCES public.drivers(id) ON DELETE SET NULL,
  pickup_address text NOT NULL DEFAULT 'Pickup', pickup_latitude double precision, pickup_longitude double precision,
  dropoff_address text NOT NULL DEFAULT 'Dropoff', dropoff_latitude double precision, dropoff_longitude double precision,
  stops jsonb, status text, booking_source text,
  created_at timestamptz NOT NULL DEFAULT now(), scheduled_at timestamptz, assigned_at timestamptz,
  scheduled_accepted_at timestamptz, arrived_at timestamptz, pickup_arrived_at timestamptz,
  started_at timestamptz, completed_at timestamptz, cancelled_at timestamptz,
  cancelled_by text, cancelled_by_role text, cancellation_reason text, cancel_reason text,
  quoted_fare_pence integer, estimated_total_pence integer, final_fare_pence integer, gross_fare_pence integer,
  currency text, currency_code text, trip_number text, trip_code text, financial_outcome text,
  service_area_id uuid, service_area_code text, corporate_account_id uuid,
  dispatch_status text, dispatch_mode text, tip_amount_pence integer,
  vehicle_registration_snapshot text, licensing_council_snapshot text,
  licensing_council_verified boolean NOT NULL DEFAULT false
);
CREATE TABLE public.ride_offers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), trip_id uuid REFERENCES public.trips(id) ON DELETE CASCADE, status text, responded_at timestamptz);
CREATE TABLE public.audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event_type text, trip_id uuid, details jsonb, created_at timestamptz NOT NULL DEFAULT now());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.trips, public.ride_offers, public.audit_logs TO authenticated, service_role;

CREATE FUNCTION public.staff_has_page_access(text) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(current_setting('test.allowed', true), 'true') = 'true' $$;
CREATE FUNCTION public.staff_is_active_owner() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$
  SELECT EXISTS (SELECT 1 FROM public.staff_profiles WHERE user_id = auth.uid() AND is_owner AND is_active) $$;

-- Behaviour before this change (copied from the live database definitions).
CREATE FUNCTION public.enforce_trip_booking_retention() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
BEGIN
  IF OLD.created_at > now() - interval '12 months' THEN
    RAISE EXCEPTION 'Booking records must be retained for at least 12 months' USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END; $$;
CREATE TRIGGER tr_enforce_trip_booking_retention BEFORE DELETE ON public.trips FOR EACH ROW EXECUTE FUNCTION public.enforce_trip_booking_retention();
CREATE FUNCTION public.audit_logs_retention_cleanup(p_keep_days integer DEFAULT 90) RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $$
DECLARE v_deleted integer;
BEGIN
  DELETE FROM public.audit_logs WHERE created_at < now() - make_interval(days => GREATEST(p_keep_days, 30));
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END; $$;
CREATE FUNCTION public.admin_booking_register_export(p_start timestamptz, p_end timestamptz, p_council text DEFAULT NULL) RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{"ok":true}'::jsonb $$;
CREATE FUNCTION public.admin_booking_register_filter_options() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{"ok":true}'::jsonb $$;

-- Existing bookings, created before the change.
INSERT INTO public.drivers VALUES
  ('00000000-0000-0000-0000-0000000000d1', 'MK001', 'Amina', 'Yusuf', NULL),
  ('00000000-0000-0000-0000-0000000000d2', 'MK002', 'Deleted', 'Driver', now());
INSERT INTO public.service_areas VALUES ('00000000-0000-0000-0000-0000000000a1', 'Milton Keynes'), ('00000000-0000-0000-0000-0000000000a2', 'Banadir');
INSERT INTO public.corporate_accounts VALUES ('00000000-0000-0000-0000-0000000000c1', 'Acme Ltd');
INSERT INTO public.staff_profiles VALUES
  ('00000000-0000-0000-0000-00000000aaa1', 'Olivia Owner', true, true),
  ('00000000-0000-0000-0000-00000000aaa2', 'Sam Support', false, true);
INSERT INTO public.trips (id, passenger_id, passenger_name, passenger_phone, driver_id, previous_driver_id, status, booking_source,
  created_at, scheduled_at, assigned_at, pickup_arrived_at, started_at, completed_at, cancelled_at, cancelled_by_role, cancellation_reason,
  estimated_total_pence, final_fare_pence, gross_fare_pence, currency_code, trip_number, service_area_id, corporate_account_id,
  vehicle_registration_snapshot, licensing_council_snapshot, licensing_council_verified) VALUES
  ('00000000-0000-0000-0000-000000000001', gen_random_uuid(), 'Pat Passenger', '07000000001', '00000000-0000-0000-0000-0000000000d1', NULL, 'completed', 'choose_ride',
    now() - interval '13 months', NULL, now() - interval '13 months', now() - interval '13 months', now() - interval '13 months', now() - interval '13 months', NULL, NULL, NULL,
    850, 900, 900, 'gbp', 'MK-001', '00000000-0000-0000-0000-0000000000a1', NULL, 'KX23 EHE', 'Milton Keynes Council', true),
  ('00000000-0000-0000-0000-000000000002', gen_random_uuid(), 'Chris Cancelled', '07000000002', NULL, '00000000-0000-0000-0000-0000000000d2', 'cancelled', 'admin',
    now() - interval '20 days', NULL, NULL, NULL, NULL, NULL, now() - interval '20 days', 'passenger', 'Changed plans',
    500, NULL, 500, 'gbp', 'MK-002', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000c1', NULL, NULL, false),
  ('00000000-0000-0000-0000-000000000003', gen_random_uuid(), 'Eve Expired', NULL, NULL, NULL, 'expired', 'whatsapp_booking',
    now() - interval '3 days', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    700, NULL, NULL, 'gbp', 'BN-001', '00000000-0000-0000-0000-0000000000a2', NULL, NULL, NULL, false),
  ('00000000-0000-0000-0000-000000000004', gen_random_uuid(), 'Nora Noshow', '07000000004', NULL, '00000000-0000-0000-0000-0000000000d1', 'no_show', 'choose_ride',
    now() - interval '2 days', NULL, now() - interval '2 days', now() - interval '2 days', NULL, NULL, now() - interval '2 days', 'driver', NULL,
    600, 400, 400, 'gbp', 'MK-004', '00000000-0000-0000-0000-0000000000a1', NULL, 'KX23 EHE', 'Milton Keynes Council', true),
  ('00000000-0000-0000-0000-000000000005', gen_random_uuid(), 'Olga Old', '07000000005', NULL, NULL, 'completed', 'choose_ride',
    now() - interval '30 months', NULL, NULL, NULL, now() - interval '30 months', now() - interval '30 months', NULL, NULL, NULL,
    800, 800, 800, 'gbp', 'MK-OLD', '00000000-0000-0000-0000-0000000000a1', NULL, NULL, NULL, false),
  ('00000000-0000-0000-0000-000000000006', gen_random_uuid(), 'Lena Late', '07000000006', NULL, NULL, 'completed', 'choose_ride',
    now() - interval '30 months', now() - interval '23 months', NULL, NULL, now() - interval '23 months', now() - interval '23 months', NULL, NULL, NULL,
    800, 800, 800, 'gbp', 'MK-LATE', '00000000-0000-0000-0000-0000000000a1', NULL, NULL, NULL, false),
  ('00000000-0000-0000-0000-000000000007', gen_random_uuid(), 'Dan Draft', NULL, NULL, NULL, 'pending_payment', 'corporate',
    now() - interval '1 hour', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    800, NULL, NULL, 'gbp', 'MK-DRAFT', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000c1', NULL, NULL, false),
  ('00000000-0000-0000-0000-000000000008', gen_random_uuid(), 'Liv Live', '07000000008', NULL, NULL, 'searching', 'choose_ride',
    now() - interval '1 minute', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    800, NULL, NULL, 'gbp', 'MK-LIVE', '00000000-0000-0000-0000-0000000000a1', NULL, NULL, NULL, false);
INSERT INTO public.ride_offers (trip_id, status, responded_at) VALUES
  ('00000000-0000-0000-0000-000000000001', 'accepted', now() - interval '13 months'),
  ('00000000-0000-0000-0000-000000000001', 'declined', now() - interval '13 months'),
  ('00000000-0000-0000-0000-000000000005', 'accepted', now() - interval '30 months');
INSERT INTO public.audit_logs (event_type, trip_id, created_at) VALUES
  ('trip_status_changed', '00000000-0000-0000-0000-000000000001', now() - interval '13 months'),
  ('trip_status_changed', '00000000-0000-0000-0000-000000000002', now() - interval '20 days'),
  ('trip_status_changed', '00000000-0000-0000-0000-000000000005', now() - interval '30 months'),
  ('driver_status_changed', NULL, now() - interval '4 months'),
  ('driver_status_changed', NULL, now() - interval '10 days');
