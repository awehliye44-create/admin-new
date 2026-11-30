-- Accept path: single-vehicle current resolver — one index lookup.
-- Partial unique index vehicles_one_current_per_driver already guarantees ≤1
-- non-archived / non-fleet vehicle per driver. Legacy multi-row fallback
-- scans from the pre-single-vehicle era are removed (extra Accept latency).
--
-- Eligibility, payment, and accept_ride_offer atomic boundaries are unchanged.
-- This function remains STABLE SECURITY DEFINER and returns NULL when no
-- current vehicle exists (same contract).

CREATE OR REPLACE FUNCTION public.resolve_current_vehicle_id(p_driver_id uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_driver_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- vehicles_one_current_per_driver (partial unique on driver_id) → ≤1 row.
  SELECT v.id INTO v_id
    FROM public.vehicles v
   WHERE v.driver_id = p_driver_id
     AND coalesce(v.operational_status, 'active') NOT IN ('archived', 'available_in_fleet')
   LIMIT 1;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_current_vehicle_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_current_vehicle_id(uuid) TO authenticated, service_role;

COMMENT ON FUNCTION public.resolve_current_vehicle_id(uuid) IS
  'Authoritative current vehicle for a driver. Single-vehicle invariant: at most one non-archived/non-fleet vehicle (vehicles_one_current_per_driver).';
