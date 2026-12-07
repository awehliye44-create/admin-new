-- Controlled Edge function retirement (directive 2026-12-07 10:23 §1/§5).
-- scripts/retire-edge-function.sh records every retirement in ops_edge_publish_log
-- with outcome 'retired' (post_version NULL, detail carries evidence dir + source sha256
-- + endpoint probes) or 'retire_failed'. Nothing else changes.

ALTER TABLE public.ops_edge_publish_log
  DROP CONSTRAINT IF EXISTS ops_edge_publish_log_outcome_check;

ALTER TABLE public.ops_edge_publish_log
  ADD CONSTRAINT ops_edge_publish_log_outcome_check
  CHECK (outcome IN ('deployed', 'dry_run', 'failed', 'verify_failed', 'retired', 'retire_failed'));

COMMENT ON CONSTRAINT ops_edge_publish_log_outcome_check ON public.ops_edge_publish_log IS
  'deployed/dry_run/failed/verify_failed from scripts/publish-edge-functions.sh; retired/retire_failed from scripts/retire-edge-function.sh';
