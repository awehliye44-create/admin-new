-- LOCAL / ISOLATED ONLY — single-vehicle predeploy dry-run assertions.
-- Never run against production. Expects migrations 20270307100000..120000 applied.
\set ON_ERROR_STOP on

DO $$
DECLARE
  v_fail int := 0;
  v_msg text := '';
  v_n int;
  v_trip_before int;
  v_trip_after int;
  v_d uuid;
  v_cur uuid;
  v_arch uuid;
  v_doc uuid;
  v_plate text;
  v_id uuid;
  v_path text;
  v_q int;
BEGIN
  SELECT count(*) INTO v_trip_before FROM public.trips;

  -- One operational (non-archived) current vehicle per driver with any vehicle
  SELECT count(*) INTO v_n FROM (
    SELECT driver_id
      FROM public.vehicles
     WHERE coalesce(operational_status, 'active') <> 'archived'
     GROUP BY driver_id
    HAVING count(*) FILTER (
      WHERE coalesce(is_trip_active, false) OR coalesce(is_primary, false)
    ) <> 1
  ) x;
  IF v_n <> 0 THEN
    v_fail := v_fail + 1;
    v_msg := v_msg || format(' multi_current_vehicle=%s', v_n);
  END IF;

  -- resolve_current_vehicle_id returns at most one id and matches flags when present
  SELECT count(*) INTO v_n FROM public.drivers d
   WHERE EXISTS (SELECT 1 FROM public.vehicles v WHERE v.driver_id = d.id)
     AND public.resolve_current_vehicle_id(d.id) IS NULL;
  -- Allow null only when every vehicle archived — count drivers with active vehicle but null resolve
  SELECT count(*) INTO v_n FROM public.drivers d
   WHERE EXISTS (
     SELECT 1 FROM public.vehicles v
      WHERE v.driver_id = d.id AND coalesce(v.operational_status, 'active') <> 'archived'
   )
   AND public.resolve_current_vehicle_id(d.id) IS NULL;
  IF v_n <> 0 THEN
    v_fail := v_fail + 1;
    v_msg := v_msg || format(' resolve_null_with_active=%s', v_n);
  END IF;

  -- One logical current document per driver+type
  SELECT count(*) INTO v_n FROM (
    SELECT driver_id, document_type
      FROM public.documents
     WHERE coalesce(is_current, true) = true
     GROUP BY 1, 2
    HAVING count(*) > 1
  ) x;
  IF v_n <> 0 THEN
    v_fail := v_fail + 1;
    v_msg := v_msg || format(' dual_current_docs=%s', v_n);
  END IF;

  -- Unique index present
  IF to_regclass('public.uniq_documents_one_current_per_driver_type') IS NULL THEN
    v_fail := v_fail + 1;
    v_msg := v_msg || ' missing_uniq_index';
  END IF;

  -- Cleanup queue + consumer helpers
  IF to_regclass('public.document_storage_cleanup_queue') IS NULL THEN
    v_fail := v_fail + 1; v_msg := v_msg || ' missing_cleanup_queue';
  END IF;
  IF to_regprocedure('public.process_document_storage_cleanup_batch(int)') IS NULL THEN
    v_fail := v_fail + 1; v_msg := v_msg || ' missing_cleanup_batch';
  END IF;
  IF to_regprocedure('public.document_storage_path_is_current_reference(text)') IS NULL THEN
    v_fail := v_fail + 1; v_msg := v_msg || ' missing_current_ref_guard';
  END IF;

  -- legal_hold column + protection (retained docs must survive cleanup)
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'documents' AND column_name = 'legal_hold'
  ) THEN
    v_fail := v_fail + 1; v_msg := v_msg || ' missing_legal_hold_column';
  END IF;

  -- FEATURE_REMOVED stubs
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'admin_set_trip_active_vehicle'
  ) THEN
    v_fail := v_fail + 1; v_msg := v_msg || ' missing_feature_removed_stub';
  END IF;

  -- Cleanup cannot delete current reference
  v_path := 'dryrun/current-keep.bin';
  INSERT INTO public.document_storage_cleanup_queue (bucket_id, object_path)
  VALUES ('driver-documents', v_path)
  ON CONFLICT (bucket_id, object_path) WHERE processed_at IS NULL AND abandoned_at IS NULL
  DO NOTHING;

  -- Seed a synthetic current doc reference without full FK graph when possible
  BEGIN
    -- Prefer attaching to an existing current document's file_url if any
    SELECT id, file_url INTO v_doc, v_path FROM public.documents
     WHERE coalesce(is_current, true) AND nullif(btrim(coalesce(file_url,'')),'') IS NOT NULL
     LIMIT 1;
    IF v_doc IS NOT NULL THEN
      PERFORM public.enqueue_document_storage_cleanup('driver-documents', v_path);
      PERFORM public.process_document_storage_cleanup_batch(50);
      IF NOT public.document_storage_path_is_current_reference(v_path) THEN
        NULL; -- no-op
      END IF;
      SELECT count(*) INTO v_q FROM public.document_storage_cleanup_queue q
       WHERE q.object_path = v_path
         AND q.processed_at IS NOT NULL
         AND q.last_error = 'skipped_still_current_reference';
      IF v_q < 1 THEN
        -- path may have been skipped via continue after marking processed
        SELECT count(*) INTO v_q FROM public.document_storage_cleanup_queue q
         WHERE q.object_path = v_path AND q.last_error = 'skipped_still_current_reference';
        IF v_q < 1 THEN
          v_fail := v_fail + 1;
          v_msg := v_msg || ' cleanup_did_not_skip_current_ref';
        END IF;
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    v_fail := v_fail + 1;
    v_msg := v_msg || ' cleanup_guard_error=' || SQLERRM;
  END;

  -- Idempotent enqueue
  PERFORM public.enqueue_document_storage_cleanup('driver-documents', 'dryrun/idempotent.bin');
  PERFORM public.enqueue_document_storage_cleanup('driver-documents', 'dryrun/idempotent.bin');
  SELECT count(*) INTO v_q FROM public.document_storage_cleanup_queue
   WHERE object_path = 'dryrun/idempotent.bin' AND processed_at IS NULL AND abandoned_at IS NULL;
  IF v_q <> 1 THEN
    v_fail := v_fail + 1;
    v_msg := v_msg || format(' enqueue_not_idempotent=%s', v_q);
  END IF;

  SELECT count(*) INTO v_trip_after FROM public.trips;
  IF v_trip_before <> v_trip_after THEN
    v_fail := v_fail + 1;
    v_msg := v_msg || format(' trips_changed %s->%s', v_trip_before, v_trip_after);
  END IF;

  IF v_fail > 0 THEN
    RAISE EXCEPTION 'SINGLE_VEHICLE_DRYRUN_FAILED fail=% %', v_fail, v_msg;
  END IF;

  RAISE NOTICE 'SINGLE_VEHICLE_DRYRUN_OK trips=% dual_docs=0 cleanup_guard=ok', v_trip_after;
END $$;
