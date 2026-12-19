-- Statement automation: backend-owned schedule, delivery retry markers, and a
-- single-runner lock. Does not regenerate, recalculate, or resend historical invoices.

ALTER TABLE public.statement_schedule_configs
  ADD COLUMN IF NOT EXISTS last_scheduler_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_delivery_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_delivery_status text,
  ADD COLUMN IF NOT EXISTS last_delivery_sent_count integer,
  ADD COLUMN IF NOT EXISTS last_delivery_failed_count integer,
  ADD COLUMN IF NOT EXISTS automation_health text,
  ADD COLUMN IF NOT EXISTS automation_error text,
  ADD COLUMN IF NOT EXISTS automation_activated_at timestamptz;

-- Activation starts now. Windows that passed before this instant are not recovered.
UPDATE public.statement_schedule_configs
SET automation_activated_at = COALESCE(automation_activated_at, now())
WHERE automation_activated_at IS NULL;

ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS invoice_email_claimed_at timestamptz;

ALTER TABLE public.statement_schedule_run_log
  ADD COLUMN IF NOT EXISTS sent_count integer,
  ADD COLUMN IF NOT EXISTS failed_count integer,
  ADD COLUMN IF NOT EXISTS delivery_status text;

ALTER TABLE public.statement_runs
  ADD COLUMN IF NOT EXISTS auto_delivery_requested boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.statement_runs.auto_delivery_requested IS
  'True only for automatic runs created after statement automation delivery was hardened. Historical runs stay false so missed emails are not bulk-sent.';

CREATE TABLE IF NOT EXISTS public.statement_automation_lock (
  lock_name text PRIMARY KEY,
  locked_until timestamptz NOT NULL,
  locked_by text NOT NULL
);

ALTER TABLE public.statement_automation_lock ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.try_claim_statement_automation(p_owner text, p_seconds integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_until timestamptz := v_now + make_interval(secs => GREATEST(30, COALESCE(p_seconds, 540)));
BEGIN
  INSERT INTO public.statement_automation_lock (lock_name, locked_until, locked_by)
  VALUES ('statement-automation', v_until, p_owner)
  ON CONFLICT (lock_name) DO UPDATE
    SET locked_until = EXCLUDED.locked_until,
        locked_by = EXCLUDED.locked_by
    WHERE public.statement_automation_lock.locked_until <= v_now
       OR public.statement_automation_lock.locked_by = p_owner;
  RETURN EXISTS (
    SELECT 1
    FROM public.statement_automation_lock
    WHERE lock_name = 'statement-automation'
      AND locked_by = p_owner
      AND locked_until > v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.release_statement_automation(p_owner text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.statement_automation_lock
  SET locked_until = clock_timestamp()
  WHERE lock_name = 'statement-automation'
    AND locked_by = p_owner;
END;
$$;

REVOKE ALL ON FUNCTION public.try_claim_statement_automation(text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_statement_automation(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_claim_statement_automation(text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_statement_automation(text) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_driver_invoice_email(p_invoice_id uuid, p_force boolean)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice public.invoices%ROWTYPE;
  v_updated integer;
BEGIN
  SELECT * INTO v_invoice FROM public.invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'missing';
  END IF;

  IF NOT COALESCE(p_force, false) AND COALESCE(v_invoice.invoice_email_sent, false) THEN
    RETURN 'already_accepted';
  END IF;

  IF NOT COALESCE(p_force, false) AND NULLIF(v_invoice.provider_message_id, '') IS NOT NULL THEN
    RETURN 'already_accepted';
  END IF;

  IF v_invoice.invoice_email_status = 'sending'
     AND v_invoice.invoice_email_claimed_at IS NOT NULL
     AND v_invoice.invoice_email_claimed_at > clock_timestamp() - interval '15 minutes' THEN
    RETURN 'in_flight';
  END IF;

  UPDATE public.invoices
  SET invoice_email_status = 'sending',
      invoice_email_claimed_at = clock_timestamp()
  WHERE id = p_invoice_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated = 0 THEN
    RETURN 'missing';
  END IF;
  RETURN 'claimed';
END;
$$;

REVOKE ALL ON FUNCTION public.claim_driver_invoice_email(uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_driver_invoice_email(uuid, boolean) TO service_role;

-- Keep the hourly scheduler, and authenticate with the shared cron token.
DO $$
DECLARE
  v_job_name TEXT := 'auto-generate-statements-hourly';
  v_jobid bigint;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE NOTICE 'pg_cron not installed - nothing to do';
    RETURN;
  END IF;

  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = v_job_name LIMIT 1;
  IF v_jobid IS NOT NULL THEN
    PERFORM cron.unschedule(v_jobid);
  END IF;

  PERFORM cron.schedule(
    v_job_name,
    '5 * * * *',
    $cron_cmd$
    SELECT net.http_post(
      url := 'https://thazislrdkjpvvghtvzo.supabase.co/functions/v1/auto-generate-statements',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || public.cron_edge_auth_token()
      ),
      body := '{"source":"pg_cron"}'::jsonb,
      timeout_milliseconds := 120000
    );
    $cron_cmd$
  );
END;
$$;
