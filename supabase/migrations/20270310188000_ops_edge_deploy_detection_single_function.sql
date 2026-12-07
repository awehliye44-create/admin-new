-- Expanded Edge deployment detection (directive 2026-12-07 11:44 §5). Detect + alert only.
--
-- Adds:
--   ops_edge_inventory_class  — mirror of scripts/edge-function-inventory.json classes
--                               (authorised | imported | retired), synced by the publisher,
--                               retire script and scripts/edge-inventory-class-sync.sh.
--   ops_detect_edge_bulk_deploy() rules (c)–(g), on top of the existing (a) bulk cluster and
--   (b) unlogged financial version change:
--     (c) edge_unlogged_deploy          any slug whose version changed between the two latest
--                                       snapshots with no ops_edge_publish_log row
--                                       (outcome='deployed', post_version=version). warning;
--                                       critical when financial, verify_jwt=false or
--                                       security-sensitive.
--     (d) edge_retired_slug_restored    slug classed 'retired' present on the provider. critical.
--     (e) edge_unmanaged_slug_present   slug on the provider with no class row (new unmanaged
--                                       function). warning; critical when verify_jwt=false.
--                                       Suppressed while the class table is empty.
--     (f) edge_verify_jwt_changed       verify_jwt differs between the two latest snapshots. critical.
--     (g) edge_artifact_checksum_drift  ezbr_sha256 changed between snapshots while version is
--                                       unchanged, or the latest ezbr does not match the publisher's
--                                       recorded post_ezbr_sha256 for that version. critical.
--
-- Legitimate publisher deployments carry a 'deployed' log row (post_version + post_ezbr_sha256)
-- and never alert. Break-glass deployments regularised through the publisher (or a manual
-- 'deployed' row with detail.break_glass=true) never alert either. Retirements remove the slug
-- from the snapshot, so no rule fires on them.
--
-- Cost: two snapshot partitions (~330 rows each) joined once; LIMIT 50 per rule.

CREATE TABLE IF NOT EXISTS public.ops_edge_inventory_class (
  slug text PRIMARY KEY,
  class text NOT NULL CHECK (class IN ('authorised', 'imported', 'retired')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  source text
);
ALTER TABLE public.ops_edge_inventory_class ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ops_edge_inventory_class FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.ops_edge_inventory_class TO service_role;

-- Slugs whose unlogged change is always critical (auth, tokens, webhooks, guest flows).
CREATE OR REPLACE FUNCTION public.ops_edge_slug_is_security_sensitive(p_slug text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
  SELECT p_slug ~* '^(whatsapp-webhook|guest-trip-|create-guest-payment-intent|request-password-recovery|livekit-voip-token|revolut-|wa-|app-support-|admin-|driver-auth|customer-auth|verify-|otp|session|token)'
$fn$;
REVOKE ALL ON FUNCTION public.ops_edge_slug_is_security_sensitive(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_edge_slug_is_security_sensitive(text) TO service_role;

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
  v_restored int := 0;
  v_unmanaged int := 0;
  v_jwt int := 0;
  v_drift int := 0;
  v_class_rows int := 0;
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

  -- (a) Bulk cluster: >= 10 functions updated inside one 5-minute bucket, within 24 h.
  FOR rec IN
    SELECT date_trunc('hour', provider_updated_at)
           + make_interval(mins => 5 * floor(extract(minute FROM provider_updated_at) / 5)::int) AS bucket,
           count(*) AS n,
           count(*) FILTER (WHERE public.ops_edge_slug_is_financial(slug)) AS n_financial,
           count(*) FILTER (WHERE NOT EXISTS (
             SELECT 1 FROM public.ops_edge_publish_log l
             WHERE l.slug = i.slug AND l.outcome = 'deployed' AND l.post_version = i.version
           )) AS n_unlogged
    FROM public.ops_edge_function_inventory i
    WHERE i.snapshot_id = v_latest
      AND i.provider_updated_at >= now() - interval '24 hours'
    GROUP BY 1
    HAVING count(*) >= 10
    ORDER BY 1 DESC
    LIMIT 5
  LOOP
    PERFORM public.ops_upsert_alert(
      'edge_bulk_deploy:' || to_char(rec.bucket AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI'),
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
    -- (b)+(c) Version change between the two latest snapshots without a 'deployed' log row.
    FOR rec IN
      SELECT cur.slug, prev.version AS prev_version, cur.version AS cur_version, cur.provider_updated_at,
             cur.verify_jwt,
             public.ops_edge_slug_is_financial(cur.slug) AS is_fin,
             public.ops_edge_slug_is_security_sensitive(cur.slug) AS is_sec
      FROM public.ops_edge_function_inventory cur
      JOIN public.ops_edge_function_inventory prev
        ON prev.snapshot_id = v_prev AND prev.slug = cur.slug
      WHERE cur.snapshot_id = v_latest
        AND cur.version IS DISTINCT FROM prev.version
        AND NOT EXISTS (
          SELECT 1 FROM public.ops_edge_publish_log l
          WHERE l.slug = cur.slug AND l.outcome = 'deployed' AND l.post_version = cur.version
        )
      ORDER BY cur.slug
      LIMIT 50
    LOOP
      IF rec.is_fin THEN
        PERFORM public.ops_upsert_alert(
          'edge_unlogged_financial_deploy:' || rec.slug || ':' || coalesce(rec.cur_version::text, 'null'),
          'payment', 'critical', 'detection', 'backend',
          'Financial Edge function changed outside the publisher',
          rec.slug || ' moved from v' || coalesce(rec.prev_version::text, '?') || ' to v' || coalesce(rec.cur_version::text, '?')
            || ' with no ops_edge_publish_log entry.',
          NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
          jsonb_build_object('slug', rec.slug, 'prev_version', rec.prev_version, 'cur_version', rec.cur_version, 'provider_updated_at', rec.provider_updated_at, 'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
        );
        v_unlogged_fin := v_unlogged_fin + 1;
      ELSE
        PERFORM public.ops_upsert_alert(
          'edge_unlogged_deploy:' || rec.slug || ':' || coalesce(rec.cur_version::text, 'null'),
          'backend',
          CASE WHEN rec.is_sec OR rec.verify_jwt IS NOT TRUE THEN 'critical' ELSE 'warning' END,
          'detection', 'backend',
          'Edge function changed outside the publisher',
          rec.slug || ' moved from v' || coalesce(rec.prev_version::text, '?') || ' to v' || coalesce(rec.cur_version::text, '?')
            || ' with no ops_edge_publish_log entry'
            || CASE WHEN rec.is_sec THEN ' (security-sensitive)' ELSE '' END
            || CASE WHEN rec.verify_jwt IS NOT TRUE THEN ' (verify_jwt=false)' ELSE '' END || '.',
          NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
          jsonb_build_object('slug', rec.slug, 'prev_version', rec.prev_version, 'cur_version', rec.cur_version, 'verify_jwt', rec.verify_jwt, 'security_sensitive', rec.is_sec, 'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
        );
        v_unlogged := v_unlogged + 1;
      END IF;
    END LOOP;

    -- (f) verify_jwt flipped between snapshots.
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

    -- (g) Artifact checksum drift: same version but different ezbr, or ezbr not matching the
    --     publisher's recorded artifact for that version.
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
    -- (d) Retired slug present on the provider.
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

    -- (e) Slug on the provider with no class row (new unmanaged function).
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
