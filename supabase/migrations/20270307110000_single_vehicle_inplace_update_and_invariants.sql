-- In-place vehicle update workflow + single-vehicle DB invariants.
-- Removes operational multi-vehicle switch / reinstate / shared-assign paths.

BEGIN;

-- Allow in-place update change kind (single-vehicle overwrite).
ALTER TABLE public.vehicle_change_requests
  DROP CONSTRAINT IF EXISTS vehicle_change_requests_change_kind_check;

ALTER TABLE public.vehicle_change_requests
  ADD CONSTRAINT vehicle_change_requests_change_kind_check
  CHECK (change_kind = ANY (ARRAY[
    'replacement'::text,
    'reactivation'::text,
    'shared_assignment'::text,
    'in_place_update'::text
  ]));

-- ---------------------------------------------------------------------------
-- Block vehicle identity updates during an active trip
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_vehicles_block_update_during_active_trip()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_trip uuid;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NEW;
  END IF;

  -- Allow operational flag maintenance without identity change.
  IF NEW.make IS NOT DISTINCT FROM OLD.make
     AND NEW.model IS NOT DISTINCT FROM OLD.model
     AND NEW.year IS NOT DISTINCT FROM OLD.year
     AND NEW.color IS NOT DISTINCT FROM OLD.color
     AND NEW.license_plate IS NOT DISTINCT FROM OLD.license_plate
     AND NEW.capacity IS NOT DISTINCT FROM OLD.capacity
     AND NEW.vehicle_type_id IS NOT DISTINCT FROM OLD.vehicle_type_id
  THEN
    RETURN NEW;
  END IF;

  IF NEW.driver_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT d.current_trip_id INTO v_trip
    FROM public.drivers d
   WHERE d.id = NEW.driver_id;

  IF v_trip IS NOT NULL THEN
    RAISE EXCEPTION 'VEHICLE_LOCKED: cannot update vehicle during an active trip'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_vehicles_block_update_during_active_trip ON public.vehicles;
CREATE TRIGGER trg_vehicles_block_update_during_active_trip
  BEFORE UPDATE ON public.vehicles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_vehicles_block_update_during_active_trip();

-- Reject inserting a second non-archived operational vehicle for a driver.
CREATE OR REPLACE FUNCTION public.trg_vehicles_single_current_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.driver_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF coalesce(NEW.operational_status, 'active') IN ('archived', 'available_in_fleet') THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.vehicles v
     WHERE v.driver_id = NEW.driver_id
       AND v.id IS DISTINCT FROM NEW.id
       AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
  ) THEN
    RAISE EXCEPTION 'SINGLE_VEHICLE_VIOLATION: driver already has a current vehicle'
      USING ERRCODE = 'P0001';
  END IF;

  -- New operational vehicle becomes the sole current.
  NEW.is_trip_active := true;
  NEW.is_primary := true;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_vehicles_single_current_guard ON public.vehicles;
CREATE TRIGGER trg_vehicles_single_current_guard
  BEFORE INSERT ON public.vehicles
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_vehicles_single_current_guard();

-- Replace multi-slot saved max with single-current enforcement (no-op body kept for old callers).
CREATE OR REPLACE FUNCTION public.trg_vehicles_max_saved_per_driver()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  -- Capacity for multiple saved vehicles removed. Single-current guard owns inserts.
  RETURN NEW;
END;
$$;

-- Unique: at most one non-archived/non-fleet vehicle per driver.
DROP INDEX IF EXISTS public.vehicles_one_current_per_driver;
CREATE UNIQUE INDEX vehicles_one_current_per_driver
  ON public.vehicles (driver_id)
  WHERE driver_id IS NOT NULL
    AND coalesce(operational_status, 'active') NOT IN ('archived', 'available_in_fleet');

