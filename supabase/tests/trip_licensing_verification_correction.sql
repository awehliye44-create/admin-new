-- Simulate historical copies before applying the exact production correction.
INSERT INTO public.trips(id, driver_id, status, trip_number)
VALUES ('10000000-0000-0000-0000-000000000004', '20000000-0000-0000-0000-000000000001', 'accepted', 'MATCH');
UPDATE public.trips SET licensing_council_verified = false, status = 'completed', completed_at = now()
WHERE trip_number = 'MATCH';

INSERT INTO public.trips(id, driver_id, status, trip_number)
VALUES ('10000000-0000-0000-0000-000000000005', '20000000-0000-0000-0000-000000000001', 'accepted', 'MISMATCH');
UPDATE public.trips SET licensing_council_snapshot = 'Different Council', licensing_council_verified = false,
  status = 'completed', completed_at = now() WHERE trip_number = 'MISMATCH';

INSERT INTO public.drivers VALUES ('20000000-0000-0000-0000-000000000003', 'PD001', 'Pending', 'Driver', 'pending');
INSERT INTO public.vehicles(driver_id, license_plate, approval_status)
VALUES ('20000000-0000-0000-0000-000000000003', 'PD01 AAA', 'approved');
INSERT INTO public.driver_internal_profiles VALUES ('20000000-0000-0000-0000-000000000003', 'Milton Keynes Council');
INSERT INTO public.trips(driver_id, status, trip_number)
VALUES ('20000000-0000-0000-0000-000000000003', 'accepted', 'PENDING_DRIVER');
UPDATE public.trips SET licensing_council_verified = false, status = 'completed', completed_at = now()
WHERE trip_number = 'PENDING_DRIVER';

INSERT INTO public.drivers VALUES ('20000000-0000-0000-0000-000000000004', 'PV001', 'PendingVehicle', 'Driver', 'approved');
INSERT INTO public.vehicles(driver_id, license_plate, approval_status)
VALUES ('20000000-0000-0000-0000-000000000004', 'PV01 AAA', 'pending');
INSERT INTO public.driver_internal_profiles VALUES ('20000000-0000-0000-0000-000000000004', 'Milton Keynes Council');
INSERT INTO public.trips(driver_id, status, trip_number)
VALUES ('20000000-0000-0000-0000-000000000004', 'accepted', 'PENDING_VEHICLE');
UPDATE public.trips SET vehicle_registration_snapshot = 'PV01 AAA', licensing_council_verified = false,
  status = 'completed', completed_at = now() WHERE trip_number = 'PENDING_VEHICLE';

\ir ../migrations/20261217000602_37d950eb-e52f-4a76-adfa-0caf0ceb4173.sql

SELECT public.test_assert(
  (SELECT licensing_council_verified AND vehicle_registration_snapshot = 'NEW999'
    AND licensing_council_snapshot = 'Wolverhampton Council' FROM public.trips WHERE trip_number = 'MATCH'),
  'historical copied admin-approved details become verified without changing the snapshots'
);
SELECT public.test_assert(
  (SELECT NOT licensing_council_verified FROM public.trips WHERE trip_number = 'MISMATCH'),
  'unmatched council remains Not verified'
);
SELECT public.test_assert(
  (SELECT NOT licensing_council_verified FROM public.trips WHERE trip_number = 'PENDING_DRIVER'),
  'unapproved driver remains Not verified'
);
SELECT public.test_assert(
  (SELECT NOT licensing_council_verified FROM public.trips WHERE trip_number = 'PENDING_VEHICLE'),
  'unapproved vehicle remains Not verified'
);
SELECT public.test_assert(
  (SELECT NOT licensing_council_verified FROM public.trips WHERE trip_number = 'WV001'),
  'missing council remains Not verified'
);

SET test.role = 'service_role';
SELECT public.test_assert(
  public.admin_trip_licensing_details('10000000-0000-0000-0000-000000000004')->>'council_verification' = 'Verified',
  'Trip Details receives Verified for the corrected historical record'
);
SELECT public.test_assert(
  EXISTS (SELECT 1 FROM jsonb_array_elements(public.admin_booking_register_export(
    now() - interval '1 day', now() + interval '1 day', 'Wolverhampton Council')->'rows') row
    WHERE row->>'booking_reference' = 'MATCH' AND row->>'council_verification' = 'Verified'),
  'the booking export receives the same corrected Verified label'
);
DO $$
BEGIN
  BEGIN
    UPDATE public.trips SET licensing_council_verified = false WHERE trip_number = 'MATCH';
    RAISE EXCEPTION 'FAIL: historical verification protection was not restored';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    PERFORM public.test_assert(true, 'historical snapshot protection is restored after the correction');
  END;
END $$;