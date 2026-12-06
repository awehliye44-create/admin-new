-- Rollback for 20270310174000_ops_cleanup_old_data_fix_category.sql
-- Restores the production definition captured 2026-12-06 (references the
-- non-existent ops_logs.category column, i.e. the nightly job fails again).

BEGIN;

CREATE OR REPLACE FUNCTION public.ops_cleanup_old_data()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  perf_deleted int;
  logs_deleted int;
  summaries_deleted int;
  resolved_deleted int;
BEGIN
  DELETE FROM public.app_performance_events
  WHERE created_at < now() - interval '14 days'
    AND is_synthetic = false
    AND COALESCE(metadata->>'performance_status', '') NOT IN ('error', 'timeout', 'failed')
    AND metric_name NOT ILIKE '%error%'
    AND metric_name NOT ILIKE '%fail%'
    AND metric_name NOT ILIKE '%payment%'
    AND metric_name NOT ILIKE '%hold%'
    AND metric_name NOT ILIKE '%dispatch%';
  GET DIAGNOSTICS perf_deleted = ROW_COUNT;

  DELETE FROM public.ops_logs
  WHERE created_at < now() - interval '7 days'
    AND is_synthetic = false
    AND level NOT IN ('error', 'critical', 'warn')
    AND COALESCE(category, '') NOT IN (
      'payment', 'finance', 'security', 'dispatch', 'hold_release', 'audit', 'regulatory'
    )
    AND message NOT ILIKE '%payment%'
    AND message NOT ILIKE '%hold%'
    AND message NOT ILIKE '%dispatch%'
    AND message NOT ILIKE '%invariant%';
  GET DIAGNOSTICS logs_deleted = ROW_COUNT;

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
    'run_at', now()
  );
END;
$function$

;

COMMIT;
