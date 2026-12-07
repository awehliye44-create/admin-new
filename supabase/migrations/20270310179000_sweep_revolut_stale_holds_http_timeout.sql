-- PREPARED — NOT APPLIED (awaiting approval; guarded per-file procedure only)
--
-- Defect (verified read-only 2026-12-07 00:30–06:25 UTC): exactly one pg_net
-- request per 5-minute slot fails with
--   "Timeout of 5000 ms reached … DNS time: 5000.x ms, TCP/SSL handshake 0 ms"
-- (72/72 slots in 6 h). The only */5 job issuing net.http_post WITHOUT an
-- explicit timeout is cron job 62 `sweep-revolut-stale-holds-every-5min` →
-- public.sweep_revolut_stale_holds(): pg_net falls back to its 5 000 ms default
-- while DNS for the Supabase host routinely exceeds 5 s at the :00/:05 burst
-- (jobs 5 / 71 / 100 fire at the same instant with 25–55 s timeouts and
-- succeed). Net effect: the Edge fallback reconciler `sweep-revolut-stale-holds`
-- has NOT been reached by cron in the observed window.
--
-- Correction: pass timeout_milliseconds := 25000 (same budget as the sibling
-- ops / document-cleanup jobs). No change to auth, URL, body, schedule or to
-- the Edge function itself. Nothing financial is executed by this migration;
-- it only lets the existing bounded sweep (dry_run-capable, batch-bounded)
-- actually run on its schedule.

CREATE OR REPLACE FUNCTION public.sweep_revolut_stale_holds()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_url text := coalesce(
    nullif(trim(current_setting('app.settings.edge_sweep_revolut_stale_holds_url', true)), ''),
    'https://thazislrdkjpvvghtvzo.supabase.co/functions/v1/sweep-revolut-stale-holds'
  );
  v_token text := public.cron_edge_auth_token();
  v_cron_secret text := coalesce(
    nullif(trim(current_setting('app.settings.cron_secret', true)), ''),
    nullif(trim(current_setting('app.settings.onecab_internal_finalize_secret', true)), '')
  );
BEGIN
  IF v_url IS NULL OR length(trim(v_url)) < 20 OR v_token IS NULL OR length(trim(v_token)) < 20 THEN
    RAISE LOG '[sweep-revolut-stale-holds] sweep aborted reason=bad_url_or_token';
    RETURN;
  END IF;

  BEGIN
    PERFORM net.http_post(
      url := v_url,
      headers := jsonb_strip_nulls(jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || v_token,
        'apikey', v_token,
        'x-onecab-cron-secret', CASE
          WHEN v_cron_secret IS NOT NULL AND length(trim(v_cron_secret)) >= 20 THEN v_cron_secret
          ELSE NULL
        END
      )),
      body := jsonb_strip_nulls(jsonb_build_object(
        'source', 'pg_cron',
        'sweep_at', now()::text,
        'cron_secret', CASE
          WHEN v_cron_secret IS NOT NULL AND length(trim(v_cron_secret)) >= 20 THEN v_cron_secret
          ELSE NULL
        END
      )),
      -- pg_net default is 5 000 ms; DNS at the :00/:05 cron burst regularly
      -- exceeds that. Same budget as ops-run-detections / document cleanup.
      timeout_milliseconds := 25000
    );
    RAISE LOG '[sweep-revolut-stale-holds] edge_invoke_enqueued url=%', v_url;
  EXCEPTION WHEN OTHERS THEN
    RAISE LOG '[sweep-revolut-stale-holds] edge_invoke_failed url=% sqlerrm=%', v_url, SQLERRM;
  END;
END;
$function$;

REVOKE ALL ON FUNCTION public.sweep_revolut_stale_holds() FROM PUBLIC, anon, authenticated;
