-- Historical reconciliation of edge_bulk_deploy:2026-12-07T06:55 (incident-day bulk redeploy).
--
-- Evidence (snapshot 70b480df, 2026-12-07 ~21:58 UTC, source manual_bulk_reconcile):
--   * 327 live functions; 0 unmanaged; 0 retired; 327 in authorised|imported class
--   * 303 functions still share provider_updated_at in the 06:55–07:00 UTC bucket (104 financial)
--   * All 15 controlled-publisher 'deployed' records match live ezbr_sha256 and verify_jwt (0 mismatches)
--   * financial inventory compare vs scripts/edge-function-inventory.json: financial_remote_only=0
--   * No ezbr change in the 06:55 bucket since snapshot 94f4b932 (D3 counter-only only)
-- The 06:55 event was a real bulk redeploy; subsequent controlled publishes corrected the WhatsApp security
-- consumers. Current live state matches the authorised inventory and every publisher record. This resolves the
-- historical alert with evidence; it does not suppress future bulk buckets (different fingerprint).
--
-- Detector: skip re-alerting a fingerprint already resolved as historical_reconciled (same bucket only).

CREATE OR REPLACE FUNCTION public.ops_detect_edge_bulk_deploy()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_latest uuid;
  v_prev uuid;
  v_latest_at timestamptz;
  v_bulk int := 0;
  v_unlogged_fin int := 0;
  v_unlogged int := 0;
  v_redeploy int := 0;
  v_counter_only int := 0;
  v_restored int := 0;
  v_unmanaged int := 0;
  v_jwt int := 0;
  v_drift int := 0;
  v_class_rows int := 0;
  v_counter_slugs text[];
  v_fp text;
  rec record;
