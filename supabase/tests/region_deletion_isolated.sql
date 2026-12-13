-- Behavioural checks for strict region deletion against disposable Postgres.
DO $$
DECLARE
  v_result jsonb;
BEGIN
  INSERT INTO public.regions VALUES ('10000000-0000-0000-0000-000000000001', 'EMPTY', 'inactive');
  v_result := public.admin_delete_region('10000000-0000-0000-0000-000000000001');
  PERFORM public.test_assert(v_result->>'outcome' = 'deleted', 'completely unlinked region deletes permanently');
  PERFORM public.test_assert(NOT EXISTS (SELECT 1 FROM public.regions WHERE id = '10000000-0000-0000-0000-000000000001'), 'deleted region row is gone');
END $$;

DO $$
BEGIN
  INSERT INTO public.regions VALUES ('10000000-0000-0000-0000-000000000002', 'UGANDA', 'inactive');
  INSERT INTO public.service_areas VALUES ('20000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000002', now());
  BEGIN
    PERFORM public.admin_delete_region('10000000-0000-0000-0000-000000000002');
    RAISE EXCEPTION 'FAIL: archived service area allowed deletion';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    PERFORM public.test_assert(SQLERRM LIKE '%1 service area(s) and 0 driver record(s)%', 'archived service area still blocks deletion with concrete count');
  END;
  PERFORM public.test_assert(EXISTS (SELECT 1 FROM public.regions WHERE id = '10000000-0000-0000-0000-000000000002'), 'region with archived service area is preserved');
END $$;

DO $$
BEGIN
  INSERT INTO public.regions VALUES ('10000000-0000-0000-0000-000000000003', 'DRIVER HISTORY', 'inactive');
  INSERT INTO public.drivers VALUES ('20000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000003', now());
  BEGIN
    PERFORM public.admin_delete_region('10000000-0000-0000-0000-000000000003');
    RAISE EXCEPTION 'FAIL: deleted driver allowed deletion';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    PERFORM public.test_assert(SQLERRM LIKE '%0 service area(s) and 1 driver record(s)%', 'deleted driver history still blocks deletion');
  END;
END $$;

DO $$
BEGIN
  INSERT INTO public.regions VALUES ('10000000-0000-0000-0000-000000000004', 'INVOICE HISTORY', 'inactive');
  INSERT INTO public.invoices VALUES ('20000000-0000-0000-0000-000000000004', '10000000-0000-0000-0000-000000000004');
  BEGIN
    PERFORM public.admin_delete_region('10000000-0000-0000-0000-000000000004');
    RAISE EXCEPTION 'FAIL: invoice allowed deletion';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    PERFORM public.test_assert(SQLERRM LIKE '%invoices%', 'invoice history is named as a deletion blocker');
  END;
  PERFORM public.test_assert(EXISTS (SELECT 1 FROM public.invoices WHERE id = '20000000-0000-0000-0000-000000000004'), 'invoice remains unchanged after blocked deletion');
  DELETE FROM public.invoices WHERE id = '20000000-0000-0000-0000-000000000004';
  PERFORM public.admin_delete_region('10000000-0000-0000-0000-000000000004');
  PERFORM public.test_assert(NOT EXISTS (SELECT 1 FROM public.regions WHERE id = '10000000-0000-0000-0000-000000000004'), 'region deletes after invoice link is explicitly removed');
END $$;

DO $$
BEGIN
  INSERT INTO public.regions VALUES ('10000000-0000-0000-0000-000000000005', 'CASCADE HISTORY', 'inactive');
  INSERT INTO public.custom_zones VALUES ('20000000-0000-0000-0000-000000000005', '10000000-0000-0000-0000-000000000005');
  BEGIN
    PERFORM public.admin_delete_region('10000000-0000-0000-0000-000000000005');
    RAISE EXCEPTION 'FAIL: cascade erased custom zone';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    PERFORM public.test_assert(SQLERRM LIKE '%custom_zones%', 'cascade-linked record blocks strict deletion');
  END;
  PERFORM public.test_assert(EXISTS (SELECT 1 FROM public.custom_zones WHERE id = '20000000-0000-0000-0000-000000000005'), 'cascade-linked custom zone remains unchanged');
END $$;

DO $$
BEGIN
  INSERT INTO public.regions VALUES ('10000000-0000-0000-0000-000000000006', 'SET NULL HISTORY', 'inactive');
  INSERT INTO public.notifications VALUES ('20000000-0000-0000-0000-000000000006', '10000000-0000-0000-0000-000000000006');
  BEGIN
    PERFORM public.admin_delete_region('10000000-0000-0000-0000-000000000006');
    RAISE EXCEPTION 'FAIL: set-null erased historical region link';
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    PERFORM public.test_assert(SQLERRM LIKE '%notifications%', 'set-null linked history blocks strict deletion');
  END;
  PERFORM public.test_assert(EXISTS (SELECT 1 FROM public.notifications WHERE id = '20000000-0000-0000-0000-000000000006' AND target_region_id = '10000000-0000-0000-0000-000000000006'), 'historical notification link remains unchanged');
END $$;

DO $$
BEGIN
  BEGIN
    PERFORM public.admin_delete_region('10000000-0000-0000-0000-000000000099');
    RAISE EXCEPTION 'FAIL: missing region accepted';
  EXCEPTION WHEN SQLSTATE 'P0002' THEN
    PERFORM public.test_assert(SQLERRM = 'Region not found', 'missing region returns a clear error');
  END;
END $$;

SELECT public.test_assert(
  NOT has_function_privilege('authenticated', 'public.admin_delete_region(uuid)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.admin_delete_region(uuid)', 'EXECUTE')
  AND has_function_privilege('service_role', 'public.admin_delete_region(uuid)', 'EXECUTE'),
  'only the verified service action can execute strict deletion'
);
