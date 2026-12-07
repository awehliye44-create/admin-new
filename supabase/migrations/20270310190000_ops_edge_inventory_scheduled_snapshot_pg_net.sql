-- Scheduled Edge-function inventory snapshot, in-database (pg_net + Vault + pg_cron).
--
-- Replaces .github/workflows/edge-inventory-detection.yml, which would have needed a Supabase token with
-- Database Read+Write in GitHub Actions (no read-only scope can INSERT the snapshot through the Management API).
-- Here the only external credential is a *scoped* Supabase personal access token with
--   Project: thazislrdkjpvvghtvzo only · Edge Functions: Read only · no other resources · expiry ≤ 1 year
-- stored in Vault as `edge_inventory_readonly_token`. It can list functions; it cannot deploy, delete, change
-- settings or run SQL. The database inserts its own snapshot rows.
--
-- Flow (every 6 h, 17 min past):  ops_edge_inventory_request()  → net.http_get GET /v1/projects/<ref>/functions
--        +3 min and +6 min:        ops_edge_inventory_ingest()   → parse net._http_response, INSERT snapshot rows
--                                                                  (source 'scheduled'); failures raise an ops alert
-- Detection itself (ops_detect_edge_bulk_deploy) already runs every 5 min inside ops_run_all_detections.
-- Detect and alert only: nothing here deploys, deletes, rolls back or modifies a function.

CREATE TABLE IF NOT EXISTS public.ops_edge_inventory_fetch (
  id              bigserial PRIMARY KEY,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  request_id      bigint,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ingested', 'failed')),
  http_status     integer,
  error           text,
  snapshot_id     uuid,
  functions       integer,
  processed_at    timestamptz
);
COMMENT ON TABLE public.ops_edge_inventory_fetch IS
  'Audit of scheduled Edge inventory fetches (pg_net). Detect-only; never deploys. No client access.';
ALTER TABLE public.ops_edge_inventory_fetch ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ops_edge_inventory_fetch FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE public.ops_edge_inventory_fetch_id_seq FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.ops_edge_inventory_fetch TO service_role;  -- audit read for Admin ops tooling only
CREATE INDEX IF NOT EXISTS ops_edge_inventory_fetch_pending_idx
  ON public.ops_edge_inventory_fetch (requested_at) WHERE status = 'pending';

-- Token lookup: exactly one Vault secret, never returned to callers other than the request function.
CREATE OR REPLACE FUNCTION public.ops_edge_inventory_token()
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'vault'
AS $$
DECLARE
  v_count integer;
  v_token text;
BEGIN
  SELECT count(*)::integer INTO v_count FROM vault.decrypted_secrets ds WHERE ds.name = 'edge_inventory_readonly_token';
  IF v_count = 0 THEN
    RAISE EXCEPTION 'EDGE_INVENTORY_READONLY_TOKEN_NOT_CONFIGURED' USING ERRCODE = 'P0001';
  ELSIF v_count > 1 THEN
    RAISE EXCEPTION 'EDGE_INVENTORY_READONLY_TOKEN_DUPLICATE' USING ERRCODE = 'P0001';
  END IF;
  SELECT nullif(btrim(ds.decrypted_secret), '') INTO v_token
  FROM vault.decrypted_secrets ds WHERE ds.name = 'edge_inventory_readonly_token';
  IF v_token IS NULL OR length(v_token) < 20 THEN
    RAISE EXCEPTION 'EDGE_INVENTORY_READONLY_TOKEN_INVALID' USING ERRCODE = 'P0001';
  END IF;
  RETURN v_token;
END;
$$;
REVOKE ALL ON FUNCTION public.ops_edge_inventory_token() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ops_edge_inventory_request()
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  v_token text;
  v_req bigint;
  v_id bigint;
BEGIN
  BEGIN
    v_token := public.ops_edge_inventory_token();
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.ops_edge_inventory_fetch (status, error, processed_at)
    VALUES ('failed', 'token: ' || SQLERRM, now()) RETURNING id INTO v_id;
    PERFORM public.ops_upsert_alert(
      'edge_inventory_collection_failed:config', 'backend', 'critical', 'detection', 'backend',
      'Edge inventory collection not configured',
      'Scheduled Edge inventory snapshot cannot run: ' || SQLERRM
        || '. Store the scoped read-only token in Vault as edge_inventory_readonly_token.',
      NULL, NULL, NULL, NULL, 'ops_edge_inventory_fetch', v_id::text,
      jsonb_build_object('fetch_id', v_id, 'error', SQLERRM));
    RETURN NULL;
  END;

  SELECT net.http_get(
    url := 'https://api.supabase.com/v1/projects/thazislrdkjpvvghtvzo/functions',
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_token, 'Accept', 'application/json'),
    timeout_milliseconds := 20000
  ) INTO v_req;

  INSERT INTO public.ops_edge_inventory_fetch (request_id) VALUES (v_req) RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.ops_edge_inventory_request() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ops_edge_inventory_ingest()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  f record;
  r record;
  v_sid uuid;
  v_n integer;
  v_ingested integer := 0;
  v_failed integer := 0;
  v_pending integer := 0;
  v_latest_at timestamptz;
  v_err text;