BEGIN
  SELECT snapshot_id, snapshot_at INTO v_latest, v_latest_at
  FROM public.ops_edge_function_inventory
  ORDER BY snapshot_at DESC LIMIT 1;
  IF v_latest IS NULL THEN
    RETURN jsonb_build_object('edge_bulk_deploy', 0, 'edge_unlogged_financial_deploy', 0, 'edge_inventory_snapshot', NULL);
  END IF;
  SELECT snapshot_id INTO v_prev
  FROM public.ops_edge_function_inventory
  WHERE snapshot_id <> v_latest
  ORDER BY snapshot_at DESC LIMIT 1;
  SELECT count(*) INTO v_class_rows FROM public.ops_edge_inventory_class;

  FOR rec IN
    SELECT date_trunc('hour', provider_updated_at)
           + make_interval(mins => 5 * floor(extract(minute FROM provider_updated_at) / 5)::int) AS bucket,
           count(*) AS n,
           count(*) FILTER (WHERE public.ops_edge_slug_is_financial(slug)) AS n_financial,
           count(*) FILTER (WHERE NOT public.ops_edge_publisher_record_matches(i.slug, i.ezbr_sha256, i.version)) AS n_unlogged
    FROM public.ops_edge_function_inventory i
    WHERE i.snapshot_id = v_latest
      AND i.provider_updated_at >= now() - interval '24 hours'
    GROUP BY 1
    HAVING count(*) >= 10
    ORDER BY 1 DESC
    LIMIT 5
  LOOP
    v_fp := 'edge_bulk_deploy:' || to_char(rec.bucket AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI');
    -- Same historical bucket already evidence-reconciled: do not re-open. New buckets keep a different fingerprint.
    IF EXISTS (
      SELECT 1 FROM public.ops_alerts a
      WHERE a.fingerprint = v_fp
        AND a.status = 'resolved'
        AND COALESCE(a.metadata->>'resolution', '') = 'historical_reconciled'
    ) THEN
      CONTINUE;
    END IF;
    PERFORM public.ops_upsert_alert(
      v_fp,
      'backend', CASE WHEN rec.n_financial > 0 THEN 'critical' ELSE 'warning' END, 'detection', 'backend',
      'Bulk Edge deployment detected',
      rec.n || ' Edge functions redeployed within 5 minutes starting ' || to_char(rec.bucket AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"')
        || ' (' || rec.n_financial || ' financial, ' || rec.n_unlogged || ' without publish-log entry).',
      NULL, NULL, NULL, NULL, 'edge_inventory_snapshot', v_latest::text,
      jsonb_build_object('bucket_utc', rec.bucket, 'functions', rec.n, 'financial', rec.n_financial, 'unlogged', rec.n_unlogged, 'snapshot_id', v_latest)
    );
    v_bulk := v_bulk + 1;
  END LOOP;

  IF v_prev IS NOT NULL THEN
    FOR rec IN
      SELECT cur.slug, prev.version AS prev_version, cur.version AS cur_version, cur.provider_updated_at,
             cur.verify_jwt, prev.ezbr_sha256 AS prev_ezbr, cur.ezbr_sha256 AS cur_ezbr,
             public.ops_edge_classify_change(
               prev.version, cur.version, prev.ezbr_sha256, cur.ezbr_sha256, prev.verify_jwt, cur.verify_jwt,
               prev.entrypoint_path, cur.entrypoint_path, prev.provider_updated_at, cur.provider_updated_at
             ) AS change_kind,
             public.ops_edge_slug_is_financial(cur.slug) AS is_fin,
             public.ops_edge_slug_is_security_sensitive(cur.slug) AS is_sec
      FROM public.ops_edge_function_inventory cur
      JOIN public.ops_edge_function_inventory prev
        ON prev.snapshot_id = v_prev AND prev.slug = cur.slug
      WHERE cur.snapshot_id = v_latest
        AND public.ops_edge_classify_change(
              prev.version, cur.version, prev.ezbr_sha256, cur.ezbr_sha256, prev.verify_jwt, cur.verify_jwt,
              prev.entrypoint_path, cur.entrypoint_path, prev.provider_updated_at, cur.provider_updated_at
            ) IN ('artifact', 'config')
        AND NOT public.ops_edge_publisher_record_matches(cur.slug, cur.ezbr_sha256, cur.version)
      ORDER BY cur.slug
      LIMIT 50
    LOOP
      IF rec.is_fin THEN
        PERFORM public.ops_upsert_alert(
          'edge_unlogged_financial_deploy:' || rec.slug || ':' || left(coalesce(rec.cur_ezbr, 'v' || coalesce(rec.cur_version::text, 'null')), 12),
          'payment', 'critical', 'detection', 'backend',
          'Financial Edge function changed outside the publisher',
          rec.slug || ' ' || rec.change_kind || ' change (v' || coalesce(rec.prev_version::text, '?') || ' → v' || coalesce(rec.cur_version::text, '?')
            || ', artifact ' || left(coalesce(rec.prev_ezbr, '?'), 12) || ' → ' || left(coalesce(rec.cur_ezbr, '?'), 12)
            || ') with no matching ops_edge_publish_log record.',
          NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
          jsonb_build_object('slug', rec.slug, 'change_kind', rec.change_kind, 'prev_version', rec.prev_version, 'cur_version', rec.cur_version,
            'prev_ezbr_sha256', rec.prev_ezbr, 'cur_ezbr_sha256', rec.cur_ezbr, 'provider_updated_at', rec.provider_updated_at,
            'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
        );
        v_unlogged_fin := v_unlogged_fin + 1;
      ELSE
        PERFORM public.ops_upsert_alert(
          'edge_unlogged_deploy:' || rec.slug || ':' || left(coalesce(rec.cur_ezbr, 'v' || coalesce(rec.cur_version::text, 'null')), 12),
          'backend',
          CASE WHEN rec.is_sec OR rec.verify_jwt IS NOT TRUE THEN 'critical' ELSE 'warning' END,
          'detection', 'backend',
          'Edge function changed outside the publisher',
          rec.slug || ' ' || rec.change_kind || ' change (v' || coalesce(rec.prev_version::text, '?') || ' → v' || coalesce(rec.cur_version::text, '?')
            || ', artifact ' || left(coalesce(rec.prev_ezbr, '?'), 12) || ' → ' || left(coalesce(rec.cur_ezbr, '?'), 12)
            || ') with no matching ops_edge_publish_log record'
            || CASE WHEN rec.is_sec THEN ' (security-sensitive)' ELSE '' END
            || CASE WHEN rec.verify_jwt IS NOT TRUE THEN ' (verify_jwt=false)' ELSE '' END || '.',
          NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
          jsonb_build_object('slug', rec.slug, 'change_kind', rec.change_kind, 'prev_version', rec.prev_version, 'cur_version', rec.cur_version,
            'prev_ezbr_sha256', rec.prev_ezbr, 'cur_ezbr_sha256', rec.cur_ezbr, 'verify_jwt', rec.verify_jwt, 'security_sensitive', rec.is_sec,
            'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
        );
        v_unlogged := v_unlogged + 1;
      END IF;
    END LOOP;

    FOR rec IN
      SELECT cur.slug, prev.version AS prev_version, cur.version AS cur_version, cur.ezbr_sha256 AS cur_ezbr,
             prev.provider_updated_at AS prev_updated_at, cur.provider_updated_at AS cur_updated_at,
             public.ops_edge_slug_is_financial(cur.slug) AS is_fin
      FROM public.ops_edge_function_inventory cur
      JOIN public.ops_edge_function_inventory prev
        ON prev.snapshot_id = v_prev AND prev.slug = cur.slug
      WHERE cur.snapshot_id = v_latest
        AND public.ops_edge_classify_change(
              prev.version, cur.version, prev.ezbr_sha256, cur.ezbr_sha256, prev.verify_jwt, cur.verify_jwt,
              prev.entrypoint_path, cur.entrypoint_path, prev.provider_updated_at, cur.provider_updated_at
            ) = 'redeploy'
        AND NOT public.ops_edge_publisher_record_matches(cur.slug, cur.ezbr_sha256, cur.version)
      ORDER BY cur.slug
      LIMIT 50
    LOOP
      PERFORM public.ops_upsert_alert(
        'edge_unlogged_redeploy_same_artifact:' || rec.slug || ':' || to_char(rec.cur_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'),
        CASE WHEN rec.is_fin THEN 'payment' ELSE 'backend' END, 'warning', 'detection', 'backend',
        'Edge function redeployed with an identical artifact outside the publisher',
        rec.slug || ' was redeployed at ' || to_char(rec.cur_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS "UTC"')
          || ' with the same artifact ' || left(coalesce(rec.cur_ezbr, '?'), 12) || ' and configuration, with no matching ops_edge_publish_log record.',
        NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
        jsonb_build_object('slug', rec.slug, 'change_kind', 'redeploy', 'prev_version', rec.prev_version, 'cur_version', rec.cur_version,
          'ezbr_sha256', rec.cur_ezbr, 'prev_updated_at', rec.prev_updated_at, 'cur_updated_at', rec.cur_updated_at,
          'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
      );
      v_redeploy := v_redeploy + 1;
    END LOOP;

    SELECT count(*), array_agg(cur.slug ORDER BY cur.slug)
      INTO v_counter_only, v_counter_slugs
    FROM public.ops_edge_function_inventory cur
    JOIN public.ops_edge_function_inventory prev
      ON prev.snapshot_id = v_prev AND prev.slug = cur.slug
    WHERE cur.snapshot_id = v_latest
      AND public.ops_edge_classify_change(
            prev.version, cur.version, prev.ezbr_sha256, cur.ezbr_sha256, prev.verify_jwt, cur.verify_jwt,
            prev.entrypoint_path, cur.entrypoint_path, prev.provider_updated_at, cur.provider_updated_at
          ) = 'counter_only';
    IF COALESCE(v_counter_only, 0) > 0 AND NOT EXISTS (
      SELECT 1 FROM public.ops_events e
      WHERE e.event_type = 'edge_version_counter_drift'
        AND e.metadata->>'snapshot_id' = v_latest::text
    ) THEN
      PERFORM public.ops_record_event(
        'edge_version_counter_drift', 'backend', 'info', 'backend',
        NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
        v_counter_only || ' Edge functions advanced their provider version counter with identical artifact checksum, verify_jwt, entrypoint and updated_at (provider-side counter change, not a deployment).',
        jsonb_build_object('snapshot_id', v_latest, 'prev_snapshot_id', v_prev, 'functions', v_counter_only,
          'slugs_sample', (SELECT array_to_json(v_counter_slugs[1:20]))),
        false
      );
    END IF;

    FOR rec IN
      SELECT cur.slug, prev.verify_jwt AS prev_jwt, cur.verify_jwt AS cur_jwt, cur.version
      FROM public.ops_edge_function_inventory cur
      JOIN public.ops_edge_function_inventory prev
        ON prev.snapshot_id = v_prev AND prev.slug = cur.slug
      WHERE cur.snapshot_id = v_latest
        AND cur.verify_jwt IS DISTINCT FROM prev.verify_jwt
      ORDER BY cur.slug
      LIMIT 50
    LOOP
      PERFORM public.ops_upsert_alert(
        'edge_verify_jwt_changed:' || rec.slug || ':' || coalesce(rec.version::text, 'null'),
        'backend', 'critical', 'detection', 'backend',
        'Edge function verify_jwt changed',
        rec.slug || ' verify_jwt ' || coalesce(rec.prev_jwt::text, 'null') || ' -> ' || coalesce(rec.cur_jwt::text, 'null') || '.',
        NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
        jsonb_build_object('slug', rec.slug, 'prev_verify_jwt', rec.prev_jwt, 'cur_verify_jwt', rec.cur_jwt, 'version', rec.version, 'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
      );
      v_jwt := v_jwt + 1;
    END LOOP;

    FOR rec IN
      SELECT cur.slug, cur.version, prev.ezbr_sha256 AS prev_ezbr, cur.ezbr_sha256 AS cur_ezbr,
             (SELECT l.post_ezbr_sha256 FROM public.ops_edge_publish_log l
               WHERE l.slug = cur.slug AND l.outcome = 'deployed' AND l.post_version = cur.version
               ORDER BY l.id DESC LIMIT 1) AS logged_ezbr
      FROM public.ops_edge_function_inventory cur
      JOIN public.ops_edge_function_inventory prev
        ON prev.snapshot_id = v_prev AND prev.slug = cur.slug
      WHERE cur.snapshot_id = v_latest
        AND cur.ezbr_sha256 IS NOT NULL
        AND (
          (cur.version IS NOT DISTINCT FROM prev.version AND cur.ezbr_sha256 IS DISTINCT FROM prev.ezbr_sha256)
          OR EXISTS (
            SELECT 1 FROM public.ops_edge_publish_log l
            WHERE l.slug = cur.slug AND l.outcome = 'deployed' AND l.post_version = cur.version
              AND l.post_ezbr_sha256 IS NOT NULL AND l.post_ezbr_sha256 <> cur.ezbr_sha256
          )
        )
      ORDER BY cur.slug
      LIMIT 50
    LOOP
      PERFORM public.ops_upsert_alert(
        'edge_artifact_checksum_drift:' || rec.slug || ':' || coalesce(rec.version::text, 'null') || ':' || left(coalesce(rec.cur_ezbr, ''), 12),
        'backend', 'critical', 'detection', 'backend',
        'Edge function artifact checksum drift',
        rec.slug || ' v' || coalesce(rec.version::text, '?') || ' artifact ' || left(coalesce(rec.cur_ezbr, '?'), 12)
          || ' differs from ' || coalesce(left(rec.logged_ezbr, 12), left(rec.prev_ezbr, 12), '?') || '.',
        NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
        jsonb_build_object('slug', rec.slug, 'version', rec.version, 'prev_ezbr_sha256', rec.prev_ezbr, 'cur_ezbr_sha256', rec.cur_ezbr, 'logged_ezbr_sha256', rec.logged_ezbr, 'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
      );
      v_drift := v_drift + 1;
    END LOOP;
  END IF;

  IF v_class_rows > 0 THEN
    FOR rec IN
      SELECT i.slug, i.version, i.verify_jwt, i.provider_updated_at
      FROM public.ops_edge_function_inventory i
      JOIN public.ops_edge_inventory_class c ON c.slug = i.slug AND c.class = 'retired'
      WHERE i.snapshot_id = v_latest
      ORDER BY i.slug
      LIMIT 50
    LOOP
      PERFORM public.ops_upsert_alert(
        'edge_retired_slug_restored:' || rec.slug || ':' || coalesce(rec.version::text, 'null'),
        'backend', 'critical', 'detection', 'backend',
        'Retired Edge function is live again',
        rec.slug || ' is classed retired but is deployed (v' || coalesce(rec.version::text, '?') || ', verify_jwt=' || coalesce(rec.verify_jwt::text, 'null') || ').',
        NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
        jsonb_build_object('slug', rec.slug, 'version', rec.version, 'verify_jwt', rec.verify_jwt, 'provider_updated_at', rec.provider_updated_at, 'snapshot_id', v_latest)
      );
      v_restored := v_restored + 1;
    END LOOP;

    FOR rec IN
      SELECT i.slug, i.version, i.verify_jwt, i.provider_created_at
      FROM public.ops_edge_function_inventory i
      LEFT JOIN public.ops_edge_inventory_class c ON c.slug = i.slug
      WHERE i.snapshot_id = v_latest AND c.slug IS NULL
      ORDER BY i.slug
      LIMIT 50
    LOOP
      PERFORM public.ops_upsert_alert(
        'edge_unmanaged_slug_present:' || rec.slug,
        'backend', CASE WHEN rec.verify_jwt IS NOT TRUE THEN 'critical' ELSE 'warning' END, 'detection', 'backend',
        'Unmanaged Edge function deployed',
        rec.slug || ' (v' || coalesce(rec.version::text, '?') || ', verify_jwt=' || coalesce(rec.verify_jwt::text, 'null') || ') is live but not in the authorised inventory.',
        NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
        jsonb_build_object('slug', rec.slug, 'version', rec.version, 'verify_jwt', rec.verify_jwt, 'provider_created_at', rec.provider_created_at, 'snapshot_id', v_latest)
      );
      v_unmanaged := v_unmanaged + 1;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'edge_bulk_deploy', v_bulk,
    'edge_unlogged_financial_deploy', v_unlogged_fin,
    'edge_unlogged_deploy', v_unlogged,
    'edge_unlogged_redeploy_same_artifact', v_redeploy,
    'edge_version_counter_drift_functions', COALESCE(v_counter_only, 0),
    'edge_retired_slug_restored', v_restored,
    'edge_unmanaged_slug_present', v_unmanaged,
    'edge_verify_jwt_changed', v_jwt,
    'edge_artifact_checksum_drift', v_drift,
    'edge_inventory_class_rows', v_class_rows,
    'edge_inventory_snapshot_age_min', round(extract(epoch FROM (now() - v_latest_at)) / 60)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.ops_detect_edge_bulk_deploy() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_detect_edge_bulk_deploy() TO service_role;

-- Resolve the historical alert; preserve row and append evidence to metadata.
UPDATE public.ops_alerts
SET status = 'resolved',
    resolved_at = now(),
    updated_at = now(),
    metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
      'resolution', 'historical_reconciled',
      'resolved_reason', 'Incident-day bulk redeploy 2026-12-07T06:55. Live inventory (snapshot 70b480df) fully reconciles: 0 unmanaged, 0 retired, 327 authorised|imported, 15/15 publisher ezbr+jwt matches, financial_remote_only=0, no subsequent artifact change in the bucket. Future bulk buckets keep distinct fingerprints and still alert.',
      'resolved_by_migration', '20270310196000',
      'evidence_snapshot_id', '70b480df-f00d-4491-9ec9-858b3e4db956',
      'evidence_at', '2026-12-07T21:58:00Z',
      'bucket_functions', 303,
      'bucket_financial', 104,
      'publisher_matches', 15,
      'publisher_mismatches', 0,
      'unmanaged', 0,
      'retired_live', 0
    )
WHERE fingerprint = 'edge_bulk_deploy:2026-12-07T06:55'
  AND status IN ('open', 'acknowledged');

UPDATE public.ops_events e
SET resolved = true,
    resolved_at = now(),
    metadata = COALESCE(e.metadata, '{}'::jsonb) || jsonb_build_object(
      'resolution', 'historical_reconciled',
      'resolved_by_migration', '20270310196000'
    )
FROM public.ops_alerts a
WHERE a.fingerprint = 'edge_bulk_deploy:2026-12-07T06:55'
  AND e.alert_id = a.id
  AND e.resolved = false;
