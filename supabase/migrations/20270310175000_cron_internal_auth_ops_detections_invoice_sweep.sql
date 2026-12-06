-- Stage 4 cron defects #1 and #3 (2026-12-06). Both jobs are re-pointed at the
-- EXISTING secure internal mechanism — public.cron_edge_auth_token() (vault
-- `service_role_key`, the same token every other internal sweep uses). No
-- endpoint security is weakened: both Edge functions keep requiring the
-- service-role bearer (assertServiceRole / assertCronOrServiceRoleAuth).
--
-- #3 ops-run-detections-every-5min (jobid 5, created 2026-03-31): the command
--    hard-codes the ANON key as Bearer → Edge `assertServiceRole` answers 403
--    "Forbidden: internal endpoint" on every run (12/h). Detections have not
--    executed since the endpoint was hardened (2026-05-29).
--
-- #1 sweep-pending-trip-invoices-every-5min (jobid 71): the command reads
--    vault secret `project_url`, which does not exist → http_request_queue.url
--    NOT NULL violation on every run since 2026-08-06 (35k failures). The repo
--    migration 20270302091000 already defines the correct literal-URL command
--    but only altered the schedule of the pre-existing job.
--    Recovery safety (verified before enabling):
--      • the sweep only invokes trip-invoice-process `generate_only` — it never
--        emails (send-trip-receipt owns email) and never captures money
--      • ensureTripInvoicePdf is idempotent (early return when
--        invoice_pdf_path + invoice_generated_at exist; regenerate only on the
--        explicit `regenerate` action) → no duplicate documents
--      • payment gate blocks any trip whose payment is not confirmed
--      • backlog 2026-12-06: 123 completed trips (oldest 2026-07-16), 22 with
--        a PDF already; limit 40 per 5-min run → backlog drains in ≤ 20 min
--
-- Idempotent: looks jobs up by name; no-op if a job is absent.
-- Rollback: supabase/migrations/rollback/rollback_20270310175000_cron_internal_auth_ops_detections_invoice_sweep.sql

BEGIN;

DO $$
DECLARE
  v_job bigint;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron not installed - nothing to do';
    RETURN;
  END IF;

  SELECT jobid INTO v_job FROM cron.job WHERE jobname = 'ops-run-detections-every-5min' LIMIT 1;
  IF FOUND THEN
    PERFORM cron.alter_job(v_job, command := $cmd$
      SELECT net.http_post(
        url := 'https://thazislrdkjpvvghtvzo.supabase.co/functions/v1/ops-run-detections',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || public.cron_edge_auth_token()
        ),
        body := jsonb_build_object('source', 'cron', 'time', now()::text),
        timeout_milliseconds := 25000
      ) AS request_id;
    $cmd$);
  END IF;

  SELECT jobid INTO v_job FROM cron.job WHERE jobname = 'sweep-pending-trip-invoices-every-5min' LIMIT 1;
  IF FOUND THEN
    PERFORM cron.alter_job(v_job, command := $cmd$
      SELECT net.http_post(
        url := 'https://thazislrdkjpvvghtvzo.supabase.co/functions/v1/sweep-pending-trip-invoices',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || public.cron_edge_auth_token()
        ),
        body := '{"limit":40}'::jsonb,
        timeout_milliseconds := 55000
      );
    $cmd$);
  END IF;
END $$;

COMMIT;
