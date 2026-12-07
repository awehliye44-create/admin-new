-- Controlled Edge publication (directive 2026-12-07 08:16 UTC §3, approved direction).
--
-- Evidence: Lovable's Supabase integration redeployed 314/335 Edge functions at 06:55:35 UTC
-- (8.5 min after bot commit 08125c74) outside the per-function publish procedure, the
-- financial freeze and any artifact trace. This migration adds the production-side state for
-- one authoritative publisher (scripts/publish-edge-functions.sh):
--
--   ops_edge_publish_lock        — exclusive publisher lock (single row, lease-based)
--   ops_edge_publish_log         — append-only publication log: git SHA, function tree SHA,
--                                  _shared tree SHA, pre/post version, ezbr_sha256, verify_jwt,
--                                  operator, reason, CI run, financial approval, rollback_of
--   ops_edge_function_inventory  — Management-API inventory snapshots (slug, version,
--                                  ezbr_sha256, verify_jwt, updated_at) tagged by source
--   ops_detect_edge_bulk_deploy  — detection: (a) >= 10 functions whose provider updated_at
--                                  clusters inside 5 minutes in the latest snapshot; (b) any
--                                  financial-classified function whose version changed between
--                                  the two latest snapshots without a matching publish-log row.
--
-- Nothing here changes deployment configuration or Lovable; it records and detects.

CREATE TABLE IF NOT EXISTS public.ops_edge_publish_lock (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  holder text,
  reason text,
  acquired_at timestamptz,
  expires_at timestamptz
);
INSERT INTO public.ops_edge_publish_lock (singleton) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.ops_edge_publish_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  published_at timestamptz NOT NULL DEFAULT now(),
  operator text NOT NULL,
  git_sha text NOT NULL,
  git_branch text,
  slug text NOT NULL,
  function_tree_sha text,
  shared_tree_sha text,
  pre_version integer,
  post_version integer,
  pre_ezbr_sha256 text,
  post_ezbr_sha256 text,
  verify_jwt boolean,
  financial boolean NOT NULL DEFAULT false,
  financial_approval text,
  ci_run_id text,
  ci_conclusion text,
  reason text NOT NULL,
  rollback_of_git_sha text,
  outcome text NOT NULL CHECK (outcome IN ('deployed', 'dry_run', 'failed', 'verify_failed')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS ops_edge_publish_log_slug_idx ON public.ops_edge_publish_log (slug, published_at DESC);

CREATE TABLE IF NOT EXISTS public.ops_edge_function_inventory (
  snapshot_id uuid NOT NULL,
  snapshot_at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL,
  slug text NOT NULL,
  function_id text,
  version integer,
  verify_jwt boolean,
  ezbr_sha256 text,
  entrypoint_path text,
  provider_updated_at timestamptz,
  provider_created_at timestamptz,
  PRIMARY KEY (snapshot_id, slug)
);
CREATE INDEX IF NOT EXISTS ops_edge_function_inventory_snapshot_at_idx ON public.ops_edge_function_inventory (snapshot_at DESC);

-- Append-only / service-role only.
ALTER TABLE public.ops_edge_publish_lock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_edge_publish_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_edge_function_inventory ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ops_edge_publish_lock, public.ops_edge_publish_log, public.ops_edge_function_inventory FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.ops_edge_publish_lock TO service_role;
GRANT SELECT, INSERT ON public.ops_edge_publish_log TO service_role;
GRANT SELECT, INSERT ON public.ops_edge_function_inventory TO service_role;

CREATE OR REPLACE FUNCTION public.ops_edge_publish_log_no_mutation()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  RAISE EXCEPTION 'ops_edge_publish_log is append-only';
END;
$fn$;
DROP TRIGGER IF EXISTS ops_edge_publish_log_append_only ON public.ops_edge_publish_log;
CREATE TRIGGER ops_edge_publish_log_append_only
  BEFORE UPDATE OR DELETE ON public.ops_edge_publish_log
  FOR EACH ROW EXECUTE FUNCTION public.ops_edge_publish_log_no_mutation();

-- Same financial classification as scripts/compare-financial-edge-inventory.py (#92E FIN_RE).
CREATE OR REPLACE FUNCTION public.ops_edge_slug_is_financial(p_slug text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $fn$
  SELECT p_slug ~* '(payment|capture|revolut|preauth|fare|increment|refund|hold|settle|wallet|payout|invoice|receivable|auth|ledger|commission|tip|orphan|recovery|finance)'
$fn$;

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
  v_unlogged int := 0;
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

  -- (b) Financial function version change between the two latest snapshots without a log row.
  IF v_prev IS NOT NULL THEN
    FOR rec IN
      SELECT cur.slug, prev.version AS prev_version, cur.version AS cur_version, cur.provider_updated_at
      FROM public.ops_edge_function_inventory cur
      LEFT JOIN public.ops_edge_function_inventory prev
        ON prev.snapshot_id = v_prev AND prev.slug = cur.slug
      WHERE cur.snapshot_id = v_latest
        AND public.ops_edge_slug_is_financial(cur.slug)
        AND cur.version IS DISTINCT FROM prev.version
        AND NOT EXISTS (
          SELECT 1 FROM public.ops_edge_publish_log l
          WHERE l.slug = cur.slug AND l.outcome = 'deployed' AND l.post_version = cur.version
        )
      ORDER BY cur.slug
      LIMIT 50
    LOOP
      PERFORM public.ops_upsert_alert(
        'edge_unlogged_financial_deploy:' || rec.slug || ':' || coalesce(rec.cur_version::text, 'null'),
        'payment', 'critical', 'detection', 'backend',
        'Financial Edge function changed outside the publisher',
        rec.slug || ' moved from v' || coalesce(rec.prev_version::text, '?') || ' to v' || coalesce(rec.cur_version::text, '?')
          || ' with no ops_edge_publish_log entry.',
        NULL, NULL, NULL, NULL, 'edge_function', rec.slug,
        jsonb_build_object('slug', rec.slug, 'prev_version', rec.prev_version, 'cur_version', rec.cur_version, 'provider_updated_at', rec.provider_updated_at, 'snapshot_id', v_latest, 'prev_snapshot_id', v_prev)
      );
      v_unlogged := v_unlogged + 1;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'edge_bulk_deploy', v_bulk,
    'edge_unlogged_financial_deploy', v_unlogged,
    'edge_inventory_snapshot_age_min', round(extract(epoch FROM (now() - v_latest_at)) / 60)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ops_detect_edge_bulk_deploy() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_detect_edge_bulk_deploy() TO service_role;
REVOKE ALL ON FUNCTION public.ops_edge_slug_is_financial(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_edge_slug_is_financial(text) TO service_role;