-- Keep one trip-active flag aligned with current (optional safety).
DROP INDEX IF EXISTS public.vehicles_one_trip_active_per_driver;
CREATE UNIQUE INDEX vehicles_one_trip_active_per_driver
  ON public.vehicles (driver_id)
  WHERE is_trip_active = true
    AND driver_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- In-place vehicle update request (no second vehicles row)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_driver_vehicle_change_request(
  p_make text,
  p_model text,
  p_year integer,
  p_color text,
  p_license_plate text,
  p_idempotency_key uuid DEFAULT NULL::uuid,
  p_reason text DEFAULT NULL::text,
  p_suspend_previous boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_driver_id uuid;
  v_vehicle public.vehicles%ROWTYPE;
  v_existing public.vehicle_change_requests%ROWTYPE;
  v_row public.vehicle_change_requests%ROWTYPE;
  v_make text := btrim(regexp_replace(coalesce(p_make, ''), '\s+', ' ', 'g'));
  v_model text := btrim(regexp_replace(coalesce(p_model, ''), '\s+', ' ', 'g'));
  v_color text := btrim(regexp_replace(coalesce(p_color, ''), '\s+', ' ', 'g'));
  v_plate text := public.normalize_vehicle_licence_plate(p_license_plate);
  v_reason text := NULLIF(btrim(coalesce(p_reason, '')), '');
  v_max_year integer := extract(year FROM (now() AT TIME ZONE 'Europe/London'))::integer + 1;
  v_trip uuid;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  SELECT d.id, d.current_trip_id INTO v_driver_id, v_trip
    FROM public.drivers d
   WHERE d.user_id = v_uid AND d.deleted_at IS NULL
   FOR UPDATE;
  IF v_driver_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'DRIVER_NOT_FOUND');
  END IF;
  IF v_trip IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VEHICLE_LOCKED');
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing
      FROM public.vehicle_change_requests
     WHERE driver_id = v_driver_id AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN jsonb_build_object('ok', true, 'idempotent', true,
        'request', public.vehicle_change_request_json(v_existing));
    END IF;
  END IF;

  SELECT * INTO v_vehicle
    FROM public.vehicles v
   WHERE v.id = public.resolve_current_vehicle_id(v_driver_id)
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_VEHICLE');
  END IF;

  IF v_make = '' OR v_model = '' OR v_color = '' OR length(v_plate) < 2 OR p_year IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  END IF;
  IF length(v_make) > 40 OR length(v_model) > 40 OR length(v_color) > 30 OR length(v_plate) > 12
     OR (v_reason IS NOT NULL AND length(v_reason) > 200) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_INPUT');
  END IF;
  IF p_year < 1980 OR p_year > v_max_year THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_INPUT', 'field', 'year');
  END IF;
  IF v_plate !~ '^[A-Z0-9 ]+$' OR length(public.vehicle_licence_plate_key(v_plate)) < 2 THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_INPUT', 'field', 'licence_plate');
  END IF;

  IF lower(v_make) = lower(btrim(coalesce(v_vehicle.make, '')))
     AND lower(v_model) = lower(btrim(coalesce(v_vehicle.model, '')))
     AND p_year IS NOT DISTINCT FROM v_vehicle.year
     AND lower(v_color) = lower(btrim(coalesce(v_vehicle.color, '')))
     AND public.vehicle_licence_plate_key(v_plate) = public.vehicle_licence_plate_key(v_vehicle.license_plate)
  THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NO_CHANGES');
  END IF;

  SELECT * INTO v_existing
    FROM public.vehicle_change_requests
   WHERE driver_id = v_driver_id AND status = 'pending';
  IF FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'PENDING_REQUEST_EXISTS',
      'request', public.vehicle_change_request_json(v_existing));
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.vehicles other
      JOIN public.drivers od ON od.id = other.driver_id
     WHERE public.vehicle_licence_plate_key(other.license_plate) = public.vehicle_licence_plate_key(v_plate)
       AND other.driver_id IS DISTINCT FROM v_driver_id
       AND od.deleted_at IS NULL
       AND other.operational_status <> 'archived'
  ) OR EXISTS (
    SELECT 1
      FROM public.vehicle_change_requests other_req
     WHERE other_req.status = 'pending'
       AND other_req.driver_id <> v_driver_id
       AND public.vehicle_licence_plate_key(other_req.requested_license_plate) = public.vehicle_licence_plate_key(v_plate)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VEHICLE_OWNERSHIP_CONFLICT');
  END IF;

  INSERT INTO public.vehicle_change_requests (
    driver_id, vehicle_id, status,
    requested_make, requested_model, requested_year, requested_color, requested_license_plate,
    previous_make, previous_model, previous_year, previous_color, previous_license_plate,
    idempotency_key, reason, requested_vehicle_id, suspend_previous, change_kind
  ) VALUES (
    v_driver_id, v_vehicle.id, 'pending',
    v_make, v_model, p_year, v_color, v_plate,
    v_vehicle.make, v_vehicle.model, v_vehicle.year, v_vehicle.color, v_vehicle.license_plate,
    p_idempotency_key, v_reason, v_vehicle.id, false, 'in_place_update'
  )
  RETURNING * INTO v_row;

  UPDATE public.drivers
     SET vehicle_edit_request_status = 'pending'
   WHERE id = v_driver_id;

  INSERT INTO public.audit_logs (event_type, user_id, driver_id, details)
  VALUES ('vehicle_change_request_submitted', v_uid, v_driver_id,
          jsonb_build_object(
            'request_id', v_row.id,
            'vehicle_id', v_vehicle.id,
            'mode', 'in_place_update'
          ));

  RETURN jsonb_build_object('ok', true, 'idempotent', false,
    'request', public.vehicle_change_request_json(v_row));
EXCEPTION
  WHEN OTHERS THEN
    IF SQLERRM ILIKE '%Vehicle is locked%' OR SQLERRM ILIKE 'VEHICLE_LOCKED%' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'VEHICLE_LOCKED');
    END IF;
    IF SQLERRM ILIKE 'SINGLE_VEHICLE_VIOLATION%' THEN
      RETURN jsonb_build_object('ok', false, 'code', 'SINGLE_VEHICLE_VIOLATION');
    END IF;
    RAISE;
