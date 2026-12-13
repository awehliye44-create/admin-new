-- Disposable local database fixtures for the real admin_delete_region migration.
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;

CREATE TABLE public.regions (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'inactive',
  updated_at timestamptz DEFAULT now()
);
CREATE TABLE public.service_areas (
  id uuid PRIMARY KEY,
  region_id uuid REFERENCES public.regions(id) ON DELETE CASCADE,
  archived_at timestamptz
);
CREATE TABLE public.drivers (
  id uuid PRIMARY KEY,
  region_id uuid REFERENCES public.regions(id),
  deleted_at timestamptz
);
CREATE TABLE public.invoices (
  id uuid PRIMARY KEY,
  region_id uuid REFERENCES public.regions(id)
);
CREATE TABLE public.custom_zones (
  id uuid PRIMARY KEY,
  region_id uuid REFERENCES public.regions(id) ON DELETE CASCADE
);
CREATE TABLE public.notifications (
  id uuid PRIMARY KEY,
  target_region_id uuid REFERENCES public.regions(id) ON DELETE SET NULL
);

CREATE FUNCTION public.admin_assert_staff_page(text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('test.allowed', true), 'true') <> 'true' THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
END;
$$;
CREATE FUNCTION public.test_assert(boolean, text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF $1 IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %', $2; END IF;
  RAISE NOTICE 'PASS: %', $2;
END;
$$;
