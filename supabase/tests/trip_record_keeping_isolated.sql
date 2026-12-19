-- Behaviour AFTER the change.
\set t1 '00000000-0000-0000-0000-000000000001'

-- Existing bookings intact --------------------------------------------------
SELECT test.ok((SELECT count(*) FROM public.trips) = 8, 'all 8 existing bookings still present');
SELECT test.ok(NOT EXISTS (
  SELECT 1 FROM test.before_bookings b JOIN public.trips t USING (id)
  WHERE b.fingerprint <> md5(row(t.passenger_id, t.passenger_name, t.passenger_phone, t.driver_id, t.previous_driver_id, t.pickup_address,
    t.dropoff_address, t.status, t.booking_source, t.created_at, t.scheduled_at, t.assigned_at, t.started_at, t.completed_at,
    t.cancelled_at, t.cancellation_reason, t.estimated_total_pence, t.final_fare_pence, t.trip_number,
    t.vehicle_registration_snapshot, t.licensing_council_snapshot, t.licensing_council_verified)::text)
), 'no existing booking detail was altered by the migration');
SELECT test.ok((SELECT count(*) FROM public.ride_offers) = 3 AND (SELECT count(*) FROM public.audit_logs) = 5,
  'existing assignment and status history untouched by the migration');
SELECT test.ok(NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.trips'::regclass AND NOT tgisinternal AND tgenabled <> 'O'),
  'every safeguard on bookings is switched back on after the one-off copy');
SELECT test.ok((SELECT count(*) FROM public.trip_record_corrections) = 0, 'the one-off copy created no correction entries');

-- Driver identity copied onto existing bookings -----------------------------
SELECT test.ok((SELECT driver_name_snapshot = 'Amina Yusuf' AND driver_code_snapshot = 'MK001' FROM public.trips WHERE id = :'t1'),
  'existing completed booking keeps driver name and ID');
