-- PREPARED — NOT APPLIED (awaiting approval; guarded per-file procedure only)
--
-- Seven of the 46 detections wrapped by ops_run_all_detections() fail INTERNALLY
-- on every 5-minute run (the endpoint still returns HTTP 200 because each
-- detection is isolated in its own EXCEPTION block). Verified read-only on
-- 2026-12-07 against production function definitions + information_schema:
--
--   api_latency_error     ops_upsert_alert(... 8 args) does not exist — only the
--                         14-arg signature exists (related ids / entity added later)
--   dup_bookings_error    trips.customer_id does not exist (column is passenger_id)
--   dup_dispatch_error    relation public.trip_offers does not exist (ride_offers)
--   earning_gaps_error    driver_wallet_ledger.trip_id does not exist
--                         (related_trip_id; entry_type → type, values TRIP_EARNING_*),
--                         trip_finance.gross_fare_pence does not exist (trips has it)
--   fatal_logs_error      record "r" is not assigned yet — the FOR query's NOT EXISTS
--                         referenced the loop variable instead of the row alias
--   payment_gaps_error    trip_finance.payment_status does not exist
--   payout_failures_error payout_batches.driver_count does not exist (total_drivers)
--   duplicate_payouts     payout_items.period_start does not exist — this one was
--                         SILENTLY swallowed (`WHEN undefined_column THEN … 'column
--                         mismatch'`) and reported 0 every run; the swallow is removed
--                         so genuine errors surface in ops_run_all_detections.
--
-- Five more detections carry the same 8-arg ops_upsert_alert call but only fail
-- when a row matches (latent): stuck_dispatch, corporate_booking_issues,
-- money_screen_delays, slow_screens, version_issues — corrected here as well.
--
-- All of these are schema / signature drift (detections written against an older
-- schema and never updated) — not live incidents. They are MONITORING ONLY:
-- the only write is ops_upsert_alert → ops_alerts. No financial mutation.
-- Semantics are kept as close as possible to the originals; where a column no
-- longer exists the nearest current SSOT column is used and documented inline.

