DO $patch$
DECLARE
  v_def text := pg_get_functiondef('public.admin_submit_driver_document(uuid,uuid,text,text,date,text,text,bigint,uuid,uuid)'::regprocedure);
  v_start integer;
  v_end integer;
BEGIN
  IF position('  v_reuse_pending boolean := false;' IN v_def) = 0
     OR position('  -- Reuse the pending row on the confirmed vehicle.' IN v_def) = 0
     OR position('  -- Force pending even if a trigger/admin bypass tried otherwise.' IN v_def) = 0 THEN
    RAISE EXCEPTION 'Unexpected admin document submit definition; refusing partial patch';
  END IF;

  v_def := replace(v_def, '  v_reuse_pending boolean := false;', $decl$  v_target_vehicle uuid;
  v_old_path text;
  v_old_attachment_path text;
  v_old_overwrite_setting text := coalesce(current_setting('onecab.document_inplace_overwrite', true), '');$decl$);
  -- Serialize admin uploads for one driver, including concurrent first uploads.
  v_def := replace(v_def,
    'SELECT * INTO v_driver FROM public.drivers WHERE id = p_driver_id;',
    'SELECT * INTO v_driver FROM public.drivers WHERE id = p_driver_id FOR UPDATE;');
  -- A retry key must belong to this driver and document type.
  v_def := replace(v_def,
    'WHERE da.submission_idempotency_key = p_idempotency_key',
    'WHERE da.submission_idempotency_key = p_idempotency_key AND da.driver_id = p_driver_id AND da.document_type_id = p_document_type_id');

  v_start := position('  -- Reuse the pending row on the confirmed vehicle.' IN v_def);
  v_end := position('  -- Force pending even if a trigger/admin bypass tried otherwise.' IN v_def);
  v_def := substring(v_def FROM 1 FOR v_start - 1) || $document$
  -- Keep one logical document per driver/type, regardless of review status.
  -- All authorization and replacement eligibility checks above remain mandatory.
  v_target_vehicle := CASE
    WHEN public.is_vehicle_scoped_document_slug(v_dtype.slug)
      THEN coalesce(p_vehicle_id, public.resolve_vehicle_document_target(p_driver_id))
    ELSE NULL
  END;
  IF v_target_vehicle IS NOT NULL THEN
    PERFORM public.assert_document_vehicle_ownership(p_driver_id, v_target_vehicle);
  END IF;

  SELECT * INTO v_doc
  FROM public.documents d
  WHERE d.driver_id = p_driver_id
    AND d.document_type = v_dtype.slug
    AND d.is_current = true
  FOR UPDATE;

  PERFORM set_config('onecab.document_inplace_overwrite', '1', true);
  IF FOUND THEN
    v_old_path := nullif(btrim(coalesce(v_doc.file_url, '')), '');
    -- A different vehicle must not inherit any of the old vehicle's sides.
    IF public.is_vehicle_scoped_document_slug(v_dtype.slug)
       AND v_doc.vehicle_id IS DISTINCT FROM v_target_vehicle THEN
      FOR v_old_attachment_path IN
        SELECT coalesce(nullif(btrim(a.storage_path), ''), nullif(btrim(a.file_url), ''))
        FROM public.document_attachments a
        WHERE a.document_id = v_doc.id AND a.is_current = true
        FOR UPDATE
      LOOP
        IF coalesce(v_doc.legal_hold, false) = false
           AND v_old_attachment_path IS DISTINCT FROM v_path
           AND v_old_attachment_path IS NOT NULL
           AND NOT public.document_storage_path_is_current_reference('driver-documents', v_old_attachment_path)
        THEN
          PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_old_attachment_path);
        END IF;
      END LOOP;
      -- Retain attachment records but exclude them from the new vehicle's files.
      UPDATE public.document_attachments
         SET is_current = false, updated_at = v_now
       WHERE document_id = v_doc.id AND is_current = true;
      -- Queue only after demotion; the cleanup worker also rechecks references.
      IF coalesce(v_doc.legal_hold, false) = false THEN
        FOR v_old_attachment_path IN
          SELECT coalesce(nullif(btrim(a.storage_path), ''), nullif(btrim(a.file_url), ''))
          FROM public.document_attachments a WHERE a.document_id = v_doc.id
        LOOP
          IF v_old_attachment_path IS NOT NULL AND v_old_attachment_path IS DISTINCT FROM v_path THEN
            PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_old_attachment_path);
          END IF;
        END LOOP;
      END IF;
    END IF;

    UPDATE public.documents
       SET expiry_date = coalesce(p_expiry_date, expiry_date),
           upload_source = 'admin', uploaded_by = v_uid, admin_staff_id = v_staff.id,
           uploaded_at = v_now, updated_at = v_now,
           status = 'pending', reviewed_by = NULL, reviewed_at = NULL,
           rejection_reason = NULL, vehicle_id = v_target_vehicle,
           ambiguity_review_required = public.is_vehicle_scoped_document_slug(v_dtype.slug) AND v_target_vehicle IS NULL,
           submission_idempotency_key = coalesce(p_idempotency_key, submission_idempotency_key)
     WHERE id = v_doc.id
    RETURNING * INTO v_doc;
  ELSE
    INSERT INTO public.documents (
      driver_id, document_type, document_type_id, document_name, status,
      expiry_date, is_current, file_url, submission_idempotency_key,
      upload_source, uploaded_by, admin_staff_id, uploaded_at
    ) VALUES (
      p_driver_id, v_dtype.slug, v_dtype.id, v_dtype.name, 'pending',
      p_expiry_date, true, NULL, p_idempotency_key,
      'admin', v_uid, v_staff.id, v_now
    ) RETURNING * INTO v_doc;
  END IF;

