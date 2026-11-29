-- In-place document overwrite + one current logical document per driver+type.
-- Owner FINAL: renewals UPDATE the existing documents row; no operational accumulation.
-- Historical migrations unchanged. Do not apply to production until Owner review.
--
-- Retention note (product policy): No statute-cited PHV retention years are
-- defined in-repo. Operational policy = one current logical document per type.
-- Superseded operational rows (is_current=false, legal_hold=false) are removed
-- after their storage paths are enqueued. Rows with legal_hold=true (and their
-- storage objects) are protected from the cleanup worker and from operational purge.
-- Mark legal_hold BEFORE migrate when compliance requires retention.

BEGIN;

-- Legal hold: protect retained documents/files from operational purge + cleanup.
ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS legal_hold boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.documents.legal_hold IS
  'When true, row and its storage paths must not be purged or Storage-deleted by operational cleanup.';

-- ---------------------------------------------------------------------------
-- Durable storage cleanup queue (failed deletes retry)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.document_storage_cleanup_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id text NOT NULL DEFAULT 'driver-documents',
  object_path text NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0,
  last_error text NULL,
  processed_at timestamptz NULL,
  abandoned_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS document_storage_cleanup_queue_pending_idx
  ON public.document_storage_cleanup_queue (enqueued_at)
  WHERE processed_at IS NULL AND abandoned_at IS NULL;

-- Idempotent pending enqueue: one open row per bucket+path.
CREATE UNIQUE INDEX IF NOT EXISTS document_storage_cleanup_queue_pending_uniq
  ON public.document_storage_cleanup_queue (bucket_id, object_path)
  WHERE processed_at IS NULL AND abandoned_at IS NULL;

COMMENT ON TABLE public.document_storage_cleanup_queue IS
  'Durable delete queue for storage objects superseded by in-place document overwrite. '
  'Consumer: pg_cron → Edge process-document-storage-cleanup (Storage API). Never deletes a '
  'path referenced by a current OR legal_hold document/attachment. Attempts bounded (abandon after 10).';