SELECT test.ok((SELECT driver_name_snapshot IS NULL AND driver_code_snapshot = 'MK002' FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000002'),
  'already-deleted driver: ID kept, name left unavailable (never recorded as "Deleted")');
SELECT test.ok((SELECT driver_code_snapshot = 'MK001' FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000004'),
  'no-show booking keeps the driver last assigned');
SELECT test.ok((SELECT driver_code_snapshot IS NULL FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000003'),
  'booking that never had a driver stays empty');

-- 24-month retention --------------------------------------------------------
SELECT test.denied(format($$DELETE FROM public.trips WHERE id = %L$$, :'t1'), 'completed booking (13 months) cannot be deleted by the database owner');
SELECT test.denied($$DELETE FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000002'$$, 'cancelled booking cannot be deleted');
SELECT test.denied($$DELETE FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000003'$$, 'expired booking cannot be deleted');
SELECT test.denied($$DELETE FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000004'$$, 'no-show booking cannot be deleted');
SELECT test.denied($$DELETE FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000006'$$,
  'booking made 30 months ago for a journey 23 months ago is kept (later date counts)');
SELECT test.denied($$DELETE FROM public.trips WHERE status IS NOT NULL AND status <> 'pending_payment'$$, 'bulk deletion is refused');
SET ROLE service_role;
SELECT test.denied(format($$DELETE FROM public.trips WHERE id = %L$$, :'t1'), 'backend service cannot delete a retained booking');
RESET ROLE;
SET test.uid = '00000000-0000-0000-0000-00000000aaa1';
SET ROLE authenticated;
SELECT test.denied(format($$DELETE FROM public.trips WHERE id = %L$$, :'t1'), 'owner account cannot delete a retained booking');
RESET ROLE;
SELECT test.allowed($$DELETE FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000005'$$,
  'booking older than 24 months is not blocked (and its history goes with it)');
SELECT test.allowed($$DELETE FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000007'$$,
  'unpaid draft that never became a booking can still be discarded');

-- Assignment and status history ---------------------------------------------
SELECT test.denied(format($$DELETE FROM public.ride_offers WHERE trip_id = %L$$, :'t1'), 'assignment history of a retained booking cannot be deleted');
SELECT test.denied(format($$DELETE FROM public.audit_logs WHERE trip_id = %L$$, :'t1'), 'status history of a retained booking cannot be deleted');
SELECT test.ok(public.audit_logs_retention_cleanup(90) = 2, 'daily cleanup now removes only non-booking logs and history of bookings past 24 months');
SELECT test.ok((SELECT count(*) FROM public.audit_logs WHERE trip_id = :'t1') = 1, '13-month-old status history survives the daily cleanup');
SELECT test.ok((SELECT count(*) FROM public.audit_logs WHERE trip_id IS NULL) = 1, 'non-booking logs keep their 90-day rule');

-- Finished-record protection ------------------------------------------------
SET ROLE authenticated;
SELECT test.denied(format($$UPDATE public.trips SET pickup_address = 'Rewritten' WHERE id = %L$$, :'t1'), 'owner account cannot rewrite a completed booking directly');
SELECT test.denied(format($$UPDATE public.trips SET passenger_name = 'Someone Else', completed_at = now() WHERE id = %L$$, :'t1'), 'passenger and completion time are locked');
SELECT test.denied($$UPDATE public.trips SET cancellation_reason = 'edited' WHERE id = '00000000-0000-0000-0000-000000000002'$$, 'cancelled booking details are locked');
SELECT test.denied($$UPDATE public.trips SET driver_name_snapshot = 'Other Driver' WHERE id = '00000000-0000-0000-0000-000000000004'$$, 'preserved driver identity is locked');
SELECT test.allowed(format($$UPDATE public.trips SET tip_amount_pence = 100 WHERE id = %L$$, :'t1'), 'REGRESSION: non-record fields on a finished trip still update (tips, ratings, invoices)');
SELECT test.allowed($$UPDATE public.trips SET pickup_address = 'New pickup', driver_id = '00000000-0000-0000-0000-0000000000d1', assigned_at = now() WHERE id = '00000000-0000-0000-0000-000000000008'$$,
  'REGRESSION: a live trip is not affected by the lock');
RESET ROLE;
SELECT test.ok((SELECT count(*) FROM public.trip_record_corrections) = 0, 'refused edits leave no trace and change nothing');

-- Backend change is recorded with previous and new values
SET ROLE service_role;
UPDATE public.trips SET passenger_name = 'Pat Passenger-Smith' WHERE id = :'t1';
UPDATE public.trips SET passenger_phone = '07000000003' WHERE id = '00000000-0000-0000-0000-000000000003';
RESET ROLE;
SELECT test.ok((SELECT previous_values = '{"passenger_name":"Pat Passenger"}'::jsonb AND new_values = '{"passenger_name":"Pat Passenger-Smith"}'::jsonb
    AND reason LIKE 'No reason supplied%' AND trip_reference = 'MK-001'
  FROM public.trip_record_corrections WHERE trip_id = :'t1'), 'backend change to a finished booking is logged with previous and new values');
SELECT test.ok(NOT EXISTS (SELECT 1 FROM public.trip_record_corrections WHERE trip_id = '00000000-0000-0000-0000-000000000003'),
  'automatic first fill of an empty field is not treated as a correction');

-- Authorised correction: owner only, reason required, through the checked admin route only
SELECT test.ok(NOT has_function_privilege('authenticated', 'public.admin_correct_trip_record(uuid,jsonb,text,uuid)', 'execute'),
  'corrections cannot be called straight from a browser session');
SET test.role = 'service_role';
SET test.uid = '';
SELECT test.ok(public.admin_correct_trip_record(:'t1', '{"pickup_address":"1 High St"}', 'Typo fixed', '00000000-0000-0000-0000-00000000aaa2') ->> 'code' = 'FORBIDDEN', 'non-owner staff cannot correct a finished booking');
SELECT test.ok(public.admin_correct_trip_record(:'t1', '{"pickup_address":"1 High St"}', '  ', '00000000-0000-0000-0000-00000000aaa1') ->> 'code' = 'REASON_REQUIRED', 'a correction without a reason is refused');
SELECT test.ok(public.admin_correct_trip_record(:'t1', '{"final_fare_pence":"1"}', 'Change the fare', '00000000-0000-0000-0000-00000000aaa1') ->> 'code' = 'FIELD_NOT_CORRECTABLE', 'fares and other fields cannot be corrected this way');
SELECT test.ok(public.admin_correct_trip_record('00000000-0000-0000-0000-000000000008', '{"pickup_address":"1 High St"}', 'Typo fixed', '00000000-0000-0000-0000-00000000aaa1') ->> 'code' = 'NOT_FINISHED', 'live trips are not corrected through the correction route');
SELECT test.ok((public.admin_correct_trip_record(:'t1', '{"pickup_address":"1 High St"}', 'Customer confirmed the correct address', '00000000-0000-0000-0000-00000000aaa1') ->> 'ok')::boolean, 'owner correction with a reason is applied');
RESET test.role;
SET test.uid = '00000000-0000-0000-0000-00000000aaa1';
SELECT test.ok((SELECT changed_by = '00000000-0000-0000-0000-00000000aaa1' AND changed_by_name = 'Olivia Owner'
    AND reason = 'Customer confirmed the correct address' AND created_at > now() - interval '1 minute'
    AND previous_values = '{"pickup_address":"Pickup"}'::jsonb AND new_values = '{"pickup_address":"1 High St"}'::jsonb
  FROM public.trip_record_corrections WHERE trip_id = :'t1' ORDER BY created_at DESC LIMIT 1),
  'correction log holds previous value, new value, time, administrator and reason');
SELECT test.denied($$UPDATE public.trip_record_corrections SET reason = 'hidden'$$, 'correction log cannot be edited');
SELECT test.denied($$DELETE FROM public.trip_record_corrections$$, 'correction log cannot be deleted');

-- Account deletion ----------------------------------------------------------
UPDATE public.drivers SET first_name = 'Deleted', last_name = 'Driver', deleted_at = now() WHERE id = '00000000-0000-0000-0000-0000000000d1';
SELECT test.ok((SELECT driver_name_snapshot = 'Amina Yusuf' FROM public.trips WHERE id = :'t1'), 'driver account deletion (profile minimised) leaves the booking''s driver name intact');
DELETE FROM public.drivers WHERE id = '00000000-0000-0000-0000-0000000000d1';
SELECT test.ok((SELECT driver_id IS NULL AND driver_name_snapshot = 'Amina Yusuf' AND driver_code_snapshot = 'MK001'
    AND vehicle_registration_snapshot = 'KX23 EHE' FROM public.trips WHERE id = :'t1'),
  'driver row removed entirely: booking keeps driver name, ID and vehicle registration');
SELECT test.ok((SELECT passenger_name = 'Pat Passenger-Smith' AND passenger_phone = '07000000001' AND pickup_address = '1 High St' FROM public.trips WHERE id = :'t1'),
  'passenger and journey details live on the booking, independent of any customer profile');
SELECT test.ok((SELECT count(*) FROM public.trips) = 8, 'no booking was removed by account deletion');

-- New assignments capture the driver at the time ----------------------------
INSERT INTO public.drivers VALUES ('00000000-0000-0000-0000-0000000000d3', 'MK003', 'Bilal', 'Khan', NULL);
SET ROLE service_role;
UPDATE public.trips SET driver_id = '00000000-0000-0000-0000-0000000000d3', assigned_at = now() WHERE id = '00000000-0000-0000-0000-000000000008';
RESET ROLE;
UPDATE public.drivers SET first_name = 'Renamed' WHERE id = '00000000-0000-0000-0000-0000000000d3';
SELECT test.ok((SELECT driver_name_snapshot = 'Bilal Khan' AND driver_code_snapshot = 'MK003' FROM public.trips WHERE id = '00000000-0000-0000-0000-000000000008'),
  'a new assignment records the driver as they were, unaffected by a later profile change');

-- Export ---------------------------------------------------------------------
SET test.role = 'service_role';
CREATE TEMP TABLE export_all AS
  SELECT public.admin_booking_register_export(now() - interval '24 months', now(), p_format => 'csv', p_actor_user_id => '00000000-0000-0000-0000-00000000aaa1') AS payload;
SELECT test.ok((SELECT (payload ->> 'count')::int = 7 AND jsonb_array_length(payload -> 'rows') = 7 FROM export_all),
  'export returns every booking in the last 24 months: completed, cancelled, expired, no-show');
SELECT test.ok((SELECT (public.admin_booking_register_export(now() - interval '7 days', now()) ->> 'count')::int = 4), 'date range filter (last 7 days)');
SELECT test.ok((SELECT (public.admin_booking_register_export(now() - interval '24 months', now(), p_status => 'cancelled') ->> 'count')::int = 1), 'trip status filter');
SELECT test.ok((SELECT (public.admin_booking_register_export(now() - interval '24 months', now(), p_driver_code => 'mk001') ->> 'count')::int = 2), 'driver ID filter (uses the preserved ID, still works after the driver was deleted)');
SELECT test.ok((SELECT (public.admin_booking_register_export(now() - interval '24 months', now(), p_service_area_id => '00000000-0000-0000-0000-0000000000a2') ->> 'count')::int = 1), 'service area filter');
SELECT test.ok((SELECT (public.admin_booking_register_export(now() - interval '24 months', now(), p_council => 'milton keynes council') ->> 'count')::int = 2), 'licensing council filter');
SELECT test.ok((
  WITH p1 AS (SELECT public.admin_booking_register_export(now() - interval '24 months', now(), p_limit => 3, p_offset => 0) AS p),
       p2 AS (SELECT public.admin_booking_register_export(now() - interval '24 months', now(), p_limit => 3, p_offset => 3) AS p),
       p3 AS (SELECT public.admin_booking_register_export(now() - interval '24 months', now(), p_limit => 3, p_offset => 6) AS p),
       ids AS (SELECT r ->> 'trip_id' AS id FROM p1, jsonb_array_elements(p -> 'rows') r
               UNION ALL SELECT r ->> 'trip_id' FROM p2, jsonb_array_elements(p -> 'rows') r
               UNION ALL SELECT r ->> 'trip_id' FROM p3, jsonb_array_elements(p -> 'rows') r)
  SELECT count(*) = 7 AND count(DISTINCT id) = 7 FROM ids
), 'paged export covers all matching records exactly once, beyond the first page');

CREATE TEMP TABLE export_rows AS SELECT r AS row FROM export_all, jsonb_array_elements(payload -> 'rows') r;
SELECT test.ok((SELECT row ->> 'passenger_name' = 'Pat Passenger-Smith' AND row ->> 'driver_name' = 'Amina Yusuf' AND row ->> 'driver_code' = 'MK001'
    AND row ->> 'vehicle_registration' = 'KX23 EHE' AND row ->> 'council_verification' = 'Verified'
    AND (row ->> 'quoted_fare_pence')::int = 850 AND (row ->> 'final_fare_pence')::int = 900 AND row ->> 'currency' = 'GBP'
    AND row ->> 'accepted_at' IS NOT NULL AND row ->> 'assigned_at' IS NOT NULL AND row ->> 'arrived_at' IS NOT NULL
    AND row ->> 'started_at' IS NOT NULL AND row ->> 'completed_at' IS NOT NULL AND row ->> 'booking_source' = 'choose_ride'
    AND row ->> 'pickup_time_basis' LIKE 'Immediate%'
  FROM export_rows WHERE row ->> 'booking_reference' = 'MK-001'), 'completed booking exports with every stored detail matching the record');
SELECT test.ok((SELECT row ->> 'hirer_name' = 'Acme Ltd' AND row ->> 'hirer_type' = 'Corporate account' AND row ->> 'cancelled_by' = 'passenger'
    AND row ->> 'cancellation_reason' = 'Changed plans' AND row ->> 'cancelled_at' IS NOT NULL
    AND row -> 'final_fare_pence' = 'null'::jsonb AND row -> 'driver_name' = 'null'::jsonb AND row ->> 'driver_code' = 'MK002'
    AND row -> 'vehicle_registration' = 'null'::jsonb AND row ->> 'council_verification' = 'Not verified'
  FROM export_rows WHERE row ->> 'booking_reference' = 'MK-002'), 'cancelled booking exports hirer, cancellation details and leaves unknown values empty (nothing substituted)');
SELECT test.ok(NOT EXISTS (
  SELECT 1 FROM export_rows, jsonb_object_keys(row) k WHERE k ~* 'provider|payment|invoice|token|email|card|url|secret'
), 'export contains no payment credentials, invoice links or email addresses');

-- Security and logging
SELECT test.ok((SELECT count(*) FROM public.trip_record_export_log) = 7, 'each retrieval is logged once (later pages of the same export are not double-counted)');
SELECT test.ok((SELECT actor_user_id = '00000000-0000-0000-0000-00000000aaa1' AND actor_name = 'Olivia Owner' AND format = 'csv'
    AND record_count = 7 AND filters ? 'start' AND filters ? 'status'
  FROM public.trip_record_export_log ORDER BY created_at LIMIT 1), 'export log records who, when, format, filters and record count');
SELECT test.denied($$UPDATE public.trip_record_export_log SET record_count = 0$$, 'export log cannot be edited');
SELECT test.denied($$DELETE FROM public.trip_record_export_log$$, 'export log cannot be deleted');
SELECT test.ok(public.admin_booking_register_export(now() - interval '1 day', now(), p_format => 'xlsx') ->> 'code' = 'INVALID_FORMAT', 'unknown format refused');
RESET test.role;
SET test.allowed = 'false';
SELECT test.ok(public.admin_booking_register_export(now() - interval '24 months', now()) ->> 'code' = 'FORBIDDEN', 'staff without Trip History access cannot export');
SELECT test.ok(public.admin_booking_register_filter_options() ->> 'code' = 'FORBIDDEN', 'staff without Trip History access cannot load export filters');
SET test.allowed = 'true';
SELECT test.ok(NOT has_function_privilege('authenticated', 'public.admin_booking_register_export(timestamptz,timestamptz,text,text,uuid,text,text,integer,integer,uuid)', 'execute')
  AND NOT has_function_privilege('anon', 'public.admin_booking_register_export(timestamptz,timestamptz,text,text,uuid,text,text,integer,integer,uuid)', 'execute'),
  'export can only be reached through the checked admin route, never directly from a browser');
SELECT test.ok(to_regprocedure('public.admin_booking_register_export(timestamptz,timestamptz,text)') IS NULL, 'the old unlogged export no longer exists');
SELECT test.ok((SELECT jsonb_array_length(o -> 'service_areas') = 2 AND jsonb_array_length(o -> 'statuses') >= 4 AND jsonb_array_length(o -> 'councils') = 1
  FROM (SELECT public.admin_booking_register_filter_options() AS o) x), 'filter choices list service areas, statuses and councils');

-- Performance: 20,000 extra bookings ----------------------------------------
INSERT INTO public.trips (passenger_id, passenger_name, status, created_at, completed_at, estimated_total_pence, final_fare_pence, trip_number, service_area_id, booking_source)
SELECT gen_random_uuid(), 'Bulk ' || g, 'completed', now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval, 800, 800, 'BULK-' || g,
       '00000000-0000-0000-0000-0000000000a1', 'choose_ride'
FROM generate_series(1, 20000) g;
ANALYZE public.trips;
DO $$
DECLARE v_started timestamptz := clock_timestamp(); v_ms numeric; v_payload jsonb; v_total int := 0; v_offset int := 0;
BEGIN
  PERFORM set_config('test.role', 'service_role', true);
  LOOP
    v_payload := public.admin_booking_register_export(now() - interval '24 months', now(), p_limit => 1000, p_offset => v_offset);
    v_total := v_total + jsonb_array_length(v_payload -> 'rows');
    EXIT WHEN jsonb_array_length(v_payload -> 'rows') < 1000;
    v_offset := v_offset + 1000;
  END LOOP;
  v_ms := round(extract(epoch FROM clock_timestamp() - v_started) * 1000);
  RAISE NOTICE 'PERF: exported % bookings in % ms (% pages)', v_total, v_ms, v_offset / 1000 + 1;
  PERFORM test.ok(v_total = 20007, 'full export of 20,007 bookings returns every record');
  PERFORM test.ok(v_ms < 15000, 'full export of 20,007 bookings completes in under 15 seconds');
END $$;
DO $$
DECLARE v_started timestamptz := clock_timestamp(); v_ms numeric;
BEGIN
  UPDATE public.trips SET tip_amount_pence = 50 WHERE trip_number LIKE 'BULK-%';
  v_ms := round(extract(epoch FROM clock_timestamp() - v_started) * 1000);
  RAISE NOTICE 'PERF: 20,000 ordinary updates to finished trips took % ms', v_ms;
  PERFORM test.ok(v_ms < 15000, 'ordinary updates to finished trips are not slowed by the new safeguards');
END $$;

SELECT 'TRIP_RECORD_KEEPING_CHECKS_PASSED=' || (SELECT last_value FROM test.passed) AS result;