$document$ || substring(v_def FROM v_end);

  v_start := position('  -- Force pending even if a trigger/admin bypass tried otherwise.' IN v_def);
  v_end := position(E'  RETURN jsonb_build_object(\n    ''success'', true,\n    ''document_id'', v_doc.id,' IN v_def);
  IF v_end <= v_start THEN
    RAISE EXCEPTION 'Unexpected admin submit return block; refusing patch';
  END IF;
  v_def := substring(v_def FROM 1 FOR v_start - 1) || $attachments$
  SELECT a.id, coalesce(nullif(btrim(a.storage_path), ''), nullif(btrim(a.file_url), ''))
    INTO v_existing_att, v_old_attachment_path
  FROM public.document_attachments a
  WHERE a.document_id = v_doc.id AND a.side = v_side AND a.is_current = true
  LIMIT 1 FOR UPDATE;

  IF FOUND THEN
    UPDATE public.document_attachments
       SET storage_path = v_path, file_url = v_path,
           mime_type = p_mime_type, original_filename = p_original_filename,
           file_size_bytes = p_file_size_bytes,
           submission_idempotency_key = coalesce(p_idempotency_key, submission_idempotency_key),
           updated_at = v_now
     WHERE id = v_existing_att
    RETURNING id INTO v_att_id;
  ELSE
    INSERT INTO public.document_attachments (
      document_id, driver_id, document_type, document_type_id, side,
      storage_path, file_url, mime_type, original_filename, file_size_bytes,
      is_current, submission_idempotency_key
    ) VALUES (
      v_doc.id, p_driver_id, v_dtype.slug, v_dtype.id, v_side,
      v_path, v_path, p_mime_type, p_original_filename, p_file_size_bytes,
      true, p_idempotency_key
    ) RETURNING id INTO v_att_id;
  END IF;

  PERFORM public.sync_document_primary_file_url(v_doc.id);
  IF coalesce(v_doc.legal_hold, false) = false THEN
    IF v_old_attachment_path IS NOT NULL AND v_old_attachment_path IS DISTINCT FROM v_path
       AND NOT public.document_storage_path_is_current_reference('driver-documents', v_old_attachment_path) THEN
      PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_old_attachment_path);
    END IF;
    IF v_old_path IS NOT NULL AND v_old_path IS DISTINCT FROM v_path
       AND NOT public.document_storage_path_is_current_reference('driver-documents', v_old_path) THEN
      PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_old_path);
    END IF;
  END IF;
  PERFORM set_config('onecab.document_inplace_overwrite', v_old_overwrite_setting, true);

$attachments$ || substring(v_def FROM v_end);

  EXECUTE v_def;
END;
$patch$;