END;
$function$;

-- Cancel: no second vehicle to archive.
CREATE OR REPLACE FUNCTION public.cancel_driver_vehicle_change_request(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_driver_id uuid;
  v_row public.vehicle_change_requests%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;

  SELECT d.id INTO v_driver_id
    FROM public.drivers d
   WHERE d.user_id = v_uid AND d.deleted_at IS NULL;

  IF v_driver_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'DRIVER_NOT_FOUND');
  END IF;

  SELECT * INTO v_row
    FROM public.vehicle_change_requests
   WHERE id = p_request_id AND driver_id = v_driver_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;
  IF v_row.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_DECIDED', 'status', v_row.status);
  END IF;

  UPDATE public.vehicle_change_requests
     SET status = 'cancelled',
         cancelled_at = now()
   WHERE id = v_row.id
  RETURNING * INTO v_row;

  UPDATE public.drivers
     SET vehicle_edit_request_status = NULL
   WHERE id = v_driver_id;

  INSERT INTO public.audit_logs (event_type, user_id, driver_id, details)
  VALUES ('vehicle_change_request_cancelled', v_uid, v_driver_id,
          jsonb_build_object('request_id', v_row.id, 'mode', 'in_place_update'));

  RETURN jsonb_build_object('ok', true, 'request', public.vehicle_change_request_json(v_row));
END;
$function$;