BEGIN
  FOR f IN
    SELECT id, request_id, requested_at FROM public.ops_edge_inventory_fetch
    WHERE status = 'pending' ORDER BY requested_at
  LOOP
    SELECT status_code, content, error_msg, timed_out INTO r
    FROM net._http_response WHERE id = f.request_id;

    IF NOT FOUND THEN
      IF f.requested_at > now() - interval '10 minutes' THEN
        v_pending := v_pending + 1;
        CONTINUE;
      END IF;
      v_err := 'no_response';
    ELSIF r.timed_out OR r.error_msg IS NOT NULL THEN
      v_err := coalesce(r.error_msg, 'timed_out');
    ELSIF r.status_code <> 200 THEN
      v_err := 'http_' || r.status_code;
    ELSE
      v_err := NULL;
    END IF;

    IF v_err IS NULL THEN
      BEGIN
        v_sid := gen_random_uuid();
        INSERT INTO public.ops_edge_function_inventory
          (snapshot_id, source, slug, function_id, version, verify_jwt, ezbr_sha256, entrypoint_path,
           provider_updated_at, provider_created_at)
        SELECT v_sid, 'scheduled', e->>'slug', e->>'id', (e->>'version')::integer, (e->>'verify_jwt')::boolean,
               e->>'ezbr_sha256', e->>'entrypoint_path',
               to_timestamp((e->>'updated_at')::numeric / 1000.0), to_timestamp((e->>'created_at')::numeric / 1000.0)
        FROM jsonb_array_elements(r.content::jsonb) AS e;
        GET DIAGNOSTICS v_n = ROW_COUNT;
        IF v_n < 1 THEN
          RAISE EXCEPTION 'empty_inventory';
        END IF;
        UPDATE public.ops_edge_inventory_fetch
        SET status = 'ingested', http_status = r.status_code, snapshot_id = v_sid, functions = v_n, processed_at = now()
        WHERE id = f.id;
        v_ingested := v_ingested + 1;
        CONTINUE;
      EXCEPTION WHEN OTHERS THEN
        v_err := 'parse: ' || SQLERRM;
      END;
    END IF;

    UPDATE public.ops_edge_inventory_fetch
    SET status = 'failed', http_status = r.status_code, error = v_err, processed_at = now()
    WHERE id = f.id;
    v_failed := v_failed + 1;
    PERFORM public.ops_upsert_alert(
      'edge_inventory_collection_failed:' || to_char(f.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI'),
      'backend', 'critical', 'detection', 'backend',
      'Edge inventory collection failed',
      'Scheduled Edge inventory snapshot requested ' || to_char(f.requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"')
        || ' failed: ' || v_err || '. Deployment detection is running on a stale snapshot.',
      NULL, NULL, NULL, NULL, 'ops_edge_inventory_fetch', f.id::text,
      jsonb_build_object('fetch_id', f.id, 'request_id', f.request_id, 'http_status', r.status_code, 'error', v_err));
  END LOOP;

  -- Visible failure if no snapshot of any source has landed for > 7 h (one missed 6-hour cycle).
  SELECT max(snapshot_at) INTO v_latest_at FROM public.ops_edge_function_inventory;
  IF v_latest_at IS NULL OR v_latest_at < now() - interval '7 hours' THEN
    PERFORM public.ops_upsert_alert(
      'edge_inventory_stale', 'backend', 'critical', 'detection', 'backend',
      'Edge inventory snapshot stale',
      'Latest Edge inventory snapshot is ' || coalesce(to_char(v_latest_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"'), 'absent')
        || '; deployment detection cannot see new deployments.',
      NULL, NULL, NULL, NULL, 'ops_edge_function_inventory', NULL,
      jsonb_build_object('latest_snapshot_at', v_latest_at));
  END IF;

  RETURN jsonb_build_object('ingested', v_ingested, 'failed', v_failed, 'pending', v_pending,
                            'latest_snapshot_at', v_latest_at);
END;
$$;
REVOKE ALL ON FUNCTION public.ops_edge_inventory_ingest() FROM PUBLIC, anon, authenticated, service_role;

-- Schedules (minimal traffic: one GET per 6 h, two light ingest passes).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobid) FROM cron.job
      WHERE jobname IN ('edge-inventory-snapshot-request-6h', 'edge-inventory-snapshot-ingest-6h');
    PERFORM cron.schedule('edge-inventory-snapshot-request-6h', '17 */6 * * *',
      $cron$SELECT public.ops_edge_inventory_request();$cron$);
    PERFORM cron.schedule('edge-inventory-snapshot-ingest-6h', '20,23 */6 * * *',
      $cron$SELECT public.ops_edge_inventory_ingest();$cron$);
  END IF;
END $$;
