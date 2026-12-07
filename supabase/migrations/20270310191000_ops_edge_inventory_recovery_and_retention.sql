-- Edge inventory monitoring: failure recovery + retention (follow-up to 20270310190000).
--
-- 1. Recovery: a successful scheduled ingest resolves the open collection / stale alerts immediately
--    (previously they waited for the generic 6 h ops_auto_resolve_stale_alerts sweep).
-- 2. Retention: scheduled snapshots are purged after 30 days. Publisher / retire / manual snapshots are
--    kept (they are evidence for ops_edge_publish_log rows). Fetch audit rows kept 90 days.
-- Detect-only. Nothing here deploys, deletes or modifies an Edge function.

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
  v_recovered integer := 0;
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

  -- Recovery: a successful ingest clears the collection alerts (config / failed fetch / stale).
  IF v_ingested > 0 THEN
    WITH recovered AS (
      UPDATE public.ops_alerts
      SET status = 'resolved', resolved_at = now(),
          metadata = coalesce(metadata, '{}'::jsonb)
            || jsonb_build_object('resolved_reason', 'edge_inventory_ingest_recovered', 'recovered_at', now())
      WHERE status IN ('open', 'acknowledged')
        AND (fingerprint = 'edge_inventory_stale' OR fingerprint LIKE 'edge_inventory_collection_failed:%')
      RETURNING id
    )
    SELECT count(*) INTO v_recovered FROM recovered;
  END IF;

  -- Retention: scheduled snapshots 30 days; fetch audit 90 days. Publisher / retire / manual snapshots kept.
  DELETE FROM public.ops_edge_function_inventory
  WHERE source = 'scheduled' AND snapshot_at < now() - interval '30 days';
  DELETE FROM public.ops_edge_inventory_fetch
  WHERE requested_at < now() - interval '90 days';

  RETURN jsonb_build_object('ingested', v_ingested, 'failed', v_failed, 'pending', v_pending,
                            'recovered_alerts', v_recovered, 'latest_snapshot_at', v_latest_at);
END;
$$;
REVOKE ALL ON FUNCTION public.ops_edge_inventory_ingest() FROM PUBLIC, anon, authenticated, service_role;
