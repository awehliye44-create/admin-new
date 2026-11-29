-- In-place document overwrite + one current logical document per driver+type.
-- Owner FINAL: renewals UPDATE the existing documents row; no operational accumulation.
-- Historical migrations unchanged. Do not apply to production until Owner review.
--
-- Retention note (product policy): No statute-cited retention period is defined
-- in-repo for PHV document binaries. Operational policy = one current logical
-- document per type; superseded storage objects are queued for durable delete
-- after a successful overwrite. Admin/compliance exports remain outside this
-- table if a separate legal hold is required.

BEGIN;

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
  processed_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS document_storage_cleanup_queue_pending_idx
  ON public.document_storage_cleanup_queue (enqueued_at)
  WHERE processed_at IS NULL;

COMMENT ON TABLE public.document_storage_cleanup_queue IS
  'Durable delete queue for storage objects superseded by in-place document overwrite.';

CREATE OR REPLACE FUNCTION public.enqueue_document_storage_cleanup(
  p_bucket text,
  p_path text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'storage'
AS $$
BEGIN
  IF p_path IS NULL OR btrim(p_path) = '' THEN
    RETURN;
  END IF;
  INSERT INTO public.document_storage_cleanup_queue (bucket_id, object_path)
  VALUES (coalesce(nullif(btrim(p_bucket), ''), 'driver-documents'), btrim(p_path));
END;
$$;

-- Best-effort worker: delete queued objects; leave row for retry on failure.
CREATE OR REPLACE FUNCTION public.process_document_storage_cleanup_batch(
  p_limit int DEFAULT 50
) RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'storage'
AS $$
DECLARE
  r record;
  v_done int := 0;
BEGIN
  FOR r IN
    SELECT id, bucket_id, object_path
      FROM public.document_storage_cleanup_queue
     WHERE processed_at IS NULL
     ORDER BY enqueued_at
     LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
     FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      DELETE FROM storage.objects
       WHERE bucket_id = r.bucket_id
         AND name = r.object_path;
      UPDATE public.document_storage_cleanup_queue
         SET processed_at = now(),
             attempts = attempts + 1,
             last_error = NULL
       WHERE id = r.id;
      v_done := v_done + 1;
    EXCEPTION WHEN OTHERS THEN
      UPDATE public.document_storage_cleanup_queue
         SET attempts = attempts + 1,
             last_error = left(SQLERRM, 500)
       WHERE id = r.id;
    END;
  END LOOP;
  RETURN v_done;
END;
$$;

REVOKE ALL ON FUNCTION public.enqueue_document_storage_cleanup(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.process_document_storage_cleanup_batch(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.enqueue_document_storage_cleanup(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.process_document_storage_cleanup_batch(int) TO service_role;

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

-- Demote trigger: defend uniqueness only (no history-chain renewal model).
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
  v_expiry_required := coalesce(v_type.requires_expiry, false);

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
    IF v_old_attachment_path IS DISTINCT FROM v_file_locator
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
  IF v_old_path IS NOT NULL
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