CREATE OR REPLACE FUNCTION public.enqueue_document_storage_cleanup(
  p_bucket text,
  p_path text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'storage'
AS $$
DECLARE
  v_bucket text := coalesce(nullif(btrim(p_bucket), ''), 'driver-documents');
  v_path text := nullif(btrim(coalesce(p_path, '')), '');
BEGIN
  IF v_path IS NULL THEN
    RETURN;
  END IF;
  INSERT INTO public.document_storage_cleanup_queue (bucket_id, object_path)
  VALUES (v_bucket, v_path)
  ON CONFLICT (bucket_id, object_path) WHERE processed_at IS NULL AND abandoned_at IS NULL
  DO NOTHING;
END;
$$;

-- True when path must not be Storage-deleted: current document/attachment OR legal hold.
CREATE OR REPLACE FUNCTION public.document_storage_path_is_current_reference(
  p_path text
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.documents d
     WHERE nullif(btrim(coalesce(d.file_url, '')), '') = btrim(p_path)
       AND (
         coalesce(d.is_current, true) = true
         OR coalesce(d.legal_hold, false) = true
       )
  ) OR EXISTS (
    SELECT 1
      FROM public.document_attachments a
      JOIN public.documents d ON d.id = a.document_id
     WHERE (
         nullif(btrim(coalesce(a.storage_path, '')), '') = btrim(p_path)
         OR nullif(btrim(coalesce(a.file_url, '')), '') = btrim(p_path)
       )
       AND (
         coalesce(a.is_current, true) = true
         OR coalesce(d.is_current, true) = true
         OR coalesce(d.legal_hold, false) = true
       )
  );
$$;

-- Claim pending cleanup rows for the Edge Storage-API consumer.
-- Skips paths still referenced by a current document; abandons after 10 attempts.
-- Does NOT delete storage.objects here — Supabase forbids direct table deletes.
CREATE OR REPLACE FUNCTION public.claim_document_storage_cleanup_batch(
  p_limit int DEFAULT 50
) RETURNS TABLE(id uuid, bucket_id text, object_path text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  r record;
  v_max_attempts int := 10;
BEGIN
  FOR r IN
    SELECT q.id, q.bucket_id, q.object_path, q.attempts
      FROM public.document_storage_cleanup_queue q
     WHERE q.processed_at IS NULL
       AND q.abandoned_at IS NULL
     ORDER BY q.enqueued_at
     LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
     FOR UPDATE SKIP LOCKED
  LOOP
    IF public.document_storage_path_is_current_reference(r.object_path) THEN
      UPDATE public.document_storage_cleanup_queue
         SET processed_at = now(),
             attempts = attempts + 1,
             last_error = 'skipped_still_current_reference'
       WHERE document_storage_cleanup_queue.id = r.id;
      CONTINUE;
    END IF;

    IF r.attempts >= v_max_attempts THEN
      UPDATE public.document_storage_cleanup_queue
         SET abandoned_at = now(),
             attempts = attempts + 1,
             last_error = coalesce(last_error, 'abandoned_max_attempts')
       WHERE document_storage_cleanup_queue.id = r.id;
      CONTINUE;
    END IF;

    id := r.id;
    bucket_id := r.bucket_id;
    object_path := r.object_path;
    RETURN NEXT;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_document_storage_cleanup(
  p_id uuid,
  p_ok boolean,
  p_error text DEFAULT NULL
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_max_attempts int := 10;
  v_attempts int;
BEGIN
  IF p_id IS NULL THEN
    RETURN;
  END IF;

  IF p_ok THEN
    UPDATE public.document_storage_cleanup_queue
       SET processed_at = now(),
           attempts = attempts + 1,
           last_error = NULL
     WHERE id = p_id
       AND processed_at IS NULL;
    RETURN;
  END IF;

  UPDATE public.document_storage_cleanup_queue
     SET attempts = attempts + 1,
         last_error = left(coalesce(p_error, 'storage_delete_failed'), 500)
   WHERE id = p_id
   RETURNING attempts INTO v_attempts;

  IF v_attempts IS NOT NULL AND v_attempts >= v_max_attempts THEN
    UPDATE public.document_storage_cleanup_queue
       SET abandoned_at = now()
     WHERE id = p_id
       AND abandoned_at IS NULL;
  END IF;
END;
$$;

-- Compatibility wrapper: claim+no-op count for skip/abandon only (Edge performs deletes).
CREATE OR REPLACE FUNCTION public.process_document_storage_cleanup_batch(
  p_limit int DEFAULT 50
) RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_n int := 0;
BEGIN
  -- Drain skip/abandon side effects; claimed rows remain pending for Edge consumer.
  PERFORM 1 FROM public.claim_document_storage_cleanup_batch(p_limit);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_document_storage_cleanup(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_document_storage_cleanup_batch(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.complete_document_storage_cleanup(uuid, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.process_document_storage_cleanup_batch(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.document_storage_path_is_current_reference(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.enqueue_document_storage_cleanup(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_document_storage_cleanup_batch(int) TO service_role;
GRANT EXECUTE ON FUNCTION public.complete_document_storage_cleanup(uuid, boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.process_document_storage_cleanup_batch(int) TO service_role;
GRANT EXECUTE ON FUNCTION public.document_storage_path_is_current_reference(text) TO service_role;

-- Operational consumer: pg_cron → Edge process-document-storage-cleanup (Storage API).
-- Safe no-op without pg_cron. Edge must be deployed before the schedule does useful work.
DO $$
DECLARE
  v_job_name text := 'document-storage-cleanup-every-5-min';
  v_existing bigint;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron not available — skipping % schedule.', v_job_name;
    RETURN;
  END IF;

  SELECT jobid INTO v_existing FROM cron.job WHERE jobname = v_job_name LIMIT 1;
  IF FOUND THEN
    RAISE NOTICE 'pg_cron job % already exists (jobid=%), skipping.', v_job_name, v_existing;
    RETURN;
  END IF;

  PERFORM cron.schedule(
    v_job_name,
    '*/5 * * * *',
    $cron_cmd$
    SELECT net.http_post(
      url := 'https://thazislrdkjpvvghtvzo.supabase.co/functions/v1/process-document-storage-cleanup',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || (
          SELECT decrypted_secret FROM vault.decrypted_secrets
          WHERE name = 'service_role_key' LIMIT 1
        )
      ),
      body := '{"source":"pg_cron","limit":50}'::jsonb,
      timeout_milliseconds := 25000
    );
    $cron_cmd$
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- Reconcile dual currents (vehicle null vs set) → one keeper per driver+type
-- ---------------------------------------------------------------------------
WITH ranked AS (
  SELECT d.id,
         d.driver_id,
         d.document_type,
         row_number() OVER (
           PARTITION BY d.driver_id, d.document_type
           ORDER BY
             CASE WHEN d.vehicle_id = public.resolve_current_vehicle_id(d.driver_id) THEN 0 ELSE 1 END,
             CASE WHEN d.vehicle_id IS NOT NULL THEN 0 ELSE 1 END,
             CASE d.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
             d.updated_at DESC NULLS LAST,
             d.created_at DESC NULLS LAST
         ) AS rn
    FROM public.documents d
   WHERE coalesce(d.is_current, true) = true
)
UPDATE public.documents d
   SET is_current = false,
       updated_at = now()
  FROM ranked r
 WHERE d.id = r.id
   AND r.rn > 1;

-- One current logical document per driver + type (mandatory or optional).
DROP INDEX IF EXISTS public.uniq_documents_driver_vehicle_type_current;
DROP INDEX IF EXISTS public.uniq_documents_driver_type_current_no_vehicle;
DROP INDEX IF EXISTS public.uniq_documents_driver_type_current;
DROP INDEX IF EXISTS public.uniq_documents_one_current_per_driver_type;

CREATE UNIQUE INDEX uniq_documents_one_current_per_driver_type
  ON public.documents (driver_id, document_type)
  WHERE is_current = true;

-- Allow operational purge DELETE of superseded non-hold rows even when they are
-- still status=approved. enforce_document_delete_lock otherwise blocks that path
-- under non-service_role migration sessions (genuine cutover defect).
CREATE OR REPLACE FUNCTION public.enforce_document_delete_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_is_admin boolean;
  v_is_system_delete boolean;
  v_operational_purge boolean;
BEGIN
  v_is_admin := public.has_role(auth.uid(), 'admin'::app_role);
  v_is_system_delete := auth.uid() IS NULL OR auth.role() = 'service_role';
  v_operational_purge := current_setting('onecab.document_operational_purge', true) = '1';

  IF v_is_admin OR v_is_system_delete OR v_operational_purge THEN
    RETURN OLD;
  END IF;

  IF OLD.status = 'approved' THEN
    IF OLD.expiry_date IS NULL OR OLD.expiry_date >= now() THEN
      RAISE EXCEPTION 'Cannot delete an approved document. Contact admin to unlock it.';
    END IF;
  END IF;

  RETURN OLD;
END;
$$;

-- Purge superseded operational rows (not legal hold): enqueue their storage
-- paths, then DELETE the documents rows (attachments CASCADE). Legal-hold rows
-- stay for compliance and remain protected from the cleanup worker.
DO $$
DECLARE
  r record;
BEGIN
  PERFORM set_config('onecab.document_operational_purge', '1', true);

  FOR r IN
    SELECT a.storage_path AS path
      FROM public.document_attachments a
      JOIN public.documents d ON d.id = a.document_id
     WHERE coalesce(d.is_current, true) = false
       AND coalesce(d.legal_hold, false) = false
       AND nullif(btrim(coalesce(a.storage_path, '')), '') IS NOT NULL
    UNION
    SELECT d.file_url AS path
      FROM public.documents d
     WHERE coalesce(d.is_current, true) = false
       AND coalesce(d.legal_hold, false) = false
       AND nullif(btrim(coalesce(d.file_url, '')), '') IS NOT NULL
  LOOP
    PERFORM public.enqueue_document_storage_cleanup('driver-documents', r.path);
  END LOOP;

  DELETE FROM public.documents d
   WHERE coalesce(d.is_current, true) = false
     AND coalesce(d.legal_hold, false) = false;
END $$;

-- Current-document guard: INSERT of a second current is rejected (use in-place
-- submit_driver_document). UPDATE that marks a row current demotes any other
-- current of the same driver+type so uniqueness holds without history renewal.
CREATE OR REPLACE FUNCTION public.trg_documents_demote_current_before()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.driver_id IS NULL OR NEW.document_type IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.is_current = true THEN
    IF TG_OP = 'INSERT' AND EXISTS (
      SELECT 1 FROM public.documents d
       WHERE d.driver_id = NEW.driver_id
         AND d.document_type = NEW.document_type
         AND d.is_current = true
    ) THEN
      RAISE EXCEPTION 'DOCUMENT_CURRENT_EXISTS: renew via submit_driver_document in-place overwrite'
        USING ERRCODE = 'unique_violation';
    END IF;
    UPDATE public.documents
       SET is_current = false,
           updated_at = now()
     WHERE driver_id = NEW.driver_id
       AND document_type = NEW.document_type
       AND id IS DISTINCT FROM NEW.id
       AND is_current = true;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Allow in-place overwrite of an approved (non-expired) document from the
-- SECURITY DEFINER submit path only. Admin mutate + versioning-only paths unchanged.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enforce_document_lock()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_is_admin boolean;
  today_london date;
BEGIN
  IF current_setting('onecab.admin_page_mutate', true) = '1' THEN
    RETURN NEW;
  END IF;
  -- Set by submit_driver_document for the duration of the in-place overwrite txn.
  IF current_setting('onecab.document_inplace_overwrite', true) = '1' THEN
    RETURN NEW;
  END IF;

  v_is_admin := public.has_role(auth.uid(), 'admin'::app_role);
  IF v_is_admin THEN
    RETURN NEW;
  END IF;

  today_london := public.driver_compliance_today_london();

  IF OLD.status = 'approved' THEN
    IF OLD.expiry_date IS NOT NULL AND OLD.expiry_date < today_london THEN
      RETURN NEW;
    END IF;
    IF public.document_update_is_versioning_only(OLD, NEW) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'Cannot modify an approved document. Contact admin to unlock it.';
  END IF;

  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- submit_driver_document — in-place overwrite of the logical documents row
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_driver_document(
  p_document_type_id uuid,
  p_storage_path text,
  p_expiry_date date DEFAULT NULL::date,
  p_original_filename text DEFAULT NULL::text,
  p_mime_type text DEFAULT NULL::text,
  p_file_size_bytes bigint DEFAULT NULL::bigint,
  p_idempotency_key uuid DEFAULT NULL::uuid,
  p_side text DEFAULT 'full'::text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'storage'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_driver_id uuid;
  v_type record;
  v_ssot record;
  v_path text;
  v_object record;
  v_mime text;
  v_size bigint;
  v_side text;
  v_doc public.documents%ROWTYPE;
  v_doc_id uuid;
  v_old_path text;
  v_old_attachment_path text;
  v_attachment_id uuid;
  v_prev_attachment_id uuid;
  v_file_locator text;
  v_allowed_mime text[] := ARRAY[
    'image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'
  ];
  v_current_vehicle uuid;
  v_expiry_required boolean;
BEGIN
  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'NOT_AUTHENTICATED');
  END IF;
  v_driver_id := public.current_driver_id();
  IF v_driver_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'DRIVER_NOT_FOUND');
  END IF;
  IF p_document_type_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'DOCUMENT_TYPE_REQUIRED');
  END IF;
  IF p_storage_path IS NULL OR length(trim(p_storage_path)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'STORAGE_PATH_REQUIRED');
  END IF;

  v_side := lower(trim(coalesce(p_side, 'full')));
  IF v_side IN ('', 'none') THEN v_side := 'full'; END IF;
  IF v_side NOT IN ('front', 'back', 'full', 'other') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'SIDE_INVALID');
  END IF;

  v_path := trim(both '/' from trim(p_storage_path));
  IF v_path = '' OR v_path LIKE '%..%' OR split_part(v_path, '/', 1) IS DISTINCT FROM v_uid::text THEN
    RETURN jsonb_build_object('ok', false, 'error', 'STORAGE_PATH_FORBIDDEN');
  END IF;

  -- Idempotency: same key → same attachment/document
  IF p_idempotency_key IS NOT NULL THEN
    SELECT a.id, a.document_id INTO v_prev_attachment_id, v_doc_id
      FROM public.document_attachments a
     WHERE a.driver_id = v_driver_id
       AND a.submission_idempotency_key = p_idempotency_key
     LIMIT 1;
    IF v_prev_attachment_id IS NOT NULL THEN
      RETURN jsonb_build_object(
        'ok', true, 'idempotent', true,
        'document_id', v_doc_id, 'attachment_id', v_prev_attachment_id,
        'side', v_side, 'status', 'pending', 'mode', 'in_place_overwrite'
      );
    END IF;
  END IF;

  SELECT * INTO v_type FROM public.document_types WHERE id = p_document_type_id LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'DOCUMENT_TYPE_NOT_FOUND');
  END IF;

  -- New storage object must exist before mutating the logical row.
  SELECT * INTO v_object
    FROM storage.objects o
   WHERE o.bucket_id = 'driver-documents' AND o.name = v_path
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'STORAGE_OBJECT_MISSING',
      'message', 'Upload the file before submit; existing document preserved');
  END IF;

  v_mime := lower(coalesce(nullif(trim(p_mime_type), ''), v_object.metadata->>'mimetype', ''));
  IF v_mime = 'image/jpg' THEN v_mime := 'image/jpeg'; END IF;
  IF v_mime = '' OR NOT (v_mime = ANY (v_allowed_mime)) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'MIME_NOT_ALLOWED');
  END IF;
  v_size := coalesce(p_file_size_bytes, nullif(v_object.metadata->>'size', '')::bigint);
  IF v_size IS NULL OR v_size <= 0 OR v_size > 10485760 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'FILE_SIZE_INVALID');
  END IF;

  v_file_locator := v_path;
  v_current_vehicle := public.resolve_current_vehicle_id(v_driver_id);
  v_expiry_required := coalesce(v_type.has_expiry, false);

  -- Permit updating an approved current document for this SECURITY DEFINER path only.
  PERFORM set_config('onecab.document_inplace_overwrite', '1', true);

  -- Lock existing logical document for this type (in-place overwrite).
  SELECT * INTO v_doc
    FROM public.documents d
   WHERE d.driver_id = v_driver_id
     AND d.document_type = v_type.slug
     AND coalesce(d.is_current, true) = true
   FOR UPDATE;

  IF FOUND THEN
    v_doc_id := v_doc.id;
    v_old_path := nullif(btrim(coalesce(v_doc.file_url, '')), '');
    UPDATE public.documents d
       SET file_url = v_file_locator,
           status = 'pending',
           expiry_date = CASE
             WHEN v_expiry_required AND p_expiry_date IS NOT NULL THEN p_expiry_date
             WHEN p_expiry_date IS NOT NULL THEN p_expiry_date
             ELSE d.expiry_date
           END,
           rejection_reason = NULL,
           reviewed_by = NULL,
           reviewed_at = NULL,
           is_current = true,
           vehicle_id = CASE
             WHEN public.is_vehicle_scoped_document_slug(v_type.slug)
               THEN coalesce(v_current_vehicle, d.vehicle_id)
             ELSE d.vehicle_id
           END,
           ambiguity_review_required = false,
           submission_idempotency_key = coalesce(p_idempotency_key, d.submission_idempotency_key),
           notes = CASE
             WHEN p_original_filename IS NULL THEN d.notes
             ELSE left(trim(p_original_filename), 255)
           END,
           updated_at = now()
     WHERE d.id = v_doc_id;
  ELSE
    INSERT INTO public.documents (
      driver_id, document_type, document_type_id, document_name, file_url,
      status, expiry_date, is_current, submission_idempotency_key, notes, vehicle_id
    ) VALUES (
      v_driver_id, v_type.slug, v_type.id, v_type.name, v_file_locator,
      'pending', p_expiry_date, true, p_idempotency_key,
      CASE WHEN p_original_filename IS NULL THEN NULL ELSE left(trim(p_original_filename), 255) END,
      CASE WHEN public.is_vehicle_scoped_document_slug(v_type.slug) THEN v_current_vehicle ELSE NULL END
    )
    RETURNING id INTO v_doc_id;
  END IF;

  -- Side attachment: overwrite current side row in place when present.
  SELECT a.id, a.storage_path INTO v_prev_attachment_id, v_old_attachment_path
    FROM public.document_attachments a
   WHERE a.document_id = v_doc_id
     AND a.side = v_side
     AND coalesce(a.is_current, true) = true
   FOR UPDATE
   LIMIT 1;

  IF v_prev_attachment_id IS NOT NULL THEN
    -- Never queue cleanup for legal-hold documents (retain prior binaries).
    IF coalesce(v_doc.legal_hold, false) = false
       AND v_old_attachment_path IS DISTINCT FROM v_file_locator
       AND v_old_attachment_path IS NOT NULL
       AND btrim(v_old_attachment_path) <> '' THEN
      PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_old_attachment_path);
    END IF;
    UPDATE public.document_attachments a
       SET storage_path = v_file_locator,
           file_url = v_file_locator,
           original_filename = CASE
             WHEN p_original_filename IS NULL THEN a.original_filename
             ELSE left(trim(p_original_filename), 255)
           END,
           mime_type = v_mime,
           file_size_bytes = v_size,
           is_current = true,
           submission_idempotency_key = coalesce(p_idempotency_key, a.submission_idempotency_key),
           updated_at = now()
     WHERE a.id = v_prev_attachment_id
     RETURNING id INTO v_attachment_id;
  ELSE
    INSERT INTO public.document_attachments (
      document_id, driver_id, document_type, document_type_id, side,
      storage_path, file_url, original_filename, mime_type, file_size_bytes,
      is_current, submission_idempotency_key
    ) VALUES (
      v_doc_id, v_driver_id, v_type.slug, v_type.id, v_side,
      v_file_locator, v_file_locator,
      CASE WHEN p_original_filename IS NULL THEN NULL ELSE left(trim(p_original_filename), 255) END,
      v_mime, v_size, true, p_idempotency_key
    )
    RETURNING id INTO v_attachment_id;
  END IF;

  -- Queue prior documents.file_url cleanup when it changed and is not the new path.
  -- Skip when the logical document is on legal hold (retain prior binary).
  IF coalesce(v_doc.legal_hold, false) = false
     AND v_old_path IS NOT NULL
     AND v_old_path IS DISTINCT FROM v_file_locator
     AND NOT EXISTS (
       SELECT 1 FROM public.document_attachments a
        WHERE a.document_id = v_doc_id AND a.storage_path = v_old_path AND a.is_current = true
     )
  THEN
    PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_old_path);
  END IF;

  PERFORM public.sync_document_primary_file_url(v_doc_id);

  RETURN jsonb_build_object(
    'ok', true,
    'idempotent', false,
    'document_id', v_doc_id,
    'attachment_id', v_attachment_id,
    'side', v_side,
    'status', 'pending',
    'mode', 'in_place_overwrite',
    'document_type_id', v_type.id,
    'document_type_key', v_type.slug,
    'file_url', public.driver_document_primary_attachment_locator(v_doc_id)
  );
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('ok', false, 'error', 'CONFLICT', 'message', 'document submit conflict');
END;
$function$;

COMMENT ON FUNCTION public.submit_driver_document(uuid, text, date, text, text, bigint, uuid, text) IS
  'In-place overwrite of the one current logical document per driver+type; queues superseded storage cleanup.';

COMMIT;
