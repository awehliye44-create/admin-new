-- Behaviour BEFORE the change, proven on the same sample data (each probe is rolled back).
CREATE SCHEMA test;
CREATE SEQUENCE test.passed;
CREATE FUNCTION test.ok(p_cond boolean, p_label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_cond IS NOT TRUE THEN RAISE EXCEPTION 'FAILED: %', p_label; END IF;
  PERFORM nextval('test.passed');
  RAISE NOTICE 'ok - %', p_label;
END; $$;
-- Runs a statement that must be refused with "insufficient privilege".
CREATE FUNCTION test.denied(p_sql text, p_label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN insufficient_privilege THEN
    PERFORM test.ok(true, p_label);
    RETURN;
  END;
  RAISE EXCEPTION 'FAILED (statement was allowed): %', p_label;
END; $$;
-- Runs a statement that must succeed, then undoes it.
CREATE FUNCTION test.allowed(p_sql text, p_label text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    RAISE EXCEPTION 'TEST_ROLLBACK';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'TEST_ROLLBACK' THEN RAISE EXCEPTION 'FAILED (%): %', SQLERRM, p_label; END IF;
  END;
  PERFORM test.ok(true, p_label);
END; $$;
GRANT USAGE ON SCHEMA test TO authenticated, service_role;
GRANT USAGE ON SEQUENCE test.passed TO authenticated, service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA test TO authenticated, service_role;

CREATE TABLE test.before_bookings AS
  SELECT id, md5(row(passenger_id, passenger_name, passenger_phone, driver_id, previous_driver_id, pickup_address,
    dropoff_address, status, booking_source, created_at, scheduled_at, assigned_at, started_at, completed_at,
    cancelled_at, cancellation_reason, estimated_total_pence, final_fare_pence, trip_number,
    vehicle_registration_snapshot, licensing_council_snapshot, licensing_council_verified)::text) AS fingerprint
  FROM public.trips;

DO $$
DECLARE v_deleted integer;
BEGIN
  BEGIN
    v_deleted := public.audit_logs_retention_cleanup(90);
    RAISE EXCEPTION 'TEST_ROLLBACK %', v_deleted;
  EXCEPTION WHEN OTHERS THEN
    PERFORM test.ok(SQLERRM = 'TEST_ROLLBACK 3', 'BEFORE: daily cleanup removed booking status history older than 90 days (' || SQLERRM || ')');
  END;
END $$;
SELECT test.allowed($$DELETE FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000001'$$,
  'BEFORE: a 13-month-old booking could be deleted');
SELECT test.allowed($$DELETE FROM public.ride_offers WHERE trip_id = '00000000-0000-0000-0000-000000000001'$$,
  'BEFORE: assignment history of a retained booking could be deleted');
SELECT test.allowed($$UPDATE public.trips SET pickup_address = 'Rewritten' WHERE id = '00000000-0000-0000-0000-000000000001'$$,
  'BEFORE: a completed booking could be rewritten with no record of the change');
