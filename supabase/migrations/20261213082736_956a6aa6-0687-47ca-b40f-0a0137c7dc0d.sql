DROP FUNCTION public.admin_delete_region(uuid);

CREATE OR REPLACE FUNCTION public.admin_delete_region(
  p_region_id uuid,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $function$
DECLARE
  v_region record;
  v_current_drivers integer;
  v_service_areas integer;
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

  SELECT count(*)
  INTO v_service_areas
  FROM public.service_areas sa
  WHERE sa.region_id = p_region_id
    AND sa.archived_at IS NULL;

  SELECT count(*)
  INTO v_current_drivers
  FROM public.drivers d
  LEFT JOIN public.service_areas sa ON sa.id = d.service_area_id
  WHERE d.deleted_at IS NULL
    AND (
      sa.region_id = p_region_id
      OR (d.service_area_id IS NULL AND d.region_id = p_region_id)
    );

  IF v_service_areas > 0 OR v_current_drivers > 0 THEN
    RAISE EXCEPTION 'Cannot delete region with assigned drivers or service areas'
      USING ERRCODE = 'P0001';
  END IF;

  -- Preserve every historical reference. If any FK prevents a hard delete,
  -- roll back the whole delete attempt (including cascades) and archive instead.
  BEGIN
    DELETE FROM public.regions WHERE id = p_region_id;
    RETURN jsonb_build_object('outcome', 'deleted', 'region_id', p_region_id);
  EXCEPTION
    WHEN foreign_key_violation THEN
      NULL;
  END;

  UPDATE public.regions
  SET archived_at = now(),
      archived_by = COALESCE(p_actor_user_id, auth.uid()),
      status = 'inactive',
      updated_at = now()
  WHERE id = p_region_id;

  RETURN jsonb_build_object('outcome', 'archived', 'region_id', p_region_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_delete_region(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.admin_delete_region(uuid, uuid) FROM anon;
REVOKE ALL ON FUNCTION public.admin_delete_region(uuid, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.admin_delete_region(uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.admin_delete_region(uuid, uuid) IS
  'Service-role-only after verified Regions access: hard-delete unused regions; archive regions retained by history; reject current operational assignments.';