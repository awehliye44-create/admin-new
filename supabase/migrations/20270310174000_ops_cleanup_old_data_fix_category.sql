-- Stage 4 cron defect #2 (2026-12-06): ops-cleanup-daily has failed on every
-- run since 2026-05-01 with `column "category" does not exist` — ops_logs never
-- had a category column (nor a metadata.category key: 0 of 17k rows in 7 d).
-- Nothing has been purged for 7 months: ops_logs 361k rows / 265 MB (319k are
-- >7 d info rows, 262k of them `restore-active-trip`), app_performance_events
-- 274k rows / 205 MB (241k > 14 d), 921 resolved ops_alerts > 30 d.
--
-- Retention requirements preserved (verified against the original intent):
--   • errors / warnings / critical are NEVER deleted (level filter unchanged)
--   • synthetic rows are never deleted (unchanged)
--   • the intended "category" protection is mapped onto `source` (the Edge
--     function / subsystem name): payment, finance, revolut, hold, capture,
--     payout, withdrawal, invoice, tip, dispatch, audit, security, auth,
--     regulatory, compliance, document sources are kept regardless of level
--   • message-based keep-list (payment / hold / dispatch / invariant) unchanged
--   • app_performance_events and ops_alert(_summaries) predicates unchanged
--
-- Bounded work: deletes run in 20k-row batches with a per-run ceiling
-- (default 200k rows per table) so the nightly 03:00 run cannot hold long row
-- locks or spike WAL on the shared-CPU instance; the backlog drains over the
-- first few nights. Returns the same jsonb shape as before plus `capped`.
--
-- Rollback: supabase/migrations/rollback/rollback_20270310174000_ops_cleanup_old_data_fix_category.sql
-- (restores the production body captured 2026-12-06 — i.e. the failing one).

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
