-- Stage 7 follow-up (2026-12-07): the first bounded nightly run of the corrected
-- ops_cleanup_old_data (20270310174000) at 03:00 UTC failed at its LAST step:
--   ERROR: update or delete on table "ops_alerts" violates foreign key constraint
--          "ops_events_alert_id_fkey" on table "ops_events"
-- The ops_alerts / ops_alert_summaries deletes were carried over unchanged from
-- the original function; the FK (no ON DELETE action) was never reached before
-- because the function always failed earlier on the non-existent
-- ops_logs.category column. Because the function was one transaction, the
-- 200 000 app_performance_events + 200 000 ops_logs batch deletes (36 s of
-- work) rolled back too (n_live_tup unchanged, 0 rows purged).
--
-- Corrections (approved 2026-12-07 05:56 UTC):
--   1. Evidence-preserving alert purge: only resolved alerts > 30 d that are NOT
--      referenced by any ops_events row are deleted (263 of 921 at 05:45 UTC);
--      referenced alerts (658) and ALL ops_events are retained and the retained
--      count is reported. No ops_events are deleted.
--   2. Section isolation: each table is purged inside its own BEGIN … EXCEPTION
--      block (a subtransaction), so a failure in one section is recorded in the
--      result (`errors`) and never rolls back the purges already done for the
--      other sections.
--   3. Shared-CPU workload limit: 10 000-row batches with a 50 000-row ceiling
--      per table per run (was 20 000 / 200 000 — the 200k+200k run held the
--      transaction for 36 s). Expected run time is a few seconds; the backlog
--      (≈309k ops_logs, ≈241k perf events) drains over ~7 nightly runs.
--   4. The result jsonb is written to ops_logs (source 'ops-cleanup', level
--      'info') so the actual committed counts of every scheduled run are
--      auditable — cron.job_run_details only stores "1 row".
--
-- Predicates (retention requirements) are unchanged from 20270310174000:
--   • ops_logs: > 7 d, non-synthetic, level NOT IN (error, critical, warn),
--     source not matching payment|financ|revolut|hold|capture|payout|withdraw|
--     invoice|tip|dispatch|audit|security|auth|regulat|complian|document,
--     message not containing payment/hold/dispatch/invariant
--   • app_performance_events: > 14 d, non-synthetic, not error/timeout/failed,
--     metric_name not matching error/fail/payment/hold/dispatch
--   • ops_alert_summaries: > 30 d
--   • ops_alerts: resolved > 30 d AND unreferenced by ops_events / ops_workflow_events (new guard)
--
-- Rollback: supabase/migrations/rollback/rollback_20270310176000_ops_cleanup_old_data_keep_referenced_alerts.sql
-- (restores the 20270310174000 body).

BEGIN;

CREATE OR REPLACE FUNCTION public.ops_cleanup_old_data()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  c_batch constant int := 10000;
  c_cap   constant int := 50000;
  perf_deleted int := 0;
  logs_deleted int := 0;
  summaries_deleted int := 0;
  resolved_deleted int := 0;
  resolved_retained int := 0;
  v_n int;
  v_errors jsonb := '[]'::jsonb;
  v_result jsonb;
  v_started timestamptz := clock_timestamp();
