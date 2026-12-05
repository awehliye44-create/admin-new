-- Disposable local database only: dependencies are minimal fixtures, while
-- the admin RPC and current-document trigger are loaded from real migrations.
CREATE SCHEMA auth;
CREATE SCHEMA storage;
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE ROLE service_role;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$
  SELECT nullif(current_setting('test.uid', true), '')::uuid
$$;
CREATE TABLE public.staff_profiles (id uuid PRIMARY KEY, user_id uuid, is_active boolean);
CREATE TABLE public.drivers (id uuid PRIMARY KEY, deleted_at timestamptz);
CREATE TABLE public.document_types (id uuid PRIMARY KEY, slug text, name text, is_active boolean, has_expiry boolean);
CREATE TABLE public.vehicles (id uuid PRIMARY KEY, driver_id uuid, operational_status text);
CREATE TABLE public.driver_service_areas (driver_id uuid, service_area_id uuid);
CREATE TABLE public.service_area_document_rules (service_area_id uuid, doc_type_id uuid, is_active boolean, expiry_required boolean);
CREATE TABLE storage.objects (bucket_id text, name text);
CREATE TABLE public.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), driver_id uuid, document_type text,
  document_type_id uuid, document_name text, status text, expiry_date date,
  is_current boolean, file_url text, submission_idempotency_key uuid,
  upload_source text, uploaded_by uuid, admin_staff_id uuid, uploaded_at timestamptz,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
  reviewed_by uuid, reviewed_at timestamptz, rejection_reason text,
  vehicle_id uuid, legal_hold boolean DEFAULT false, ambiguity_review_required boolean DEFAULT false
);
CREATE UNIQUE INDEX uniq_documents_one_current_per_driver_type
 ON public.documents (driver_id, document_type) WHERE is_current;
CREATE TABLE public.document_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), document_id uuid, driver_id uuid,
  document_type text, document_type_id uuid, side text, storage_path text,
  file_url text, mime_type text, original_filename text, file_size_bytes bigint,
  is_current boolean, submission_idempotency_key uuid, superseded_by uuid,
  created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now()
);
CREATE TABLE public.document_storage_cleanup_queue (bucket_id text, object_path text, UNIQUE (bucket_id,object_path));
CREATE FUNCTION public.staff_has_action(uuid,text) RETURNS boolean LANGUAGE sql AS $$
 SELECT coalesce(current_setting('test.allowed',true),'true') = 'true'
$$;
CREATE FUNCTION public.driver_has_completed_registration_verification(uuid) RETURNS boolean LANGUAGE sql AS $$
 SELECT coalesce(current_setting('test.registered',true),'true') = 'true'
$$;
CREATE FUNCTION public.is_vehicle_scoped_document_slug(text) RETURNS boolean LANGUAGE sql AS $$ SELECT $1='mot' $$;
CREATE FUNCTION public.resolve_trip_active_vehicle_id(uuid) RETURNS uuid LANGUAGE sql AS $$
 SELECT id FROM public.vehicles WHERE driver_id=$1 AND operational_status='active' ORDER BY id LIMIT 1
$$;
CREATE FUNCTION public.resolve_vehicle_document_target(uuid) RETURNS uuid LANGUAGE sql AS $$
 SELECT public.resolve_trip_active_vehicle_id($1)
$$;
CREATE FUNCTION public.assert_document_vehicle_ownership(uuid,uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.vehicles WHERE id=$2 AND driver_id=$1) THEN
  RAISE EXCEPTION 'VEHICLE_OWNERSHIP';
 END IF;
END $$;
CREATE VIEW public.driver_document_compliance_ssot AS
 SELECT driver_id, document_type_id, status AS approval_status,
 CASE WHEN expiry_date < current_date THEN 'expired' ELSE 'approved_valid' END AS expiry_status,
 coalesce(expiry_date < current_date,false) AS can_upload_replacement
 FROM public.documents WHERE is_current;
CREATE FUNCTION public.sync_document_primary_file_url(uuid) RETURNS void LANGUAGE sql AS $$
 UPDATE public.documents SET file_url=(SELECT coalesce(file_url,storage_path)
 FROM public.document_attachments WHERE document_id=$1 AND is_current
 ORDER BY CASE side WHEN 'front' THEN 1 WHEN 'full' THEN 2 WHEN 'back' THEN 3 ELSE 4 END LIMIT 1)
 WHERE id=$1
$$;
CREATE FUNCTION public.enqueue_document_storage_cleanup(text,text) RETURNS void LANGUAGE sql AS $$
 INSERT INTO public.document_storage_cleanup_queue VALUES ($1,$2) ON CONFLICT DO NOTHING
$$;
CREATE FUNCTION public.document_storage_path_is_current_reference(text) RETURNS boolean LANGUAGE sql AS $$
 SELECT EXISTS(SELECT 1 FROM public.documents WHERE file_url=$1 AND (is_current OR legal_hold))
 OR EXISTS(SELECT 1 FROM public.document_attachments a JOIN public.documents d ON d.id=a.document_id
 WHERE (a.storage_path=$1 OR a.file_url=$1) AND (a.is_current OR d.is_current OR d.legal_hold))
$$;
CREATE FUNCTION public.test_assert(boolean,text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF $1 IS DISTINCT FROM true THEN RAISE EXCEPTION 'FAIL: %',$2; END IF; RAISE NOTICE 'PASS: %',$2; END $$;
CREATE FUNCTION public.test_reset() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
 TRUNCATE public.documents, public.document_attachments, public.document_storage_cleanup_queue, storage.objects;
 PERFORM set_config('test.uid','10000000-0000-0000-0000-000000000001',false);
 PERFORM set_config('test.allowed','true',false);
 PERFORM set_config('test.registered','true',false);
 PERFORM set_config('onecab.document_inplace_overwrite','',false);
 PERFORM set_config('onecab.admin_document_vehicle_id','',false);
 UPDATE public.document_types SET has_expiry=false;
END $$;
INSERT INTO public.staff_profiles VALUES ('10000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001',true);
INSERT INTO public.drivers VALUES ('20000000-0000-0000-0000-000000000001',NULL);
INSERT INTO public.document_types VALUES
 ('30000000-0000-0000-0000-000000000001','licence','Licence',true,false),
 ('30000000-0000-0000-0000-000000000002','mot','MOT',true,false);
INSERT INTO public.vehicles VALUES
 ('40000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000001','active'),
 ('40000000-0000-0000-0000-000000000002','20000000-0000-0000-0000-000000000001','active'),
 ('40000000-0000-0000-0000-000000000003','20000000-0000-0000-0000-000000000099','active');
CREATE FUNCTION public.test_upload(p_name text, p_side text DEFAULT 'front', p_type uuid DEFAULT '30000000-0000-0000-0000-000000000001', p_vehicle uuid DEFAULT NULL, p_key uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE path text := '20000000-0000-0000-0000-000000000001/admin/'||p_name;
BEGIN
 INSERT INTO storage.objects VALUES ('driver-documents',path);
 RETURN public.admin_submit_driver_document('20000000-0000-0000-0000-000000000001',p_type,path,p_side,current_date+365,'application/pdf',p_name,1024,p_key,p_vehicle);
END $$;