-- Behavioural checks for the Vehicles full-checklist badge against disposable Postgres.
DO $$
DECLARE
  v_driver uuid := '10000000-0000-0000-0000-000000000001';
  v_vehicle uuid := '20000000-0000-0000-0000-000000000001';
  v_summary jsonb;
BEGIN
  INSERT INTO public.vehicles(id, driver_id) VALUES (v_vehicle, v_driver);
  PERFORM public.test_add_doc(v_driver, NULL, 'phl_license');
  PERFORM public.test_add_doc(v_driver, NULL, 'dvla_driving_license');
  PERFORM public.test_add_doc(v_driver, NULL, 'profile_photo');
  PERFORM public.test_add_doc(v_driver, NULL, 'national_insurance');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'private_hire_insurance');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'mot_certificate');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'phv_license');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'v5_logbook');
  -- An additional uploaded document must not inflate the eight-item mandatory total.
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'additional_insurance_document');

  v_summary := public.test_summary(v_vehicle);
  PERFORM public.test_assert((v_summary->>'required_count')::integer = 8, 'badge requires all eight mandatory service-area documents');
  PERFORM public.test_assert((v_summary->>'approved')::integer = 8, 'four driver uploads plus four matching vehicle uploads approve eight');
  PERFORM public.test_assert(v_summary->>'label' = 'Complete (8/8)', 'fully approved eight-document checklist displays Complete (8/8)');
END $$;

DO $$
DECLARE
  v_driver uuid := '10000000-0000-0000-0000-000000000002';
  v_vehicle uuid := '20000000-0000-0000-0000-000000000002';
  v_other_vehicle uuid := '20000000-0000-0000-0000-000000000003';
  v_summary jsonb;
BEGIN
  INSERT INTO public.vehicles(id, driver_id) VALUES (v_vehicle, v_driver), (v_other_vehicle, v_driver);
  PERFORM public.test_add_doc(v_driver, NULL, 'phl_license');
  PERFORM public.test_add_doc(v_driver, NULL, 'dvla_driving_license');
  PERFORM public.test_add_doc(v_driver, NULL, 'profile_photo');
  -- Driver-level documents linked to a vehicle do not satisfy the driver-level row.
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'national_insurance');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'private_hire_insurance');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'mot_certificate');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'phv_license');
  -- Neither another vehicle's V5 nor a driver-level V5 satisfies this vehicle's row.
  PERFORM public.test_add_doc(v_driver, v_other_vehicle, 'v5_logbook');
  PERFORM public.test_add_doc(v_driver, NULL, 'v5_logbook');

  v_summary := public.test_summary(v_vehicle);
  PERFORM public.test_assert((v_summary->>'required_count')::integer = 8, 'wrong-scope uploads leave the mandatory total at eight');
  PERFORM public.test_assert((v_summary->>'approved')::integer = 6, 'wrong-scope uploads do not inflate the approved count');
  PERFORM public.test_assert((v_summary->>'missing')::integer = 2, 'one misplaced driver document and one other-vehicle document are missing');
  PERFORM public.test_assert(v_summary->>'label' = 'Missing (2)', 'badge reports both incorrectly scoped documents as missing');
END $$;

DO $$
DECLARE
  v_driver uuid := '10000000-0000-0000-0000-000000000003';
  v_vehicle uuid := '20000000-0000-0000-0000-000000000004';
  v_summary jsonb;
BEGIN
  INSERT INTO public.vehicles(id, driver_id) VALUES (v_vehicle, v_driver);
  PERFORM public.test_add_doc(v_driver, NULL, 'phl_license');
  PERFORM public.test_add_doc(v_driver, NULL, 'dvla_driving_license');
  PERFORM public.test_add_doc(v_driver, NULL, 'profile_photo');
  PERFORM public.test_add_doc(v_driver, NULL, 'national_insurance');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'private_hire_insurance');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'mot_certificate');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'phv_license');
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'v5_logbook', 'approved', false);
  PERFORM public.test_add_doc(v_driver, v_vehicle, 'v5_logbook', 'pending', true);

  v_summary := public.test_summary(v_vehicle);
  PERFORM public.test_assert((v_summary->>'approved')::integer = 7, 'superseded approval is excluded from the current count');
  PERFORM public.test_assert((v_summary->>'pending')::integer = 1, 'current replacement contributes its pending status');
  PERFORM public.test_assert(v_summary->>'label' = 'Pending review (1)', 'badge reflects the current replacement rather than old approval');
END $$;
