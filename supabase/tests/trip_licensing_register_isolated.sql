DO $$
DECLARE
  v_trip uuid := '10000000-0000-0000-0000-000000000001';
BEGIN
  INSERT INTO public.drivers VALUES ('20000000-0000-0000-0000-000000000001', 'MK001', 'Test', 'Driver');
  INSERT INTO public.vehicles(driver_id, license_plate, approval_status)
    VALUES ('20000000-0000-0000-0000-000000000001', 'KX23 EHE', 'approved');
  INSERT INTO public.driver_internal_profiles VALUES ('20000000-0000-0000-0000-000000000001', 'Milton Keynes Council');
  INSERT INTO public.service_areas VALUES ('30000000-0000-0000-0000-000000000001', 'Milton Keynes');
  INSERT INTO public.trips(id, driver_id, status, trip_number, passenger_name, service_area_id, assigned_at)
    VALUES (v_trip, '20000000-0000-0000-0000-000000000001', 'accepted', 'MK001', 'Passenger One', '30000000-0000-0000-0000-000000000001', now());

  PERFORM public.test_assert(
    EXISTS (SELECT 1 FROM public.trips WHERE id = v_trip
      AND vehicle_registration_snapshot = 'KX23 EHE'
      AND licensing_council_snapshot = 'Milton Keynes Council'
      AND licensing_council_verified),
    'assignment preserves the approved registration and existing Driver Details council'
  );

  UPDATE public.vehicles SET license_plate = 'NEW999' WHERE driver_id = '20000000-0000-0000-0000-000000000001';
  UPDATE public.driver_internal_profiles SET council_licence_authority = 'Wolverhampton Council' WHERE driver_id = '20000000-0000-0000-0000-000000000001';
  UPDATE public.trips SET status = 'completed', completed_at = now() WHERE id = v_trip;
  PERFORM public.test_assert(
    EXISTS (SELECT 1 FROM public.trips WHERE id = v_trip
      AND vehicle_registration_snapshot = 'KX23 EHE'
      AND licensing_council_snapshot = 'Milton Keynes Council'),
    'later vehicle and driver profile changes do not rewrite trip history'
  );

  BEGIN
    UPDATE public.trips SET vehicle_registration_snapshot = 'CHANGED' WHERE id = v_trip;
    RAISE EXCEPTION 'FAIL: terminal snapshot was changed';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    PERFORM public.test_assert(true, 'terminal licensing snapshots reject direct modification');
  END;

  UPDATE public.trips SET driver_id = NULL WHERE id = v_trip;
  PERFORM public.test_assert(
    EXISTS (SELECT 1 FROM public.trips WHERE id = v_trip
      AND driver_id IS NULL
      AND vehicle_registration_snapshot = 'KX23 EHE'
      AND licensing_council_snapshot = 'Milton Keynes Council'),
    'removing a driver account link preserves historical licensing evidence'
  );

  BEGIN
    DELETE FROM public.trips WHERE id = v_trip;
    RAISE EXCEPTION 'FAIL: recent booking was deleted';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    PERFORM public.test_assert(true, 'bookings younger than 12 months reject deletion');
  END;
END $$;

DO $$
DECLARE
  v_trip uuid := '10000000-0000-0000-0000-000000000002';
BEGIN
  INSERT INTO public.trips(id, driver_id, status, created_at, trip_number)
    VALUES (v_trip, '20000000-0000-0000-0000-000000000001', 'accepted', now() - interval '13 months', 'MK002');
  DELETE FROM public.trips WHERE id = v_trip;
  PERFORM public.test_assert(NOT EXISTS (SELECT 1 FROM public.trips WHERE id = v_trip), 'records older than 12 months may be deleted');
END $$;

DO $$
DECLARE
  v_trip uuid := '10000000-0000-0000-0000-000000000003';
  v_result jsonb;
BEGIN
  INSERT INTO public.drivers VALUES ('20000000-0000-0000-0000-000000000002', 'WV001', 'NoCouncil', 'Driver');
  INSERT INTO public.vehicles(driver_id, license_plate, approval_status)
    VALUES ('20000000-0000-0000-0000-000000000002', 'WV70 AAA', 'approved');
  INSERT INTO public.trips(id, driver_id, status, trip_number, cancelled_at)
    VALUES (v_trip, '20000000-0000-0000-0000-000000000002', 'cancelled', 'WV001', now());
  PERFORM public.test_assert(
    EXISTS (SELECT 1 FROM public.trips WHERE id = v_trip
      AND licensing_council_snapshot IS NULL
      AND NOT licensing_council_verified),
    'a missing council never blocks a trip and is marked Not verified'
  );

  SET LOCAL test.role = 'service_role';
  v_result := public.admin_trip_licensing_details(v_trip);
  PERFORM public.test_assert(v_result->>'council_verification' = 'Not verified', 'Trip Details receives the Not verified label');
  v_result := public.admin_booking_register_export(now() - interval '1 day', now() + interval '1 day', NULL);
  PERFORM public.test_assert(jsonb_array_length(v_result->'rows') = 2, 'the register includes completed and cancelled bookings');
  v_result := public.admin_booking_register_export(now() - interval '1 day', now() + interval '1 day', 'Milton Keynes Council');
  PERFORM public.test_assert(jsonb_array_length(v_result->'rows') = 1, 'the register filters by licensing council');
  PERFORM public.test_assert(v_result->'rows'->0->>'vehicle_registration' = 'KX23 EHE', 'the council export contains the preserved registration');
  v_result := public.admin_booking_register_filter_options();
  PERFORM public.test_assert(v_result->'councils' @> '["Milton Keynes Council"]'::jsonb, 'council filter choices come from booking history');
END $$;

DO $$
BEGIN
  SET LOCAL test.role = 'authenticated';
  SET LOCAL test.allowed = 'false';
  PERFORM public.test_assert(
    (public.admin_trip_licensing_details('10000000-0000-0000-0000-000000000001')->>'code') = 'FORBIDDEN',
    'unauthorised register access fails closed'
  );
END $$;

SELECT public.test_assert(
  NOT has_function_privilege('authenticated', 'public.admin_trip_licensing_details(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.admin_booking_register_export(timestamptz,timestamptz,text)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.admin_booking_register_export(timestamptz,timestamptz,text)', 'EXECUTE'),
  'only the verified server action can execute privileged booking reads'
);