-- Admin decide: overwrite SAME vehicles row on approve.
CREATE OR REPLACE FUNCTION public.admin_decide_vehicle_change_request(
  p_request_id uuid,
  p_decision text,
  p_rejection_reason text DEFAULT NULL::text,
  p_admin_notes text DEFAULT NULL::text,
  p_reviewed_document_ids uuid[] DEFAULT NULL::uuid[],
  p_enabled_vehicle_type_ids uuid[] DEFAULT NULL::uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_row public.vehicle_change_requests%ROWTYPE;
  v_vehicle public.vehicles%ROWTYPE;
  v_driver public.drivers%ROWTYPE;
  v_reason text := NULLIF(btrim(coalesce(p_rejection_reason, '')), '');
  v_notes text := NULLIF(btrim(coalesce(p_admin_notes, '')), '');
  v_trip uuid;
BEGIN
  IF v_uid IS NULL OR NOT (
       public.has_role(v_uid, 'admin'::app_role)
       OR public.staff_has_any_page_access(ARRAY['vehicles','drivers'])
     )
  THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'reject') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'INVALID_DECISION');
  END IF;

  SELECT * INTO v_row FROM public.vehicle_change_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  END IF;
  IF v_row.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ALREADY_DECIDED', 'status', v_row.status);
  END IF;

  SELECT * INTO v_driver FROM public.drivers WHERE id = v_row.driver_id FOR UPDATE;
  v_trip := v_driver.current_trip_id;
  SELECT * INTO v_vehicle FROM public.vehicles WHERE id = v_row.vehicle_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VEHICLE_NOT_FOUND');
  END IF;

  IF p_decision = 'reject' THEN
    IF v_reason IS NULL THEN
      RETURN jsonb_build_object('ok', false, 'code', 'REJECTION_REASON_REQUIRED');
    END IF;

    UPDATE public.vehicle_change_requests
       SET status = 'rejected', rejection_reason = v_reason, admin_notes = v_notes,
           reviewed_at = now(), reviewed_by = v_uid
     WHERE id = v_row.id
    RETURNING * INTO v_row;

    UPDATE public.drivers SET vehicle_edit_request_status = 'rejected' WHERE id = v_row.driver_id;

    INSERT INTO public.driver_inbox_messages (driver_id, type, title, body, metadata)
    VALUES (
      v_row.driver_id, 'vehicle_change', 'Vehicle update rejected',
      coalesce(v_reason, 'Your vehicle update request was rejected.'),
      jsonb_build_object('request_id', v_row.id)
    );

    INSERT INTO public.audit_logs (event_type, user_id, driver_id, details)
    VALUES ('vehicle_change_request_rejected', v_uid, v_row.driver_id,
            jsonb_build_object('request_id', v_row.id, 'mode', 'in_place_update'));

    RETURN jsonb_build_object('ok', true, 'request', public.vehicle_change_request_json(v_row));
  END IF;

  -- Approve: atomic in-place overwrite of the current vehicle profile.
  IF v_trip IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'code', 'VEHICLE_LOCKED');
  END IF;

  UPDATE public.vehicles
     SET make = v_row.requested_make,
         model = v_row.requested_model,
         year = v_row.requested_year,
         color = v_row.requested_color,
         license_plate = v_row.requested_license_plate,
         approval_status = 'approved',
         rejection_reason = NULL,
         is_primary = true,
         is_trip_active = true,
         operational_status = CASE
           WHEN operational_status IN ('archived', 'available_in_fleet') THEN 'active'
           ELSE operational_status
         END,
         updated_at = now()
   WHERE id = v_vehicle.id
  RETURNING * INTO v_vehicle;

  -- Ensure no other operational current vehicles remain for this driver.
  UPDATE public.vehicles
     SET operational_status = 'archived',
         is_trip_active = false,
         is_primary = false,
         updated_at = now()
   WHERE driver_id = v_row.driver_id
     AND id IS DISTINCT FROM v_vehicle.id
     AND coalesce(operational_status, 'active') NOT IN ('archived', 'available_in_fleet');

  UPDATE public.vehicle_change_requests
     SET status = 'approved',
         admin_notes = v_notes,
         reviewed_at = now(),
         reviewed_by = v_uid,
         reviewed_document_ids = coalesce(p_reviewed_document_ids, reviewed_document_ids),
         confirmed_vehicle_type_ids = coalesce(p_enabled_vehicle_type_ids, confirmed_vehicle_type_ids),
         requested_vehicle_id = v_vehicle.id
   WHERE id = v_row.id
  RETURNING * INTO v_row;

  UPDATE public.drivers
     SET vehicle_edit_request_status = 'approved'
   WHERE id = v_row.driver_id;

  INSERT INTO public.driver_inbox_messages (driver_id, type, title, body, metadata)
  VALUES (
    v_row.driver_id, 'vehicle_change', 'Vehicle update approved',
    'Your vehicle details were updated.',
    jsonb_build_object('request_id', v_row.id, 'vehicle_id', v_vehicle.id)
  );

  INSERT INTO public.audit_logs (event_type, user_id, driver_id, details)
  VALUES ('vehicle_change_request_approved', v_uid, v_row.driver_id,
          jsonb_build_object(
            'request_id', v_row.id,
            'vehicle_id', v_vehicle.id,
            'mode', 'in_place_update'
          ));

  RETURN jsonb_build_object('ok', true, 'request', public.vehicle_change_request_json(v_row));
