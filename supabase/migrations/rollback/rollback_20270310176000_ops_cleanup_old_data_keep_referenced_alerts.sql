-- Rollback for 20270310176000_ops_cleanup_old_data_keep_referenced_alerts.sql
-- Restores the 20270310174000 body (resolved-alert delete without the
-- ops_events reference guard — nightly run fails again on the FK).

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

  DELETE FROM public.ops_alerts
  WHERE status = 'resolved'
    AND resolved_at < now() - interval '30 days';
  GET DIAGNOSTICS resolved_deleted = ROW_COUNT;

  RETURN jsonb_build_object(
    'perf_events_deleted', perf_deleted,
    'logs_deleted', logs_deleted,
    'summaries_deleted', summaries_deleted,
    'resolved_alerts_deleted', resolved_deleted,
    'capped', (perf_deleted >= c_cap OR logs_deleted >= c_cap),
    'run_at', now()
  );
END;
$function$;

COMMIT;
