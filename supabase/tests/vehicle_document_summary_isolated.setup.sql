-- Disposable fixtures for the real Vehicles document-summary migration.
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE TYPE public.app_role AS ENUM ('admin', 'moderator', 'user', 'driver', 'customer');
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
  SELECT 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid
$$;

CREATE TABLE public.vehicles (
  id uuid PRIMARY KEY,
  driver_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  driver_id uuid NOT NULL,
  vehicle_id uuid,
  document_type text NOT NULL,
  status text,
  expiry_date date,
  is_current boolean DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION public.has_role(uuid, public.app_role) RETURNS boolean LANGUAGE sql AS $$
  SELECT true
$$;
CREATE FUNCTION public.staff_has_any_page_access(text[]) RETURNS boolean LANGUAGE sql AS $$
  SELECT false
$$;
CREATE FUNCTION public.is_vehicle_scoped_document_slug(text) RETURNS boolean LANGUAGE sql AS $$
  SELECT $1 = ANY (ARRAY[
    'v5_logbook', 'mot_certificate', 'phv_license',
    'private_hire_insurance', 'additional_insurance_document', 'exemption_certificate'
  ])
$$;
CREATE FUNCTION public.get_driver_document_eligibility_internal(uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('required_documents', jsonb_build_array(
    'private_hire_insurance', 'mot_certificate', 'phv_license', 'phl_license',
    'dvla_driving_license', 'profile_photo', 'v5_logbook', 'national_insurance'
  ))
$$;

CREATE FUNCTION public.test_add_doc(
  p_driver_id uuid,
  p_vehicle_id uuid,
  p_slug text,
  p_status text DEFAULT 'approved',
  p_current boolean DEFAULT true
) RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.documents(driver_id, vehicle_id, document_type, status, is_current)
  VALUES (p_driver_id, p_vehicle_id, p_slug, p_status, p_current)
$$;
CREATE FUNCTION public.test_summary(p_vehicle_id uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.admin_vehicle_document_compliance_summaries(ARRAY[p_vehicle_id]::uuid[])
    -> 'summaries' -> 0
$$;
CREATE FUNCTION public.test_assert(boolean, text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF $1 IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', $2; END IF;
  RAISE NOTICE 'PASS: %', $2;
END;
$$;