END;
$function$;

-- ---------------------------------------------------------------------------
-- Disable multi-vehicle operational RPCs (return FEATURE_REMOVED)
-- DROP first: CREATE OR REPLACE cannot remove prior parameter DEFAULTs.
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.admin_set_trip_active_vehicle(uuid, text);
CREATE OR REPLACE FUNCTION public.admin_set_trip_active_vehicle(
  p_vehicle_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT jsonb_build_object(
    'ok', false,
    'code', 'FEATURE_REMOVED',
    'message', 'Single-vehicle architecture: switching Active vehicles is removed.'
  );
$$;

DROP FUNCTION IF EXISTS public.admin_reactivate_driver_vehicle(uuid, uuid);
CREATE OR REPLACE FUNCTION public.admin_reactivate_driver_vehicle(
  p_vehicle_id uuid,
  p_release_temporary_vehicle_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT jsonb_build_object(
    'ok', false,
    'code', 'FEATURE_REMOVED',
    'message', 'Single-vehicle architecture: reinstate/reactivate is removed.'
  );
$$;

DROP FUNCTION IF EXISTS public.admin_assign_shared_vehicle(uuid, uuid, boolean, text);
CREATE OR REPLACE FUNCTION public.admin_assign_shared_vehicle(
  p_vehicle_id uuid,
  p_driver_id uuid,
  p_suspend_previous boolean DEFAULT true,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT jsonb_build_object(
    'ok', false,
    'code', 'FEATURE_REMOVED',
    'message', 'Single-vehicle architecture: shared/fleet assign is removed.'
  );
$$;

DROP FUNCTION IF EXISTS public.admin_return_shared_vehicle_assignment(uuid, text);
CREATE OR REPLACE FUNCTION public.admin_return_shared_vehicle_assignment(
  p_assignment_id uuid,
  p_ended_reason text DEFAULT 'returned_to_fleet'
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT jsonb_build_object(
    'ok', false,
    'code', 'FEATURE_REMOVED',
    'message', 'Single-vehicle architecture: shared/fleet return is removed.'
  );
$$;

REVOKE ALL ON FUNCTION public.admin_set_trip_active_vehicle(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_set_trip_active_vehicle(uuid, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.admin_reactivate_driver_vehicle(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_reactivate_driver_vehicle(uuid, uuid) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.admin_assign_shared_vehicle(uuid, uuid, boolean, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_assign_shared_vehicle(uuid, uuid, boolean, text) TO authenticated, service_role;
REVOKE ALL ON FUNCTION public.admin_return_shared_vehicle_assignment(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_return_shared_vehicle_assignment(uuid, text) TO authenticated, service_role;

-- Go-online vehicle gate uses current vehicle.
CREATE OR REPLACE FUNCTION public.driver_has_eligible_trip_vehicle(p_driver_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.vehicles v
     WHERE v.id = public.resolve_current_vehicle_id(p_driver_id)
       AND lower(coalesce(v.approval_status, '')) = 'approved'
       AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet', 'suspended_under_repair')
  );
$$;

COMMIT;
