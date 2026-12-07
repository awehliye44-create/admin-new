-- Stage 7 follow-up (2026-12-07): the first bounded nightly run of the corrected
-- ops_cleanup_old_data (20270310174000) at 03:00 UTC failed at its LAST step:
--   ERROR: update or delete on table "ops_alerts" violates foreign key constraint
--          "ops_events_alert_id_fkey" on table "ops_events"
-- The ops_alerts / ops_alert_summaries deletes were carried over unchanged from
-- the original function; the FK (no ON DELETE action) was never reached before
-- because the function always failed earlier on the non-existent
-- ops_logs.category column. Because the function is one transaction, the
-- 200 000 app_performance_events + 200 000 ops_logs batch deletes rolled back
-- too (n_live_tup unchanged, 0 rows purged).
--
-- Correction (evidence-preserving): purge only resolved alerts > 30 d that are
-- NOT referenced by any ops_events row (263 of 921 at 2026-12-07 05:45 UTC);
-- referenced alerts (658) are retained and reported. No ops_events are deleted.
-- Everything else (predicates, 20k batches, 200k/table cap) is unchanged.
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
  c_batch constant int := 20000;
  c_cap   constant int := 200000;
  perf_deleted int := 0;
  logs_deleted int := 0;
  summaries_deleted int;
  resolved_deleted int;
  resolved_retained int;
  v_n int;
BEGIN
  -- app_performance_events: predicate unchanged, batched + capped.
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

  -- ops_logs: `category` never existed — protect by `source` instead.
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

  DELETE FROM public.ops_alert_summaries
  WHERE created_at < now() - interval '30 days';
  GET DIAGNOSTICS summaries_deleted = ROW_COUNT;

  -- ops_events.alert_id → ops_alerts(id) has no ON DELETE action, so a resolved
  -- alert that is still referenced by an ops_events row (operational evidence)
  -- must be kept. Only unreferenced resolved alerts are purged; the referenced
  -- ones are counted in `resolved_alerts_retained_referenced`.
  DELETE FROM public.ops_alerts a
  WHERE a.status = 'resolved'
    AND a.resolved_at < now() - interval '30 days'
    AND NOT EXISTS (SELECT 1 FROM public.ops_events e WHERE e.alert_id = a.id);
  GET DIAGNOSTICS resolved_deleted = ROW_COUNT;

  SELECT count(*) INTO resolved_retained
  FROM public.ops_alerts a
  WHERE a.status = 'resolved'
    AND a.resolved_at < now() - interval '30 days';

  RETURN jsonb_build_object(
    'perf_events_deleted', perf_deleted,
    'logs_deleted', logs_deleted,
    'summaries_deleted', summaries_deleted,
    'resolved_alerts_deleted', resolved_deleted,
    'resolved_alerts_retained_referenced', resolved_retained,
    'capped', (perf_deleted >= c_cap OR logs_deleted >= c_cap),
    'run_at', now()
  );
END;
$function$;

COMMIT;