-- 1. API latency spikes — 14-arg upsert signature
CREATE OR REPLACE FUNCTION public.ops_detect_api_latency_spikes()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT e.app_name, e.screen_name as endpoint,
      round(avg(e.metric_value)) as avg_ms, count(*) as sample_count,
      round(percentile_cont(0.95) WITHIN GROUP (ORDER BY e.metric_value)) as p95_ms
    FROM public.app_performance_events e
    WHERE e.created_at >= now() - interval '30 minutes'
      AND e.metric_name = 'api_latency'
      AND e.is_synthetic = false
    GROUP BY e.app_name, e.screen_name
    HAVING avg(e.metric_value) > 2000
  LOOP
    PERFORM public.ops_upsert_alert(
      'api_latency_' || rec.app_name || '_' || lower(replace(coalesce(rec.endpoint, 'unknown'), '/', '_')),
      CASE WHEN rec.app_name IN ('customer_app','driver_app') THEN rec.app_name ELSE 'backend' END,
      CASE WHEN rec.p95_ms > 5000 THEN 'critical' ELSE 'warning' END,
      'detection', rec.app_name,
      'API latency spike: ' || coalesce(rec.endpoint, 'unknown') || ' (' || rec.app_name || ')',
      'Avg ' || rec.avg_ms || 'ms, P95 ' || rec.p95_ms || 'ms over ' || rec.sample_count || ' calls in last 30min',
      NULL, NULL, NULL, NULL, NULL, NULL,
      jsonb_build_object('avg_ms', rec.avg_ms, 'p95_ms', rec.p95_ms, 'sample_count', rec.sample_count)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('api_latency_spikes_detected', v_count);
END;
$function$;

-- 2. Duplicate bookings — trips.passenger_id
CREATE OR REPLACE FUNCTION public.ops_detect_duplicate_bookings()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT passenger_id, pickup_address, dropoff_address, count(*) as cnt
    FROM public.trips
    WHERE created_at >= now() - interval '1 hour'
      AND status != 'cancelled'
      AND passenger_id IS NOT NULL
    GROUP BY passenger_id, pickup_address, dropoff_address
    HAVING count(*) > 1
    LIMIT 20
  LOOP
    PERFORM public.ops_upsert_alert(
      'dup_booking:' || rec.passenger_id::text,
      'duplication', 'warning', 'detection', 'backend',
      'Duplicate booking', rec.cnt || ' identical bookings from same customer.',
      NULL, NULL, NULL, NULL, 'passenger', rec.passenger_id::text,
      jsonb_build_object('passenger_id', rec.passenger_id, 'pickup_address', rec.pickup_address, 'count', rec.cnt)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('duplicate_bookings', v_count);
END;
$function$;

-- 3. Duplicate dispatches — ride_offers (trip_offers never existed in this schema)
CREATE OR REPLACE FUNCTION public.ops_detect_duplicate_dispatches()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; r record;
BEGIN
  FOR r IN
    SELECT o.trip_id, o.driver_id, count(*) as offer_count
    FROM public.ride_offers o
    WHERE o.created_at > now() - interval '2 hours'
      AND o.trip_id IS NOT NULL AND o.driver_id IS NOT NULL
    GROUP BY o.trip_id, o.driver_id
    HAVING count(*) > 1
    LIMIT 50
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.ops_alerts oa
      WHERE oa.fingerprint = 'dup_dispatch:' || r.trip_id::text || ':' || r.driver_id::text
        AND oa.status IN ('open', 'acknowledged')
    ) THEN
      PERFORM public.ops_upsert_alert(
        'dup_dispatch:' || r.trip_id::text || ':' || r.driver_id::text,
        'duplication', 'warning', 'system', 'backend',
        'Duplicate Dispatch Offer',
        'Same trip offered to same driver ' || r.offer_count || ' times',
        r.trip_id, r.driver_id, NULL, NULL, NULL, NULL,
        jsonb_build_object('offer_count', r.offer_count)
      );
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END;
$function$;

-- 4. Earning gaps — driver_wallet_ledger.related_trip_id / type; fare from trips
CREATE OR REPLACE FUNCTION public.ops_detect_earning_gaps()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT t.id as trip_id, t.driver_id
    FROM public.trips t
    WHERE t.status = 'completed'
      AND t.completed_at >= now() - interval '24 hours'
      -- Give completion → wallet posting a settling window; no false alarms on fresh trips.
      AND t.completed_at < now() - interval '15 minutes'
      AND coalesce(t.gross_fare_pence, 0) > 0
      AND t.driver_id IS NOT NULL
      AND coalesce(t.financial_outcome, '') <> 'CERTIFICATION_NON_PAYABLE'
      AND NOT EXISTS (
        SELECT 1 FROM public.driver_wallet_ledger dwl
        WHERE dwl.related_trip_id = t.id
          AND dwl.type IN ('TRIP_EARNING_NET', 'TRIP_EARNING_PENDING')
      )
    LIMIT 50
  LOOP
    PERFORM public.ops_upsert_alert(
      'earning_gap:' || rec.trip_id::text,
      'earning', 'critical', 'detection', 'backend',
      'Missing driver earning', 'Completed trip has no earning entry.',
      rec.trip_id, rec.driver_id, NULL, NULL, NULL, NULL,
      jsonb_build_object('trip_id', rec.trip_id, 'driver_id', rec.driver_id)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('earning_gaps', v_count);
END;
$function$;

-- 5. Fatal logs — NOT EXISTS must reference the row alias, not the loop variable
CREATE OR REPLACE FUNCTION public.ops_detect_fatal_logs()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; r record;
BEGIN
  FOR r IN
    SELECT l.id, l.source, l.app, l.message, l.error_code, l.trip_id, l.driver_id, l.created_at
    FROM public.ops_logs l
    WHERE l.level = 'fatal'
      AND l.created_at > now() - interval '30 minutes'
      AND l.is_synthetic = false
      AND NOT EXISTS (
        SELECT 1 FROM public.ops_alerts oa
        WHERE oa.fingerprint = 'fatal_log:' || l.source || ':' || COALESCE(l.error_code, 'none')
          AND oa.status IN ('open', 'acknowledged')
          AND oa.last_detected_at > now() - interval '30 minutes'
      )
    LIMIT 100
  LOOP
    PERFORM public.ops_upsert_alert(
      'fatal_log:' || r.source || ':' || COALESCE(r.error_code, 'none'),
      'logs', 'fatal', 'system', r.app,
      'Fatal Error: ' || r.source,
      r.message,
      r.trip_id, r.driver_id, NULL, NULL,
      'ops_log', r.id::text,
      jsonb_build_object('error_code', r.error_code, 'log_id', r.id)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$function$;

-- 6. Payment gaps — trips payment columns (trip_finance has no payment_status)
CREATE OR REPLACE FUNCTION public.ops_detect_payment_gaps()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT t.id as trip_id, t.payment_status
    FROM public.trips t
    WHERE t.status = 'completed'
      AND t.completed_at >= now() - interval '24 hours'
      AND t.completed_at < now() - interval '15 minutes'
      AND coalesce(t.financial_model, 'PLATFORM_COLLECTED') = 'PLATFORM_COLLECTED'
      AND coalesce(t.financial_outcome, '') <> 'CERTIFICATION_NON_PAYABLE'
      AND coalesce(t.gross_fare_pence, 0) > 0
      AND (
        lower(coalesce(t.payment_status, '')) ~ '(failed|declined|recovery_required)'
        OR (
          t.provider_order_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.payment_sessions ps WHERE ps.trip_id = t.id)
        )
      )
    LIMIT 50
  LOOP
    PERFORM public.ops_upsert_alert(
      'payment_gap:' || rec.trip_id::text,
      'payment', 'critical', 'detection', 'backend',
      'Payment gap for completed trip', 'Trip ' || rec.trip_id || ' completed but no successful payment.',
      rec.trip_id, NULL, NULL, NULL, NULL, NULL,
      jsonb_build_object('trip_id', rec.trip_id, 'payment_status', rec.payment_status)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('payment_gaps', v_count);
END;
$function$;

-- 7. Payout failures — payout_batches.total_drivers
CREATE OR REPLACE FUNCTION public.ops_detect_payout_failures()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT id, total_amount_pence, total_drivers, failure_code
    FROM public.payout_batches
    WHERE status = 'failed' AND updated_at >= now() - interval '24 hours'
    LIMIT 20
  LOOP
    PERFORM public.ops_upsert_alert(
      'payout_fail:' || rec.id::text,
      'payout', 'critical', 'detection', 'backend',
      'Payout batch failed', 'Batch failed for ' || coalesce(rec.total_drivers, 0) || ' drivers.',
      NULL, NULL, NULL, rec.id, NULL, NULL,
      jsonb_build_object('batch_id', rec.id, 'failure_code', rec.failure_code, 'total_amount_pence', rec.total_amount_pence)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('payout_failures', v_count);
END;
$function$;

-- 8. Duplicate payouts — payout_items has no period_start; a duplicate is more
--    than one payout item for the same driver inside the same payout batch.
CREATE OR REPLACE FUNCTION public.ops_detect_duplicate_payouts()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT pi.driver_id, pi.batch_id, count(*) as item_count
    FROM public.payout_items pi
    WHERE pi.created_at >= now() - interval '7 days'
      AND pi.batch_id IS NOT NULL
      AND pi.driver_id IS NOT NULL
    GROUP BY pi.driver_id, pi.batch_id
    HAVING count(*) > 1
    LIMIT 20
  LOOP
    PERFORM public.ops_upsert_alert(
      'dup_payout:' || rec.driver_id::text || ':' || rec.batch_id::text,
      'duplication', 'critical', 'detection', 'backend',
      'Duplicate Payout Detected',
      'Driver ' || rec.driver_id || ' has ' || rec.item_count || ' payout items in batch ' || rec.batch_id,
      NULL, rec.driver_id, NULL, rec.batch_id, NULL, NULL,
      jsonb_build_object('driver_id', rec.driver_id, 'batch_id', rec.batch_id, 'item_count', rec.item_count)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('duplicate_payouts', v_count);
END;
$function$;

REVOKE ALL ON FUNCTION public.ops_detect_duplicate_payouts() FROM PUBLIC, anon, authenticated;

-- 9–13. LATENT 8-arg ops_upsert_alert callers (fail only when a row matches —
--    stuck_dispatch, corporate_booking_issues, money_screen_delays, slow_screens,
--    version_issues). Same signature drift; bodies otherwise unchanged.

CREATE OR REPLACE FUNCTION public.ops_detect_corporate_booking_issues()

RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  -- Detect failed corporate invoices
  FOR rec IN
    SELECT ci.id, ci.corporate_account_id, ci.status, ca.company_name
    FROM corporate_invoices ci
    JOIN corporate_accounts ca ON ca.id = ci.corporate_account_id
    WHERE ci.status = 'overdue' AND ci.updated_at >= now() - interval '24 hours'
    LIMIT 20
  LOOP
    PERFORM ops_upsert_alert('corporate_overdue:' || rec.id, 'corporate_booking', 'warning', 'detection', 'backend',
      'Overdue corporate invoice: ' || coalesce(rec.company_name, 'Unknown'),
      'Invoice ' || rec.id || ' for ' || coalesce(rec.company_name, 'Unknown') || ' is overdue.',
      NULL, NULL, NULL, NULL, 'corporate_invoice', rec.id::text,
      jsonb_build_object('invoice_id', rec.id, 'company', rec.company_name));
    v_count := v_count + 1;
  END LOOP;
  -- Detect suspended corporate accounts
  FOR rec IN
    SELECT id, company_name FROM corporate_accounts
    WHERE status = 'suspended' AND updated_at >= now() - interval '24 hours'
    LIMIT 10
  LOOP
    PERFORM ops_upsert_alert('corporate_suspended:' || rec.id, 'corporate_booking', 'critical', 'detection', 'backend',
      'Corporate account suspended: ' || coalesce(rec.company_name, 'Unknown'),
      'Account ' || coalesce(rec.company_name, 'Unknown') || ' has been suspended.',
      NULL, NULL, NULL, NULL, 'corporate_account', rec.id::text,
      jsonb_build_object('account_id', rec.id, 'company', rec.company_name));
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('corporate_booking_issues', v_count);
EXCEPTION WHEN undefined_table THEN RETURN jsonb_build_object('corporate_booking_issues', 0, 'note', 'table not found');
END; $function$;
REVOKE ALL ON FUNCTION public.ops_detect_corporate_booking_issues() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.ops_detect_money_screen_delays()

RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT e.app_name, e.screen_name, round(avg(e.metric_value)) as avg_ms,
      count(*) as sample_count,
      round(percentile_cont(0.95) WITHIN GROUP (ORDER BY e.metric_value)) as p95_ms,
      round(max(e.metric_value)) as max_ms
    FROM app_performance_events e
    WHERE e.created_at >= now() - interval '1 hour'
      AND e.is_synthetic = false
      AND e.screen_name IN ('PaymentScreen','PayoutScreen','EarningsScreen','CommissionScreen','WalletScreen','CheckoutPage','BookingPayment','DriverSettlement','InvoiceScreen')
      AND e.metric_name IN ('screen_load_time','api_latency','transaction_time')
    GROUP BY e.app_name, e.screen_name
    HAVING avg(e.metric_value) > 3000
  LOOP
    PERFORM ops_upsert_alert(
      'money_delay_' || rec.app_name || '_' || lower(replace(rec.screen_name, ' ', '_')),
      CASE WHEN rec.app_name = 'customer_app' THEN 'payment' WHEN rec.app_name = 'driver_app' THEN 'earning' ELSE 'payment' END,
      CASE WHEN rec.p95_ms > 8000 THEN 'critical' WHEN rec.p95_ms > 5000 THEN 'warning' ELSE 'info' END,
      'detection', rec.app_name,
      'Money screen delay: ' || rec.screen_name || ' (' || rec.app_name || ')',
      'Avg load ' || rec.avg_ms || 'ms, P95 ' || rec.p95_ms || 'ms, Max ' || rec.max_ms || 'ms over ' || rec.sample_count || ' events',
      NULL, NULL, NULL, NULL, NULL, NULL,
      jsonb_build_object('avg_ms', rec.avg_ms, 'p95_ms', rec.p95_ms, 'max_ms', rec.max_ms, 'sample_count', rec.sample_count)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('money_delays_detected', v_count);
END;
$function$;
REVOKE ALL ON FUNCTION public.ops_detect_money_screen_delays() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.ops_detect_slow_screens()

RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT e.app_name, e.screen_name, e.metric_name,
      round(avg(e.metric_value)) as avg_value, count(*) as sample_count,
      max(e.metric_value) as max_value, t.warning_threshold, t.critical_threshold,
      CASE WHEN avg(e.metric_value) >= t.critical_threshold THEN 'critical'
           WHEN avg(e.metric_value) >= t.warning_threshold THEN 'warning' END as severity_level
    FROM app_performance_events e
    JOIN app_performance_thresholds t
      ON t.app_name = e.app_name AND t.metric_name = e.metric_name
      AND (t.screen_name IS NULL OR t.screen_name = e.screen_name) AND t.is_active = true
    WHERE e.created_at >= now() - interval '1 hour'
      AND e.is_synthetic = false
    GROUP BY e.app_name, e.screen_name, e.metric_name, t.warning_threshold, t.critical_threshold
    HAVING avg(e.metric_value) >= t.warning_threshold
  LOOP
    PERFORM ops_upsert_alert(
      'slow_screen_' || rec.app_name || '_' || lower(replace(rec.screen_name, ' ', '_')) || '_' || rec.metric_name,
      CASE WHEN rec.app_name = 'customer_app' THEN 'customer_app'
           WHEN rec.app_name = 'driver_app' THEN 'driver_app' ELSE 'backend' END,
      rec.severity_level, 'detection', rec.app_name,
      'Slow ' || rec.screen_name || ' (' || rec.app_name || ')',
      rec.metric_name || ' avg ' || rec.avg_value || 'ms (threshold: ' || rec.warning_threshold || 'ms) over ' || rec.sample_count || ' events in last hour. Max: ' || rec.max_value || 'ms',
      NULL, NULL, NULL, NULL, NULL, NULL,
      jsonb_build_object('avg_ms', rec.avg_value, 'max_ms', rec.max_value, 'sample_count', rec.sample_count, 'threshold_warning', rec.warning_threshold, 'threshold_critical', rec.critical_threshold)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('slow_screens_detected', v_count);
END;
$function$;
REVOKE ALL ON FUNCTION public.ops_detect_slow_screens() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.ops_detect_stuck_dispatch()

RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    SELECT id, status, extract(epoch FROM (now() - created_at))/60 as mins
    FROM trips WHERE status IN ('searching','dispatching') AND created_at <= now() - interval '15 minutes' LIMIT 20
  LOOP
    PERFORM ops_upsert_alert('stuck_dispatch:' || rec.id, 'dispatch', 'warning', 'detection', 'backend',
      'Trip stuck in dispatch', 'Trip in ' || rec.status || ' for ' || round(rec.mins::numeric) || ' min.',
      rec.id, NULL, NULL, NULL, NULL, NULL,
      jsonb_build_object('trip_id', rec.id, 'minutes', round(rec.mins::numeric)));
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('stuck_dispatch', v_count);
EXCEPTION WHEN undefined_table THEN RETURN jsonb_build_object('stuck_dispatch', 0, 'note', 'table not found');
END; $function$;
REVOKE ALL ON FUNCTION public.ops_detect_stuck_dispatch() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.ops_detect_version_issues()

RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE v_count int := 0; rec record;
BEGIN
  FOR rec IN
    WITH version_stats AS (
      SELECT app_name, app_version, round(avg(metric_value)) as avg_ms, count(*) as sample_count
      FROM app_performance_events
      WHERE created_at >= now() - interval '6 hours'
        AND metric_name = 'screen_load_time' AND app_version IS NOT NULL
        AND is_synthetic = false
      GROUP BY app_name, app_version HAVING count(*) >= 5
    ),
    app_baseline AS (
      SELECT app_name, round(avg(avg_ms)) as baseline_ms FROM version_stats GROUP BY app_name
    )
    SELECT vs.app_name, vs.app_version, vs.avg_ms, vs.sample_count, ab.baseline_ms,
      round(((vs.avg_ms - ab.baseline_ms) / NULLIF(ab.baseline_ms, 0)) * 100) as pct_slower
    FROM version_stats vs JOIN app_baseline ab ON ab.app_name = vs.app_name
    WHERE vs.avg_ms > ab.baseline_ms * 1.5 AND vs.avg_ms > 3000
  LOOP
    PERFORM ops_upsert_alert(
      'version_perf_' || rec.app_name || '_' || replace(rec.app_version, '.', '_'),
      CASE WHEN rec.app_name IN ('customer_app','driver_app') THEN rec.app_name ELSE 'backend' END,
      CASE WHEN rec.pct_slower > 100 THEN 'critical' ELSE 'warning' END,
      'detection', rec.app_name,
      'Version ' || rec.app_version || ' is ' || rec.pct_slower || '% slower (' || rec.app_name || ')',
      'Avg screen load ' || rec.avg_ms || 'ms vs baseline ' || rec.baseline_ms || 'ms over ' || rec.sample_count || ' events',
      NULL, NULL, NULL, NULL, NULL, NULL,
      jsonb_build_object('app_version', rec.app_version, 'avg_ms', rec.avg_ms, 'baseline_ms', rec.baseline_ms, 'pct_slower', rec.pct_slower, 'sample_count', rec.sample_count)
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN jsonb_build_object('version_issues_detected', v_count);
END;
$function$;
REVOKE ALL ON FUNCTION public.ops_detect_version_issues() FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.ops_detect_api_latency_spikes() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_detect_duplicate_bookings() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_detect_duplicate_dispatches() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_detect_earning_gaps() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_detect_fatal_logs() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_detect_payment_gaps() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_detect_payout_failures() FROM PUBLIC, anon, authenticated;
