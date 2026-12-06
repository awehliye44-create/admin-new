-- Rollback for 20270310175000_cron_internal_auth_ops_detections_invoice_sweep.sql
-- Restores the exact production commands captured 2026-12-06 (anon-key bearer
-- and vault project_url lookup — i.e. both jobs fail again).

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
    PERFORM cron.alter_job(v_job, command := $orig$
  SELECT net.http_post(
    url := 'https://thazislrdkjpvvghtvzo.supabase.co/functions/v1/ops-run-detections',
    headers := '{"Content-Type": "application/json", "Authorization": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRoYXppc2xyZGtqcHZ2Z2h0dnpvIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njc4NzA1MjIsImV4cCI6MjA4MzQ0NjUyMn0.pXaycIz1t7JXuItyqvjNNrFsZpsaXbB5bV1OWSQLbWM"}'::jsonb,
    body := concat('{"source":"cron","time":"', now(), '"}')::jsonb
  ) AS request_id;
  $orig$);
  END IF;

  SELECT jobid INTO v_job FROM cron.job WHERE jobname = 'sweep-pending-trip-invoices-every-5min' LIMIT 1;
  IF FOUND THEN
    PERFORM cron.alter_job(v_job, command := $orig$
      SELECT net.http_post(
        url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'project_url' LIMIT 1)
          || '/functions/v1/sweep-pending-trip-invoices',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || (
            SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key' LIMIT 1
          )
        ),
        body := '{"limit":40}'::jsonb
      );
      $orig$);
  END IF;

END $$;

COMMIT;
