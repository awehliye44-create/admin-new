DO $patch$
DECLARE
  v_def text := pg_get_functiondef('public.admin_submit_driver_document(uuid,uuid,text,text,date,text,text,bigint,uuid,uuid)'::regprocedure);
  v_start integer;
  v_end integer;
BEGIN
  IF position('  v_target_vehicle uuid;' IN v_def) = 0 THEN
    RAISE EXCEPTION 'Unexpected admin document submission definition';
  END IF;
  v_def := replace(v_def, '  v_old_attachment_path text;', E'  v_old_attachment_path text;\n  v_old_vehicle_paths text[] := ARRAY[]::text[];');
  v_def := replace(v_def, E'  PERFORM set_config(''onecab.document_inplace_overwrite'', ''1'', true);\n  IF FOUND THEN', '  IF FOUND THEN');
  v_def := replace(v_def, E'  SELECT * INTO v_doc\n  FROM public.documents d\n  WHERE d.driver_id = p_driver_id', E'  PERFORM set_config(''onecab.document_inplace_overwrite'', ''1'', true);\n  SELECT * INTO v_doc\n  FROM public.documents d\n  WHERE d.driver_id = p_driver_id');
  v_start := position('      FOR v_old_attachment_path IN' IN v_def);
  v_end := position(E'    END IF;\n\n    UPDATE public.documents' IN v_def);
  IF v_start = 0 OR v_end <= v_start THEN
    RAISE EXCEPTION 'Unexpected vehicle replacement block';
  END IF;
  v_def := substring(v_def FROM 1 FOR v_start - 1) || $vehicle$
      SELECT coalesce(array_agg(paths.path), ARRAY[]::text[])
        INTO v_old_vehicle_paths
      FROM (
        SELECT unnest(ARRAY[nullif(btrim(a.storage_path), ''), nullif(btrim(a.file_url), '')]) AS path
        FROM public.document_attachments a
        WHERE a.document_id = v_doc.id AND a.is_current = true
      ) paths WHERE paths.path IS NOT NULL;
      IF coalesce(v_doc.legal_hold, false) THEN
        -- Held binaries and their attachment locators remain retained.
        UPDATE public.document_attachments
           SET is_current = false, updated_at = v_now
         WHERE document_id = v_doc.id AND is_current = true;
      ELSE
        -- Delete obsolete locators so they cannot keep old vehicle files current.
        DELETE FROM public.document_attachments
         WHERE document_id = v_doc.id AND is_current = true;
      END IF;
$vehicle$ || substring(v_def FROM v_end);
  v_def := replace(v_def, $old$public.document_storage_path_is_current_reference('driver-documents', v_old_attachment_path)$old$, 'public.document_storage_path_is_current_reference(v_old_attachment_path)');
  v_def := replace(v_def, $old$public.document_storage_path_is_current_reference('driver-documents', v_old_path)$old$, 'public.document_storage_path_is_current_reference(v_old_path)');
  v_def := replace(v_def,
    E'  IF coalesce(v_doc.legal_hold, false) = false THEN\n    IF v_old_attachment_path',
    $cleanup$  IF coalesce(v_doc.legal_hold, false) = false THEN
    FOREACH v_old_attachment_path IN ARRAY v_old_vehicle_paths LOOP
      IF v_old_attachment_path IS DISTINCT FROM v_path
         AND NOT public.document_storage_path_is_current_reference(v_old_attachment_path) THEN
        PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_old_attachment_path);
      END IF;
    END LOOP;
    IF v_old_attachment_path$cleanup$);
  EXECUTE v_def;
END;
$patch$;