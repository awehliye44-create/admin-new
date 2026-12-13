DROP FUNCTION public.admin_delete_region(uuid, uuid);

ALTER TABLE public.regions
  DROP COLUMN IF EXISTS archived_by,
  DROP COLUMN IF EXISTS archived_at;

DROP POLICY IF EXISTS "Staff with regions page can delete" ON public.regions;

CREATE OR REPLACE FUNCTION public.admin_delete_region(p_region_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_region record;
  v_drivers integer;
  v_service_areas integer;
  v_reference record;
  v_has_reference boolean;
  v_blockers text[] := ARRAY[]::text[];
BEGIN
  -- PostgREST service-role calls arrive only from the verified admin Edge action.
  -- Any internal non-service caller must independently hold Regions page access.
  IF current_user <> 'service_role' THEN
    PERFORM public.admin_assert_staff_page('regions');
  END IF;

  SELECT id, name, status
  INTO v_region
  FROM public.regions
  WHERE id = p_region_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Region not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT count(*) INTO v_service_areas
  FROM public.service_areas
  WHERE region_id = p_region_id;

  SELECT count(*) INTO v_drivers
  FROM public.drivers
  WHERE region_id = p_region_id;

  IF v_service_areas > 0 OR v_drivers > 0 THEN
    RAISE EXCEPTION 'Cannot delete region: % service area(s) and % driver record(s) remain. Remove all linked records first.',
      v_service_areas, v_drivers
      USING ERRCODE = 'P0001';
  END IF;

  -- Check every current and future foreign-key reference, including records whose
  -- FK would otherwise cascade or clear the link. Strict deletion means no links.
  FOR v_reference IN
    SELECT child_ns.nspname AS child_schema,
           child.relname AS child_table,
           child_col.attname AS child_column
    FROM pg_constraint fk
    JOIN pg_class child ON child.oid = fk.conrelid
    JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
    JOIN unnest(fk.conkey) WITH ORDINALITY AS keys(attnum, position) ON true
    JOIN pg_attribute child_col
      ON child_col.attrelid = fk.conrelid
     AND child_col.attnum = keys.attnum
    WHERE fk.contype = 'f'
      AND fk.confrelid = 'public.regions'::regclass
  LOOP
    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM %I.%I WHERE %I = $1 LIMIT 1)',
      v_reference.child_schema,
      v_reference.child_table,
      v_reference.child_column
    ) INTO v_has_reference USING p_region_id;

    IF v_has_reference THEN
      v_blockers := array_append(v_blockers, v_reference.child_table);
    END IF;
  END LOOP;

  IF cardinality(v_blockers) > 0 THEN
    RAISE EXCEPTION 'Cannot delete region: linked historical records remain in %. Remove all linked records first.',
      array_to_string(v_blockers, ', ')
      USING ERRCODE = 'P0001';
  END IF;

  DELETE FROM public.regions WHERE id = p_region_id;
  RETURN jsonb_build_object('outcome', 'deleted', 'region_id', p_region_id);
EXCEPTION
  WHEN foreign_key_violation THEN
    RAISE EXCEPTION 'Cannot delete region: linked historical records remain. Remove all linked records first.'
      USING ERRCODE = 'P0001';
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_delete_region(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_delete_region(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.admin_delete_region(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_region(uuid) TO service_role;

COMMENT ON FUNCTION public.admin_delete_region(uuid) IS
  'Service-role-only after verified Regions access: permanently deletes only regions with no linked records of any kind.';