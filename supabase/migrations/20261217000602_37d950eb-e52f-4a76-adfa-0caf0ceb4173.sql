DO $correction$
BEGIN
  LOCK TABLE public.trips IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.trips DISABLE TRIGGER tr_protect_terminal_trip_licensing_snapshot;

  UPDATE public.trips t
  SET licensing_council_verified = true
  FROM public.drivers d, public.driver_internal_profiles p
  WHERE t.driver_id = d.id
    AND p.driver_id = d.id
    AND d.approval_status = 'approved'
    AND NOT t.licensing_council_verified
    AND NULLIF(btrim(t.licensing_council_snapshot), '') = NULLIF(btrim(p.council_licence_authority), '')
    AND EXISTS (
      SELECT 1 FROM public.vehicles v
      WHERE v.driver_id = d.id
        AND v.approval_status = 'approved'
        AND NULLIF(btrim(v.license_plate), '') = NULLIF(btrim(t.vehicle_registration_snapshot), '')
    );

  ALTER TABLE public.trips ENABLE TRIGGER tr_protect_terminal_trip_licensing_snapshot;
END;
$correction$;

COMMENT ON COLUMN public.trips.licensing_council_verified IS
  'Approved vehicle registration and Driver Details Council Licence recorded on the trip. Historical copied details are verified when matched to an approved driver and approved vehicle; not an independent council-authority check.';