BEGIN
  -- app_performance_events: predicate unchanged, batched + capped, isolated.
  BEGIN
    LOOP
      DELETE FROM public.app_performance_events e
      WHERE e.ctid IN (
        SELECT ctid FROM public.app_performance_events
        WHERE created_at < now() - interval '14 days'
          AND is_synthetic = false
          AND COALESCE(metadata->>'performance_status', '') NOT IN ('error', 'timeout', 'failed')
          AND metric_name NOT ILIKE '%error%'
          AND metric_name NOT ILIKE '%fail%'
          AND metric_name NOT ILIKE '%payment%'
          AND metric_name NOT ILIKE '%hold%'
          AND metric_name NOT ILIKE '%dispatch%'
        LIMIT c_batch
      );
      GET DIAGNOSTICS v_n = ROW_COUNT;
      perf_deleted := perf_deleted + v_n;
      EXIT WHEN v_n < c_batch OR perf_deleted >= c_cap;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    v_errors := v_errors || jsonb_build_object('section', 'app_performance_events', 'error', SQLERRM);
  END;

  -- ops_logs: `category` never existed — protect by `source` instead.
  BEGIN
    LOOP
      DELETE FROM public.ops_logs l
      WHERE l.ctid IN (
        SELECT ctid FROM public.ops_logs
        WHERE created_at < now() - interval '7 days'
          AND is_synthetic = false
          AND level NOT IN ('error', 'critical', 'warn')
          AND COALESCE(source, '') !~* '(payment|financ|revolut|hold|capture|payout|withdraw|invoice|tip|dispatch|audit|security|auth|regulat|complian|document)'
          AND message NOT ILIKE '%payment%'
          AND message NOT ILIKE '%hold%'
          AND message NOT ILIKE '%dispatch%'
          AND message NOT ILIKE '%invariant%'
        LIMIT c_batch
      );
      GET DIAGNOSTICS v_n = ROW_COUNT;
      logs_deleted := logs_deleted + v_n;
      EXIT WHEN v_n < c_batch OR logs_deleted >= c_cap;
    END LOOP;
  EXCEPTION WHEN OTHERS THEN
    v_errors := v_errors || jsonb_build_object('section', 'ops_logs', 'error', SQLERRM);
  END;

  BEGIN
    DELETE FROM public.ops_alert_summaries
    WHERE created_at < now() - interval '30 days';
    GET DIAGNOSTICS summaries_deleted = ROW_COUNT;
  EXCEPTION WHEN OTHERS THEN
    v_errors := v_errors || jsonb_build_object('section', 'ops_alert_summaries', 'error', SQLERRM);
  END;

  -- ops_events.alert_id → ops_alerts(id) has no ON DELETE action, so a resolved
  -- alert that is still referenced by an ops_events row (operational evidence)
  -- must be kept. ops_workflow_events.alert_id is ON DELETE SET NULL — the row
  -- would survive but lose its alert linkage, so those alerts are kept too.
  -- (ops_alert_summaries / ops_ai_summaries are ON DELETE CASCADE derived
  -- content and follow the alert.) Only unreferenced resolved alerts are purged.
  BEGIN
    DELETE FROM public.ops_alerts a
    WHERE a.status = 'resolved'
      AND a.resolved_at < now() - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM public.ops_events e WHERE e.alert_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM public.ops_workflow_events w WHERE w.alert_id = a.id);
    GET DIAGNOSTICS resolved_deleted = ROW_COUNT;

    SELECT count(*) INTO resolved_retained
    FROM public.ops_alerts a
    WHERE a.status = 'resolved'
      AND a.resolved_at < now() - interval '30 days';
  EXCEPTION WHEN OTHERS THEN
    v_errors := v_errors || jsonb_build_object('section', 'ops_alerts', 'error', SQLERRM);
  END;

  v_result := jsonb_build_object(
    'perf_events_deleted', perf_deleted,
    'logs_deleted', logs_deleted,
    'summaries_deleted', summaries_deleted,
    'resolved_alerts_deleted', resolved_deleted,
    'resolved_alerts_retained_referenced', resolved_retained,
    'capped', (perf_deleted >= c_cap OR logs_deleted >= c_cap),
    'batch_rows', c_batch,
    'cap_rows_per_table', c_cap,
    'errors', v_errors,
    'duration_ms', round(extract(epoch from clock_timestamp() - v_started) * 1000),
    'run_at', now()
  );

  -- Auditable record of the committed counts (job_run_details only stores "1 row").
  BEGIN
    INSERT INTO public.ops_logs (level, source, app, message, metadata)
    VALUES (
      CASE WHEN jsonb_array_length(v_errors) > 0 THEN 'warn' ELSE 'info' END,
      'ops-cleanup',
      'admin',
      'ops_cleanup_old_data run',
      v_result
    );
  EXCEPTION WHEN OTHERS THEN
    NULL; -- never fail the cleanup because the audit row could not be written
  END;

  RETURN v_result;
END;
$function$;

COMMIT;
